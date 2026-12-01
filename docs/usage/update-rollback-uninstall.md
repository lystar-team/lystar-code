# 更新、回退与卸载

[返回文档首页](../README.md)

官方安装器把每个版本放在独立目录，通过 `current` 和 `previous` 切换。更新失败不会覆盖当前版本。

## 更新 LYStar

```bash
lc update
```

只更新应用本体：

```bash
lc update --self
```

只更新已安装 Package：

```bash
lc update --extensions
```

更新本体和 Package：

```bash
lc update --all
```

`PI_OFFLINE=1` 或 `--offline` 下不会执行网络更新。

macOS 的 Web 服务是当前用户 LaunchAgent，`lc update` 升级和重启服务都不需要管理员密码。更新失败时安装器自动把 `current` 切回上一个版本并恢复旧服务，不需要人工回滚。

Web 中的 Git HTTPS 操作使用系统 `git-credential-osxkeychain`，凭据由 macOS 钥匙串管理。首次访问会弹一次系统授权，点“始终允许”即可；后台进程不会读取登录密码，也不会等待终端输入。

## 回退

```bash
lc update --rollback
```

回退会交换 `current` 和 `previous`，不修改 `~/.pi/agent`。没有 previous 版本时命令会停止并说明原因。

## 卸载

官方安装器安装的 LYStar Code 可以直接卸载：

```bash
lc uninstall
```

命令会先停止并移除 Web 后台服务，再删除版本目录、命令入口和开始菜单快捷方式。用户数据目录不会删除。无交互终端需要显式确认：

```bash
lc uninstall --yes
```

`lc uninstall <source>` 仍然卸载已安装的 Package，与产品卸载互不影响。使用 npm、pnpm、yarn 或 bun 安装的副本不在此命令范围内，输出会说明对应的包管理器卸载命令。

## 卸载 macOS / Linux

也可以重新运行安装器卸载：

```bash
curl -fsSL https://github.com/lystar-team/lystar-code/releases/latest/download/install.sh -o install.sh
bash install.sh --uninstall
rm install.sh
```

安装器可能为 PATH 写入以下一行，卸载默认不删除它，避免影响用户原有配置：

```bash
export PATH="$HOME/.local/bin:$PATH"
```

确认不再需要 `~/.local/bin` 后，可从 `~/.zprofile`、`~/.bashrc`、`~/.bash_profile` 或 `~/.profile` 人工删除。

## 卸载 Windows

可以先运行 `lc uninstall` 移除程序文件和命令入口。也可以重新运行安装器卸载：

```powershell
irm https://github.com/lystar-team/lystar-code/releases/latest/download/install.ps1 -OutFile install.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
Remove-Item .\install.ps1
```

Windows 安装器会移除 `%LOCALAPPDATA%\LYStarAgent` 并从用户 PATH 删除 launcher 目录。

## 数据保留

更新、回退和卸载都保留：

```text
~/.pi/agent/
项目 .pi/
```

要彻底删除设置、凭据、Session、Skill 和 Extension，先备份需要保留的内容，再人工删除 `~/.pi/agent`。该目录也可能被 Pi 使用，Pi 与 LYStar 共存时不要删除。

## 安装目录

macOS/Linux：

```text
~/.local/share/lystar-agent/versions/<version>/
~/.local/share/lystar-agent/current
~/.local/share/lystar-agent/previous
~/.local/bin/lc
```

Windows：

```text
%LOCALAPPDATA%\LYStarAgent\versions\<version>\
%LOCALAPPDATA%\LYStarAgent\current
%LOCALAPPDATA%\LYStarAgent\previous
%LOCALAPPDATA%\LYStarAgent\bin\lc.cmd
```

网络失败见[网络问题](../troubleshooting/network.md)，版本切换异常见[安装问题](../troubleshooting/installation.md)。
