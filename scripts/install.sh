#!/usr/bin/env bash
set -eEuo pipefail

REPOSITORY="__LYSTAR_RELEASE_REPOSITORY__"
INSTALL_ROOT="$HOME/.local/share/lystar-agent"
BIN_DIR="$HOME/.local/bin"
VERSION=""
ACTION="install"
UPDATE_PATH=true
DOWNLOADER=""
GITHUB_MIRROR="${LYSTAR_GITHUB_MIRROR:-https://ghfast.top}"
download_pid=""
tmp=""
activated_version=""
original_args=("$@")
installer_path="${BASH_SOURCE[0]}"
if [[ "$installer_path" != /* ]]; then installer_path="$PWD/${installer_path#./}"; fi
# 安装检查必须读取 current，不能继承后台服务固定的旧版本。
unset LYSTAR_WEB_SERVICE_VERSION

web_agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

web_usage_exists() {
    [[ -f "$web_agent_dir/web-config.json" || -f "$web_agent_dir/web/service-state.json" || -f "$web_agent_dir/web/gateway.json" ]]
}

reconcile_web_services() {
    local target_version="$1"
    local previous_version="${2:-}"
    local launcher="${3:-$INSTALL_ROOT/current/lc}"
    web_usage_exists || return 0
    [[ -x "$launcher" ]] || {
        print_warning "Web 服务已使用，但没有找到可执行的 lc：$launcher"
        return 1
    }
    print_info "正在把 Web Gateway 和 Web Runtime 服务切换到 ${target_version}……"
    if LYSTAR_WEB_SERVICE_TARGET_VERSION="$target_version" \
        LYSTAR_WEB_PREVIOUS_SERVICE_VERSION="$previous_version" \
        "$launcher" web service reconcile --upgrade --non-interactive; then
        return 0
    fi
    print_warning 'Web 服务首次切换未完成，正在重试……'
    sleep 1
    LYSTAR_WEB_SERVICE_TARGET_VERSION="$target_version" \
        LYSTAR_WEB_PREVIOUS_SERVICE_VERSION="$previous_version" \
        "$launcher" web service reconcile --upgrade --non-interactive
}

print_usage() {
    printf '%s\n' \
        '用法：' \
        '  install.sh                         安装最新版本' \
        '  install.sh --version <版本号>       安装指定版本' \
        '  install.sh --no-path-update        不修改 Shell 配置文件' \
        '  install.sh --mirror <地址|direct>   设置 GitHub 镜像或直连' \
        '  install.sh --rollback              回退到上一个版本' \
        '  install.sh --uninstall             卸载 LYStar Code' \
        '  install.sh --help                 查看帮助'
    printf '\n%s\n' '版本切换前失败会保留已有安装；切换后失败会报告当前版本。用户数据目录 ~/.pi/agent 不会删除。'
}

print_banner() {
    printf '\n============================================================\n'
    printf '  LYStar Code Unix 安装器\n'
    printf '============================================================\n'
}

print_step() {
    printf '\n[%s/%s] %s\n' "$1" "$2" "$3"
}

print_info() {
    printf '  %s\n' "$1"
}

print_success() {
    printf '  [完成] %s\n' "$1"
}

print_warning() {
    printf '  [提示] %s\n' "$1" >&2
}

die() {
    printf '\n[失败] %s\n' "$1" >&2
    if [[ -n "$activated_version" ]]; then
        printf '  当前应用版本为 %s；操作未完成，请处理错误后重试。\n' "$activated_version" >&2
    else
        printf '  当前版本没有切换，已有安装仍可使用。\n' >&2
    fi
    exit 1
}

die_after_activation() {
    printf '\n[失败] %s\n' "$1" >&2
    printf '  LYStar Code 当前版本为 %s。\n' "$2" >&2
    printf '  可运行 lc web service status 查看服务状态。\n' >&2
    exit 1
}

handle_error() {
    local status=$?
    trap - ERR
    die "安装器执行失败（退出码 ${status}）"
}

cleanup() {
    local status=$?
    trap - EXIT
    if [[ -n "$download_pid" ]]; then
        kill "$download_pid" 2>/dev/null || true
        wait "$download_pid" 2>/dev/null || true
    fi
    if [[ -n "$tmp" ]]; then
        rm -rf "$tmp" || true
    fi
    exit "$status"
}

trap handle_error ERR
trap cleanup EXIT

maybe_handoff_web_update() {
    [[ "$ACTION" == "install" ]] || return 0
    [[ "${LYSTAR_WEB_UPDATE_DETACHED:-}" != "1" ]] || return 0
    [[ -n "${LYSTAR_WEB_SERVICE_TARGET_VERSION:-}" ]] || return 0
    local use_systemd=false gateway_pid=""
    case "$(uname -s)" in
        Linux)
            if systemctl --user is-active --quiet lystar-web-gateway.service 2>/dev/null; then
                use_systemd=true
                command -v systemd-run >/dev/null 2>&1 || die 'Web Gateway 正在运行，但当前系统缺少 systemd-run，无法安全接管更新。'
                gateway_pid="$(systemctl --user show --property MainPID --value lystar-web-gateway.service 2>/dev/null || true)"
                [[ "$gateway_pid" =~ ^[1-9][0-9]*$ ]] || die '无法读取 Web Gateway 主进程，未启动后台更新。'
            elif [[ -z "${LYSTAR_WEB_UPDATE_ID:-}" ]]; then
                return 0
            fi
            ;;
        Darwin) [[ -n "${LYSTAR_WEB_UPDATE_ID:-}" ]] || return 0 ;;
        *) return 0 ;;
    esac

    local handoff_dir="$web_agent_dir/web/update-handoff"
    local handoff_id="$$-$(date +%s)"
    local helper_path="$handoff_dir/update-$handoff_id.sh"
    local result_path="$handoff_dir/update-$handoff_id.result"
    local log_path="$handoff_dir/update-$handoff_id.log"
    local copied_installer="$handoff_dir/installer-$handoff_id.sh"
    local worker_path="$web_agent_dir/web/product-update-worker.json"
    local unit_name="lystar-web-update-$handoff_id"
    mkdir -p "$handoff_dir"
    cp "$installer_path" "$copied_installer"
    {
        printf '#!/usr/bin/env bash\nset +e\n'
        printf 'export HOME=%q\n' "$HOME"
        printf 'export PATH=%q\n' "${PATH:-}"
        local name
        for name in USER LOGNAME SHELL XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS LYSTAR_GITHUB_MIRROR HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy; do
            # 用 declare -p 判断存在性：macOS 自带 bash 3.2 不支持 ${!name:-} 这种组合形式。
            if declare -p "$name" >/dev/null 2>&1; then printf 'export %s=%q\n' "$name" "${!name}"; fi
        done
        printf 'export PI_CODING_AGENT_DIR=%q\n' "$web_agent_dir"
        printf 'export LYSTAR_WEB_SERVICE_TARGET_VERSION=%q\n' "${LYSTAR_WEB_SERVICE_TARGET_VERSION:-}"
        printf 'export LYSTAR_WEB_PREVIOUS_SERVICE_VERSION=%q\n' "${LYSTAR_WEB_PREVIOUS_SERVICE_VERSION:-}"
        printf 'export LYSTAR_WEB_UPDATE_DETACHED=1\n'
        printf 'unset LYSTAR_WEB_SERVICE_CHILD LYSTAR_WEB_SERVICE_VERSION\n'
        printf 'exec >> %q 2>&1\n' "$log_path"
        printf 'worker_path=%q\n' "$worker_path"
        printf 'update_id=%q\n' "${LYSTAR_WEB_UPDATE_ID:-}"
        printf 'log_name=%q\n' "${log_path##*/}"
        printf 'write_worker() {\n'
        printf '    [[ -n "$update_id" ]] || return 0\n'
        printf '    printf '\''{"id":"%%s","pid":%%s,"logName":"%%s"%%s}\\n'\'' "$update_id" "$$" "$log_name" "$1" > "$worker_path.next"\n'
        printf '    mv -f "$worker_path.next" "$worker_path"\n}\n'
        printf 'write_worker ""\n'
        printf '/bin/bash %q' "$copied_installer"
        local argument
        for argument in "${original_args[@]}"; do
            printf ' %q' "$argument"
        done
        printf '\nstatus=$?\n'
        printf 'write_worker ",\\"exitCode\\":$status"\n'
        printf 'printf '\''%%s\\n'\'' "$status" > %q\n' "${result_path}.next"
        printf 'mv -f %q %q\n' "${result_path}.next" "$result_path"
        printf 'rm -f %q %q\n' "$helper_path" "$copied_installer"
        printf 'exit "$status"\n'
    } > "$helper_path"
    chmod 0700 "$helper_path"
    if [[ "$use_systemd" == true ]]; then
        if ! systemd-run --user --quiet --collect --unit "$unit_name" /bin/bash "$helper_path"; then
            rm -f "$helper_path" "$copied_installer"
            die '无法创建独立的 Web 更新任务，现有服务未修改。'
        fi
    else
        nohup /bin/bash "$helper_path" </dev/null >> "$log_path" 2>&1 &
    fi
    print_info '更新已交给独立后台任务；Web 服务会在版本切换后自动重启。'

    local attempt=0
    while [[ "$attempt" -lt 1800 ]]; do
        attempt=$((attempt + 1))
        if [[ -f "$result_path" ]]; then
            local status
            status="$(tr -d '[:space:]' < "$result_path")"
            rm -f "$result_path"
            [[ "$status" == "0" ]] && exit 0
            die "后台更新失败（退出码 ${status:-未知}），请查看 $log_path 后重试。"
        fi
        if [[ "$use_systemd" == true ]]; then
            local current_pid
            current_pid="$(systemctl --user show --property MainPID --value lystar-web-gateway.service 2>/dev/null || true)"
            if [[ "$current_pid" != "$gateway_pid" ]]; then exit 0; fi
        fi
        sleep 1
    done
    die "等待 Web 更新任务接管超时，请查看 ${log_path}。"
}

replace_symlink() {
    local target="$1"
    local link="$2"
    local next="${link}.next.$$"
    rm -f "$next"
    ln -s "$target" "$next"
    if [[ "$(uname -s)" == "Darwin" ]]; then
        mv -hf "$next" "$link"
    else
        mv -Tf "$next" "$link"
    fi
}

write_launcher() {
    local name="$1"
    local path="$BIN_DIR/$name"
    local next="${path}.next.$$"
    cat > "$next" <<'LAUNCHER'
#!/usr/bin/env bash
set -e
root="$HOME/.local/share/lystar-agent"
if [[ -n "${LYSTAR_WEB_SERVICE_VERSION:-}" ]]; then
    current="$root/versions/$LYSTAR_WEB_SERVICE_VERSION"
else
    current="$root/current"
fi
if [[ -x "$current/lc" ]]; then
    exec "$current/lc" "$@"
fi
exec "$current/la" "$@"
LAUNCHER
    chmod +x "$next"
    mv -f "$next" "$path"
}

select_downloader() {
    if command -v curl >/dev/null 2>&1; then
        DOWNLOADER="curl"
    elif command -v wget >/dev/null 2>&1; then
        DOWNLOADER="wget"
    else
        die '缺少下载工具。请先安装 curl 或 wget。'
    fi
}

draw_download_progress() {
    local downloaded="$1" total="$2" completed="${3:-false}"
    local line
    line="$(LC_ALL=C awk -v downloaded="$downloaded" -v total="$total" -v completed="$completed" 'BEGIN {
        percent = total > 0 ? int(downloaded * 100 / total) : 0
        if (percent > 99) percent = 99
        if (completed == "true") { percent = 100; total = downloaded }
        filled = int(percent / 5)
        bar = ""
        for (i = 0; i < 20; i++) bar = bar (i < filled ? "=" : "-")
        label = total > 0 || downloaded == 0 || completed == "true" ? sprintf("%3d%%", percent) : " --%"
        size = total > 0 ? sprintf("%.2f MB", total / 1048576) : "? MB"
        printf "  [%s] %s (%.2f MB/%s)", bar, label, downloaded / 1048576, size
    }')"
    printf '\r%-*s' "$progress_width" "$line"
    progress_width=${#line}
}

download() {
    local url="$1" output="$2"
    local name="${output##*/}" request_url="$1"
    local headers="${output}.headers" errors="${output}.errors"
    local attempt downloaded total status progress_width=0
    local interactive=false
    [[ -t 1 ]] && interactive=true
    if [[ "$url" == https://github.com/*/releases/* && "$GITHUB_MIRROR" != "direct" ]]; then
        request_url="${GITHUB_MIRROR%/}/$url"
    fi
    print_info "下载 ${name}"
    for attempt in 1 2 3; do
        rm -f "$output"
        : > "$headers"
        : > "$errors"
        if [[ "$interactive" == true ]]; then draw_download_progress 0 0; fi
        if [[ "$DOWNLOADER" == "curl" ]]; then
            curl -fsSL --connect-timeout 10 -D "$headers" "$request_url" -o "$output" 2>"$errors" &
        else
            wget -q --server-response --tries=1 --timeout=10 -O "$output" "$request_url" 2>"$headers" &
        fi
        download_pid=$!
        while kill -0 "$download_pid" 2>/dev/null; do
            if [[ "$interactive" == true ]]; then
                downloaded=0
                if [[ -f "$output" ]]; then downloaded="$(wc -c < "$output")"; fi
                total="$(awk 'tolower($1) ~ /^http\// { size = 0 } tolower($1) == "content-length:" { size = $2 + 0 } END { print size + 0 }' "$headers")"
                draw_download_progress "$downloaded" "$total"
            fi
            sleep 0.1
        done
        status=0
        wait "$download_pid" || status=$?
        download_pid=""
        if [[ "$status" -eq 0 && -s "$output" ]]; then
            downloaded="$(wc -c < "$output")"
            if [[ "$interactive" == true ]]; then
                draw_download_progress "$downloaded" "$downloaded" true
                printf '\n'
            fi
            rm -f "$headers" "$errors"
            print_success "已下载 ${name}"
            return
        fi
        if [[ "$interactive" == true ]]; then printf '\n'; fi
        if [[ "$attempt" -lt 3 ]]; then
            if [[ "$request_url" != "$url" ]]; then
                request_url="$url"
                print_warning '镜像下载失败，改用 GitHub。'
            else
                print_warning "下载失败，重试 $((attempt + 1))/3。"
            fi
            sleep "$attempt"
        fi
    done
    die "下载失败：$request_url"
}

ensure_path() {
    case ":${PATH:-}:" in
        *":$BIN_DIR:"*)
            print_info "当前 PATH 已包含 ${BIN_DIR}。"
            return
            ;;
    esac

    if [[ "$UPDATE_PATH" != true ]]; then
        print_warning '没有修改 Shell 配置文件。'
        print_info "当前终端可临时执行：export PATH=\"$BIN_DIR:\$PATH\""
        return
    fi

    local profile
    local shell_name="${SHELL:-}"
    case "${shell_name##*/}:$(uname -s)" in
        zsh:*) profile="$HOME/.zprofile" ;;
        bash:Darwin) profile="$HOME/.bash_profile" ;;
        bash:*) profile="$HOME/.bashrc" ;;
        *) profile="$HOME/.profile" ;;
    esac
    local path_line='export PATH="$HOME/.local/bin:$PATH"'
    if [[ ! -f "$profile" ]] || ! grep -Fqx "$path_line" "$profile"; then
        printf '\n%s\n' "$path_line" >> "$profile"
        print_success "已把 $BIN_DIR 写入 ${profile}。"
    else
        print_info "$profile 已包含 PATH 配置。"
    fi
    print_info '请重新打开终端，让 PATH 设置生效。'
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)
            if [[ $# -lt 2 || -z "$2" ]]; then
                printf '[失败] --version 需要版本号，例如 0.82.1-lystar.5。\n\n' >&2
                print_usage >&2
                exit 2
            fi
            VERSION="$2"
            shift 2
            ;;
        --mirror)
            [[ $# -ge 2 && -n "$2" ]] || die '--mirror 需要镜像地址或 direct。'
            GITHUB_MIRROR="$2"
            shift 2
            ;;
        --rollback)
            ACTION="rollback"
            shift
            ;;
        --uninstall)
            ACTION="uninstall"
            shift
            ;;
        --no-path-update)
            UPDATE_PATH=false
            shift
            ;;
        -h|--help)
            ACTION="help"
            shift
            ;;
        *)
            printf '[失败] 未知参数：%s。\n\n' "$1" >&2
            print_usage >&2
            exit 2
            ;;
    esac
done

if [[ "$ACTION" == "help" ]]; then
    print_banner
    print_usage
    exit 0
fi
maybe_handoff_web_update
print_banner

case "$ACTION" in
    install) print_info '当前操作：安装或更新' ;;
    rollback) print_info '当前操作：回退版本' ;;
    uninstall) print_info '当前操作：卸载' ;;
esac
print_info "安装目录：$INSTALL_ROOT"
print_info '安装范围：当前用户，不需要管理员权限。'
current_target="$(readlink "$INSTALL_ROOT/current" 2>/dev/null || true)"
current_version="${current_target##*/}"
if [[ -z "$current_version" ]]; then current_version='未安装'; fi
print_info "当前版本：$current_version"

if [[ "$ACTION" == "uninstall" ]]; then
    print_step 1 1 '删除 LYStar Code 安装文件'
    print_info "将删除安装目录：$INSTALL_ROOT"
    print_info '用户数据目录 ~/.pi/agent 不会删除。'
    if [[ -x "$INSTALL_ROOT/current/lc" ]]; then
        "$INSTALL_ROOT/current/lc" web service uninstall --non-interactive || die 'Web 服务卸载失败，未删除安装目录。'
    fi
    rm -f "$BIN_DIR/lc" "$BIN_DIR/lystar" "$BIN_DIR/la"
    rm -rf "$INSTALL_ROOT"
    print_success 'LYStar Code 已卸载。用户数据仍保留在 ~/.pi/agent。'
    exit 0
fi

if [[ "$ACTION" == "rollback" ]]; then
    print_step 1 1 '切换到上一个 LYStar Code 版本'
    if [[ ! -L "$INSTALL_ROOT/previous" ]]; then
        die '没有可回退的 LYStar Code 版本。'
    fi
    current_target="$(readlink "$INSTALL_ROOT/current" 2>/dev/null || true)"
    previous_target="$(readlink "$INSTALL_ROOT/previous")"
    [[ -x "$INSTALL_ROOT/$previous_target/lc" || -x "$INSTALL_ROOT/$previous_target/la" ]] || die '回退版本缺少可执行文件，未切换版本。'
    print_info "目标版本：${previous_target##*/}"
    replace_symlink "$previous_target" "$INSTALL_ROOT/current"
    activated_version="${previous_target##*/}"
    if [[ -n "$current_target" ]]; then
        replace_symlink "$current_target" "$INSTALL_ROOT/previous"
    fi
    rollback_launcher=""
    if [[ -n "$current_target" && -x "$INSTALL_ROOT/$current_target/lc" ]]; then
        rollback_launcher="$INSTALL_ROOT/$current_target/lc"
    fi
    target_version="${previous_target##*/}"
    current_version="${current_target##*/}"
    if ! reconcile_web_services "$target_version" "$current_version" "$rollback_launcher"; then
        die_after_activation "LYStar Code 已回退到 ${target_version}，但 Web 服务切换失败。请运行 lc web service status 查看结果。" "$target_version"
    fi
    print_success "已回退到 ${target_version}。"
    exit 0
fi

if [[ "$REPOSITORY" == "__LYSTAR_RELEASE_REPOSITORY__" ]]; then
    die '安装器尚未写入 GitHub repository。请使用 release 构建生成的 install.sh。'
fi

command -v tar >/dev/null 2>&1 || die '缺少 tar。请先安装 tar。'
if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    die '缺少 SHA-256 校验工具。请安装 sha256sum 或 shasum。'
fi
select_downloader
[[ "$GITHUB_MIRROR" == "direct" || "$GITHUB_MIRROR" =~ ^https?://[^[:space:]]+$ ]] || die '镜像地址需以 http:// 或 https:// 开头。'
export LYSTAR_GITHUB_MIRROR="$GITHUB_MIRROR"

case "$(uname -s)" in
    Darwin) os="darwin" ;;
    Linux) os="linux" ;;
    *) die "当前系统暂不支持：$(uname -s)" ;;
esac

case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) die "当前架构暂不支持：$(uname -m)" ;;
esac
# Apple Silicon 上 Rosetta 终端会报告 x86_64，按真实硬件选择原生包。
if [[ "$os" == "darwin" && "$arch" == "x64" && "$(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null || true)" == "1" ]]; then
    arch="arm64"
fi

print_step 1 6 '检查系统和获取版本信息'
print_info "目标平台：$os-$arch"
print_info "下载工具：$DOWNLOADER"
if [[ "$GITHUB_MIRROR" == "direct" ]]; then
    print_info '下载来源：GitHub'
else
    print_info "下载镜像：${GITHUB_MIRROR}"
fi
if [[ "$UPDATE_PATH" == true ]]; then
    print_info 'PATH：安装后按需写入当前 Shell 配置文件。'
else
    print_info 'PATH：不修改 Shell 配置文件。'
fi

tmp="$(mktemp -d)"
if [[ -z "$VERSION" ]]; then
    print_info '正在获取最新版本信息……'
    download "https://github.com/$REPOSITORY/releases/latest/download/release-manifest.json" "$tmp/release-manifest.json"
    VERSION="$(awk -F'"' '/"version"[[:space:]]*:/ { print $4; exit }' "$tmp/release-manifest.json")"
fi

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-lystar\.[0-9]+$ ]] || die "无效版本：$VERSION"
print_success "目标版本：${VERSION}。"

asset="lystar-agent-v${VERSION}-${os}-${arch}.tar.gz"
base_url="https://github.com/$REPOSITORY/releases/download/v${VERSION}"

print_step 2 6 '下载并校验发行包'
download "$base_url/$asset" "$tmp/$asset"
download "$base_url/SHA256SUMS" "$tmp/SHA256SUMS"
expected="$(awk -v file="$asset" '$2 == file || $2 == "*" file { print $1 }' "$tmp/SHA256SUMS")"
[[ "$expected" =~ ^[0-9a-fA-F]{64}$ ]] || die "SHA256SUMS 中缺少 ${asset}。"

print_info '校验发行包 SHA-256'
if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tmp/$asset" | awk '{print $1}')"
else
    actual="$(shasum -a 256 "$tmp/$asset" | awk '{print $1}')"
fi
actual="$(printf '%s' "$actual" | tr '[:upper:]' '[:lower:]')"
expected="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
[[ "$actual" == "$expected" ]] || die 'SHA-256 校验失败。'
print_success '发行包完整性校验通过。'

print_step 3 6 '解压并检查发行包'
print_info '正在解压发行包……'
tar -xzf "$tmp/$asset" -C "$tmp"
# 浏览器下载的压缩包会携带 quarantine，解压后去掉，避免系统拦截已校验的发行包。
if command -v xattr >/dev/null 2>&1; then
    xattr -dr com.apple.quarantine "$tmp/lystar-agent" 2>/dev/null || true
fi
[[ -x "$tmp/lystar-agent/lc" ]] || die '发行包缺少 lc。'
[[ -x "$tmp/lystar-agent/lystar" ]] || die '发行包缺少 lystar。'
CandidateVersion="$("$tmp/lystar-agent/lc" --version)"
[[ "$CandidateVersion" == "$VERSION" ]] || die "候选版本校验失败：预期 ${VERSION}，实际 ${CandidateVersion}。"
print_success "发行包检查通过，候选版本为 ${CandidateVersion}。"

print_step 4 6 '写入版本和命令文件'
mkdir -p "$INSTALL_ROOT/versions" "$BIN_DIR"
target="$INSTALL_ROOT/versions/$VERSION"
if [[ ! -d "$target" ]]; then
    mv "$tmp/lystar-agent" "$target.next"
    mv "$target.next" "$target"
else
    existing_version="$("$target/lc" --version)" || die "已有版本目录损坏：$target"
    [[ "$existing_version" == "$VERSION" ]] || die "已有版本目录校验失败：$target"
    print_info "版本目录已存在，复用：$target"
fi

current_target="$(readlink "$INSTALL_ROOT/current" 2>/dev/null || true)"
if [[ -n "$current_target" && "$current_target" != "versions/$VERSION" ]]; then
    replace_symlink "$current_target" "$INSTALL_ROOT/previous"
fi
replace_symlink "versions/$VERSION" "$INSTALL_ROOT/current"
activated_version="$VERSION"
print_success "当前版本已切换到 ${VERSION}。"

print_step 5 6 '创建命令入口并处理 PATH'
write_launcher 'lc'
write_launcher 'lystar'
rm -f "$BIN_DIR/la"
print_success "已创建命令入口：$BIN_DIR/lc 和 $BIN_DIR/lystar。"
ensure_path

print_step 6 6 '检查安装结果'
installed_version="$(HOME="$HOME" "$BIN_DIR/lc" --version)"
[[ "$installed_version" == "$VERSION" ]] || die "安装后的 lc 版本校验失败：预期 ${VERSION}，实际 ${installed_version}。"
alias_version="$(HOME="$HOME" "$BIN_DIR/lystar" --version)"
[[ "$alias_version" == "$VERSION" ]] || die "安装后的 lystar 版本校验失败：预期 ${VERSION}，实际 ${alias_version}。"
print_success "安装结果检查通过：lc 和 lystar 均为 ${VERSION}。"
print_info "安装位置：$target"
previous_service_version="${current_target##*/}"
if ! reconcile_web_services "$VERSION" "$previous_service_version"; then
    if [[ -n "$current_target" && "$current_target" != "versions/$VERSION" ]]; then
        print_warning 'Web 服务切换失败，正在回退到上一个版本……'
        replace_symlink "$current_target" "$INSTALL_ROOT/current"
        activated_version="${current_target##*/}"
        reconcile_web_services "${current_target##*/}" "$VERSION" || print_warning '旧版本 Web 服务未能自动恢复，请运行 lc web service status 查看结果。'
        die_after_activation "升级到 $VERSION 失败，已回退到 ${current_target##*/}。" "${current_target##*/}"
    fi
    die_after_activation "LYStar Code $VERSION 已安装，但 Web 服务启动失败。请运行 lc web service status 查看结果。" "$VERSION"
fi
print_info '新开的终端可直接运行：lc、lystar。'
print_info '首次使用：进入项目目录后执行 /login。'
print_info '用户数据目录 ~/.pi/agent 不会被安装器删除。'
