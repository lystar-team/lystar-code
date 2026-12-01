# 安装问题

[返回文档首页](../README.md)

先运行：

```bash
lc --version
```

根据结果选择下面的排查路径。

## 安装器提示和 PATH

Unix 安装器会显示当前平台、下载工具、安装目录和 PATH 处理方式。正常安装按六个阶段执行，失败时会显示原因，并保留当前版本，不会留下半成品 `current` 指针。

查看帮助：

```bash
bash install.sh --help
```

不希望安装器修改 Shell 配置文件：

```bash
bash install.sh --no-path-update
```

这种情况下，安装器会显示需要手动加入的 PATH 配置。当前终端可以先执行：

```bash
export PATH="$HOME/.local/bin:$PATH"
```



```bash
ls -l ~/.local/bin/lc
printf '%s\n' "$PATH"
```

文件存在但 PATH 没有 `~/.local/bin`：

```bash
export PATH="$HOME/.local/bin:$PATH"
lc --version
```

确认后把同一行写入当前 Shell 的 `~/.zprofile`、`~/.bashrc`、`~/.bash_profile` 或 `~/.profile`，重新打开终端。

Windows：重新打开 PowerShell，再检查：

```powershell
Get-Command lc
[Environment]::GetEnvironmentVariable("Path", "User")
```

## `curl` 或 `wget` 缺失

安装器至少需要一个下载工具。Linux 使用系统包管理器安装 `curl` 或 `wget`；macOS 通常自带 `curl`。也可以在浏览器中从 [GitHub Releases](https://github.com/lystar-team/lystar-code/releases/latest) 手动下载。

## SHA-256 校验失败

不要继续解压或运行归档。删除本次下载后重试：

- 确认归档和 `SHA256SUMS` 来自同一个 Release。
- 关闭会替换下载内容的第三方脚本转发站。
- 检查代理是否返回了 HTML 错误页。
- 多次失败时记录版本、资产文件名和实际 SHA-256。

## `发行包缺少 lc` 或版本 smoke 失败

安装器会在切换 `current` 前停止，原版本仍可用。检查临时目录清理后重新运行；稳定复现时提交版本、系统、架构和完整错误。

## Web 服务切换失败

安装器完成应用版本切换后，才重写 Web Gateway 和 Web Runtime 服务。服务启动或健康检查失败时：

- 安装器自动把 `current` 切回上一个版本，并恢复旧版本的 Web 服务。
- 没有可回退版本时保留新应用版本，报告具体失败原因。
- Runtime IPC 和 Gateway `/healthz` 均通过后，才提交新的服务版本。

查看应用版本和服务版本：

```bash
lc --version
lc web service status
```

修复问题后重试服务切换：

```bash
lc web service reconcile
```

## macOS 提示无法验证开发者或已损坏

发行包尚未完成 Developer ID 签名和公证，浏览器下载会给归档打上 quarantine 标记。安装器在解压后会清除该标记并校验 SHA-256；仍然被拦截时，把项目目录加入白名单后重试：

```bash
xattr -dr com.apple.quarantine ~/.local/share/lystar-agent
```

已经用 `curl ... | bash` 安装时不会出现该提示。

## macOS 后台读不到项目文件

服务是当前用户 LaunchAgent，访问“桌面”“文稿”“下载”时受系统隐私保护限制。到系统设置 → 隐私与安全性 → 完全磁盘访问，添加：

```text
~/.local/share/lystar-agent/current/lc
```

把项目放在其他目录（例如 `~/Developer`）可以跳过这一步。

## macOS 旧版系统级服务仍在运行

早期版本把 Gateway 装成 root LaunchDaemon。`lc web service status` 会给出一次性清理命令；执行后不再需要管理员授权：

```bash
sudo /bin/launchctl bootout system/com.lystar.web-gateway.$(id -u)
sudo /bin/rm -f /Library/LaunchDaemons/com.lystar.web-gateway.$(id -u).plist
```

## 无法回退

```bash
lc update --rollback
```

只有通过官方安装器升级且存在 previous 版本时才能回退。手动解压安装没有 previous 指针。

## 终端退出后显示异常

先执行：

```bash
reset
```

再次启动时使用 inline：

```bash
lc --no-alt-screen --no-mouse
```

提交问题时附终端名称、`TERM`、是否在 tmux/Zellij 中、终端尺寸和退出方式。

网络超时见[网络问题](network.md)，Windows Bash 见[Windows 问题](windows.md)。
