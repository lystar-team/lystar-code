# LYStar Code 验证记录

> 更新日期：2026-12-27
>
> 本文件只记录当前 TypeScript TUI、Web Runtime、Web Runtime Protocol 和发行链路的验证。历史原生终端实验记录已移除，不作为当前实现证据。

## 当前事实

- 正式 CLI 入口是 `packages/coding-agent/src/main.ts`，使用 TypeScript Interactive TUI。
- Web 客户端使用 `packages/web-protocol`、`packages/web-runtime`、Transcript 分页、Session lease、operation journal、content reference 和标准 `ui_request`/`ui_response`。
- Unix 发行包包含 `lc`/`lystar` 可执行入口和 `web/` 静态资源；Windows 包包含 `lc.exe`、`lystar.cmd` 和承载 standalone TUI 的 `lystar-terminal.exe`。
- 上游 Pi 基线为 `v1.12.0`（`145f6b3a1f9239e82e587ad60a17290227ae1b55`）；LYStar 产品版本事实源为 `packages/coding-agent/package.json` 的 `piConfig.productVersion`。当前正式版本为 `1.12.0-lystar.3`，上一正式 Tag 为 `v1.12.0-lystar.2`。

## 1.12.0-lystar.3 自动发布验证

- 记录时间：2026-12-27T13:23:44.535Z。Annotated Tag `v1.12.0-lystar.3` 指向 `4ec03bb28b4b162ea11591662a7a306d48d662bf`；Release workflow `52105073713` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/home/yean/.cache/ly-release-web.VmU7YPjm/lystar-release-1.12.0-lystar.3-v78JAR`。

## 1.12.0-lystar.2 自动发布验证

- 记录时间：2026-12-27T11:15:44.140Z。Annotated Tag `v1.12.0-lystar.2` 指向 `1bb54cbd8962535e4278ff6e8aae4fbcef4a2789`；Release workflow `52088128778` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/home/yean/.cache/ly-release3.em8Q6TzV/lystar-release-1.12.0-lystar.2-Ukq28O`。

## 1.12.0-lystar.1 自动发布验证

- 记录时间：2026-12-27T04:38:51.411Z。Annotated Tag `v1.12.0-lystar.1` 指向 `bc6f9e4846f61a81585529ac378f14f39f799353`；Release workflow `52056547618` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/home/yean/.cache/lc-ci.6VVCp2/temp/lystar-release-1.12.0-lystar.1-ALZ5fz`。

## 1.5.0-lystar.6 自动发布验证

- 记录时间：2026-12-02T06:24:58.034Z。Annotated Tag `v1.5.0-lystar.6` 指向 `76125cef0363d61097e59393f407021f31d57718`；Release workflow `46823829846` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.5.0-lystar.6-10wolH`。

## 1.5.0-lystar.5 自动发布验证

- 记录时间：2026-12-02T04:28:04.125Z。Annotated Tag `v1.5.0-lystar.5` 指向 `0c4222e8961208fbe9ba30172b88e38c8db1437a`；Release workflow `46809414712` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.5.0-lystar.5-3L2ZqV`。

## 1.5.0-lystar.4 自动发布验证

- 记录时间：2026-12-01T04:39:53.799Z。Annotated Tag `v1.5.0-lystar.4` 指向 `8c540078bfdccb0604b7443df3f1346618755399`；Release workflow `46576739000` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.5.0-lystar.4-gL2tE7`。

## 1.5.0-lystar.3 自动发布验证

- 记录时间：2026-12-01T04:21:21.378Z。Annotated Tag `v1.5.0-lystar.3` 指向 `3d37d6c44989fd541f7c5a77fbe01e3fd62acef5`；Release workflow `46574454957` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.5.0-lystar.3-kefwxm`。

## 1.5.0-lystar.3 macOS 真机验收

- 记录时间：2026-12-01T04:32Z。workflow `macos-smoke.yml` 运行 `46576310614` 在 `macos-15`（darwin-arm64）和 `macos-15-intel`（darwin-x64）两个原生 runner 全部成功。
- 两个架构均从公开 Release 下载归档，校验 SHA-256 和 `install.sh` 资产，确认归档不含 `web/bin/{sudo,security,osascript,git-credential-lystar}` 与 `PrivilegedHelperTools`，且 `native/darwin/prebuilds/<platform>/darwin-platform.node`、`native/session-index/<platform>/lystar-session-index` 存在。
- 安装后 `lc --version`、`lystar --version`、`lc --help` 均正常执行，`current/lc` 为对应架构的 Mach-O 可执行文件。
- `lc web service install|status|restart|uninstall --non-interactive` 全程无 `sudo`：`status` 报告 `installed: true`、`running: true`、`manager: "launch-agent"`；plist 位于 `~/Library/LaunchAgents`，不含 `UserName`；`launchctl print gui/<uid>/com.lystar.web-gateway.<uid>` 成功；卸载后 plist 删除，`/Library/PrivilegedHelperTools`、`/etc/sudoers.d`、`web/bin/sudo` 均不存在。

## 1.5.0-lystar.2 自动发布验证

- 记录时间：2026-11-03T06:40:52.284Z。Annotated Tag `v1.5.0-lystar.2` 指向 `5182723251cefcd6355a9d380ea009b7372613a9`；Release workflow `41590974615` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.5.0-lystar.2-dZRtRD`。

## 1.3.0-lystar.24 自动发布验证

- 记录时间：2026-10-27T09:54:04.666Z。Annotated Tag `v1.3.0-lystar.24` 指向 `de09bcf1ed59f35c300b593885d8dfcb38dad272`；Release workflow `40483721281` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.24-MhjqNL`。

## 1.3.0-lystar.23 自动发布验证

- 记录时间：2026-10-27T07:16:17.303Z。Annotated Tag `v1.3.0-lystar.23` 指向 `d96014a6f6f36c3d0c020ffdb465f5fc07348fbd`；Release workflow `40465622063` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.23-W2LoHQ`。

## 1.3.0-lystar.22 自动发布验证

- 记录时间：2026-10-23T02:27:59.057Z。Annotated Tag `v1.3.0-lystar.22` 指向 `2516c992e492ae0cacba0752028d6ad8cdb7f9d2`；Release workflow `39889303798` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.22-NZl3yg`。

## 1.3.0-lystar.21 自动发布验证

- 记录时间：2026-10-21T21:14:42.299Z。Annotated Tag `v1.3.0-lystar.21` 指向 `75e637ed526f5797754fab9cad6114cfbe1136d7`；Release workflow `39676633823` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.21-Pep172`。

## 1.3.0-lystar.20 自动发布验证

- 记录时间：2026-10-21T09:19:25.332Z。Annotated Tag `v1.3.0-lystar.20` 指向 `df7d8737d5357c0273720a4d6839653e373a2665`；Release workflow `39575283629` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.20-F8owdJ`。

## 1.3.0-lystar.19 自动发布验证

- 记录时间：2026-10-20T14:47:49.243Z。Annotated Tag `v1.3.0-lystar.19` 指向 `064cff9001bc3f70e5bb6188082e78f58c65ece5`；Release workflow `39440422054` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.19-tKOZOw`。

## 1.3.0-lystar.18 自动发布验证

- 记录时间：2026-10-20T12:41:01.939Z。Annotated Tag `v1.3.0-lystar.18` 指向 `83109a906d80c120fa255c47a562fb5b5ad223ee`；Release workflow `39423574981` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.18-yURxEN`。

## 1.3.0-lystar.15 自动发布验证

- 记录时间：2026-10-20T06:06:09.572Z。Annotated Tag `v1.3.0-lystar.15` 指向 `227ae2a679c3e085537fd5931c7d897b98a2a8f2`；Release workflow `39378055068` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.15-nLGTQ1`。

## 1.3.0-lystar.14 自动发布验证

- 记录时间：2026-10-19T23:32:06.049Z。Annotated Tag `v1.3.0-lystar.14` 指向 `377679d9987d559365cfb2bac05b0ac41fcd7193`；Release workflow `39341655236` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.14-3vaHeY`。

## Web 历史加载与取消验证

- Linux x64：完整 `npm run check` 与 `git diff --check` 通过；Web、Runtime、Protocol 和 Gateway 的 154 项相关既有测试通过。
- Gateway 的 `runtime-protocol-upgrade.test.ts` 3 项通过：活跃旧 Runtime 保留运行，空闲旧 Runtime 可替换并连接协议 15。
- 真实 HTTP 链路连续取消 100 次历史加载、传输层突发取消 500 次、取消 1000 个排队读取任务后，待处理请求归零，共享连接及 Go 索引进程保持可用，后续会话读取成功。
- 128 MiB 文件的 12 次原生读取取消全部返回取消响应，本次最长 2 毫秒。压力验证结果保存在 `/tmp/lystar-history-cancel-stress-result.json`。

## 1.3.0-lystar.13 自动发布验证

- 记录时间：2026-10-19T14:56:13.596Z。Annotated Tag `v1.3.0-lystar.13` 指向 `023f412e23cee42ef5872fc3664e7a0cf66e4d8c`；Release workflow `39272734984` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.13-7qEHfE`。

## 1.3.0-lystar.12 自动发布验证

- 记录时间：2026-10-19T14:09:58.690Z。Annotated Tag `v1.3.0-lystar.12` 指向 `2c8fa7a9d6363d70fe290143c90d5f8fdaeebd46`；Release workflow `39265610351` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.12-0G8vVE`。

## 1.3.0-lystar.11 自动发布验证

- 记录时间：2026-10-19T09:05:30.387Z。Annotated Tag `v1.3.0-lystar.11` 指向 `28cebc44b3efc5da503265923a62a283984c9a46`；Release workflow `39225986831` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.10` 升级至 `v1.3.0-lystar.11`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.11-YZNL39`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.10 自动发布验证

- 记录时间：2026-10-19T07:39:16.981Z。Annotated Tag `v1.3.0-lystar.10` 指向 `89069facb29591939a21c6ba84b303258e867044`；Release workflow `39216613751` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.9` 升级至 `v1.3.0-lystar.10`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.10-QGKo4o`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.9 自动发布验证

- 记录时间：2026-10-18T10:29:40.207Z。Annotated Tag `v1.3.0-lystar.9` 指向 `35e89a8276cdfb9206562b05444455b14eae82bf`；Release workflow `39119023938` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.7` 升级至 `v1.3.0-lystar.9`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.9-cnOm3I`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.7 自动发布验证

- 记录时间：2026-10-18T10:02:44.367Z。Annotated Tag `v1.3.0-lystar.7` 指向 `a85a7b72c3bb019dcc4139d2a1379c38b9795a2a`；Release workflow `39117056850` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.6` 升级至 `v1.3.0-lystar.7`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.7-zQVMVT`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.6 自动发布验证

- 记录时间：2026-10-17T16:32:12.817Z。Annotated Tag `v1.3.0-lystar.6` 指向 `7d14684b7131ff874ec75330002e9d0a79fb60fc`；Release workflow `39049249104` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.5` 升级至 `v1.3.0-lystar.6`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.6-hENMhd`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.5 自动发布验证

- 记录时间：2026-10-17T10:34:58.728Z。Annotated Tag `v1.3.0-lystar.5` 指向 `a06f1431ffd30c4e58e7915ce64dc1308e6e497e`；Release workflow `39024932510` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.4` 升级至 `v1.3.0-lystar.5`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.5-iv0uK9`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.4 自动发布验证

- 记录时间：2026-10-17T10:19:25.790Z。Annotated Tag `v1.3.0-lystar.4` 指向 `13e9803bfbdd6f63e847709996e675858370b434`；Release workflow `39023952971` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.3` 升级至 `v1.3.0-lystar.4`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.4-w8SmMG`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.3 自动发布验证

- 记录时间：2026-10-17T06:23:41.934Z。Annotated Tag `v1.3.0-lystar.3` 指向 `47b836c054627a4dad5af65ef4dd7964f448ca26`；Release workflow `39009338313` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产清单、五平台 manifest 与 SHA 清单、三个安装器一致性校验通过；linux-x64 归档 SHA 和大小校验通过；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.2` 升级至 `v1.3.0-lystar.3`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.3-CAqaZX`。未自动执行真实模型请求或手工终端检查。

## 智能体协作修复验证（2026-10-16，Linux x64）

- 协作回合逐条传递发送者类型、成员名称、回复关系与任务关联，并向模型补充真人用户、主智能体和同事智能体的身份规则。普通 `room_send` 的可选参数允许显式 `null`，解决真实模型因必填参数补入能力租约、随后被普通消息路径拒绝的问题。
- 看板保留待认领、进行中、阻塞和已完成四列。任务结果与评论渲染 Markdown，变更文件提供补丁预览；编辑与评论默认收起。主智能体核对产物后，通过 `room_task_update` 接收或退回重做。
- 讨论、认领和执行沿用角色的工具配置；恢复协作会话时不再沿用历史临时工具集，回合开始前完成扩展启动。执行会话调用 Room 工具时使用负责成员的身份。认领成功后由 Runtime 结束成员回合并启动工作区执行，不依赖模型自行停止。
- 同一问题已通过 `room_send` 回答时，不再自动追加答案。过期认领通知跳过投递，认领回合不自动回复，避免旧消息触发重复执行。执行结果持久化并完成 Runtime 清理后再通知等待方，避免接收时仍持有写锁。
- 最新完整 `npm run check` 通过；Coding Agent 的 4 个既有测试文件、11 项通过，Runtime 的 6 个既有测试文件、33 项通过。只同步原有夹具和失配断言，没有新增测试文件、用例或放宽完成标准。日志为 `/tmp/lystar-tools-core2.log` 与 `/tmp/lystar-tools-runtime-verified.log`。
- 在独立 Agent 目录和临时非 Git 项目中，使用当前角色的 `upstream / gpt-6-luna / high` 完成真实问答、patch 任务认领、工作区执行、主会话接收和目录回收。同一问题提问一次、回答一次；执行会话实际成功调用 Bash、Codemode、MCP 状态查询、Room 任务工具、Write 和 Read。成员回合未写文件，`create_agent`、`session_create` 在全部四个会话中均不可用，其余角色工具保留。`delivery.txt` 已接收到主项目，任务为 done、工作区为 released，待投递消息为零。结果为 `/tmp/lystar-room-tools-live-bbV4Hv/result.json`，日志为 `/tmp/lystar-room-tools-live-verified.log`。
- agent-browser 已检查简化后的四列看板、Markdown 代码块、评论标题/表格/列表、补丁预览和默认折叠状态；桌面与手机 390px 页面无横向溢出，浏览器无异常。截图为 `/tmp/lystar-simplify-markdown-desktop.png` 与 `/tmp/lystar-simplify-task-mobile.png`。
- 当前证据覆盖定向用例和一次最终真实链路，未验证长时并发；索引关闭时偶发的未处理拒绝尚未定位。真实模型只覆盖 patch 模式；Git worktree 的改动保留与冲突接收沿用既有用例证据。

## 1.3.0-lystar.2 自动发布验证

- 记录时间：2026-10-16T04:42:37.503Z。Annotated Tag `v1.3.0-lystar.2` 指向 `5e2853fe6797694070d7357e342cfa88ff78eeb1`；Release workflow `38850440360` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.3.0-lystar.1` 升级至 `v1.3.0-lystar.2`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.2-Cqjxbq`。未自动执行真实模型请求或手工终端检查。

## 1.3.0-lystar.1 自动发布验证

- 记录时间：2026-10-16T01:56:29.602Z。Annotated Tag `v1.3.0-lystar.1` 指向 `fee080de94514fc3d93869949a7da3b2c5efaa2e`；Release workflow `38836463110` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.2.0-lystar.4` 升级至 `v1.3.0-lystar.1`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.3.0-lystar.1-LyIHLP`。未自动执行真实模型请求或手工终端检查。

## Pi v1.3.0 合并验证（2026-10-16，Linux x64）

- 合入 upstream Tag `v1.3.0`；保留 LYStar 产品发行配置、中文全屏 TUI、Web 工作台、角色协作、来源上下文、Codemode steering、ultra 思考级别和安装更新入口。模型数据使用该 Tag 的固定 typed catalog，经现有 hydrate 工具生成，避免实时目录删除现有默认模型。
- `npm run build:offline`、完整 `npm run check` 通过；Agent 定向测试 76 项、模型请求定向测试 102 项、Coding Agent 设置/工具恢复/分享/协作定向测试 165 项通过，共 343 项。清理 10 个固定名称、过时界面或事件快照用例及两处重复快照断言；未新增测试。
- `./test.sh` 全量未通过；仍有来源上下文、旧工具列表、edit 终止、实验 PTY/remote、Web 组件和 Runtime 缓存/投影等测试失败，未将其记为通过。

## 1.2.0-lystar.4 自动发布验证

- 记录时间：2026-10-15T17:39:17.202Z。Annotated Tag `v1.2.0-lystar.4` 指向 `9b3f69a9e387e47dbf7d1dad19de9606e915b0a5`；Release workflow `38776524507` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.2.0-lystar.3` 升级至 `v1.2.0-lystar.4`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.2.0-lystar.4-Ec6FoF`。未自动执行真实模型请求或手工终端检查。

## 1.2.0-lystar.3 自动发布验证

- 记录时间：2026-10-14T13:04:25.778Z。Annotated Tag `v1.2.0-lystar.3` 指向 `8f0fe88c5edf7ef5e2ad2ce67a7fd52764881a39`；Release workflow `38566565921` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.2.0-lystar.2` 升级至 `v1.2.0-lystar.3`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.2.0-lystar.3-jVUcOs`。未自动执行真实模型请求或手工终端检查。

## 1.2.0-lystar.2 自动发布验证

- 记录时间：2026-10-14T04:36:12.298Z。Annotated Tag `v1.2.0-lystar.2` 指向 `46da4e34867abf35267ad9051e86498f22bc6fc5`；Release workflow `38510401207` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.2.0-lystar.1` 升级至 `v1.2.0-lystar.2`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.2.0-lystar.2-3CYlZB`。发布脚本日志为 `/tmp/lystar-release-1202.log`，退出码为 `0`。
- 补充终端检查：Node CLI 与正式 Linux x64 Bun standalone 均从 `/tmp` 的独立 tmux 启动，默认模型均返回 `RELEASE_SMOKE_OK`，并正常退出。正式包的 `/settings`、`80x24`、`80x8` 和 `120x36` 检查通过；交互证据为 `/tmp/lystar-release-1202-node-pty.log` 和 `/tmp/lystar-release-1202-public-pty.log`。其他四平台未执行实机交互。
- 本次 `npm run build:offline`、完整 `npm run check`、Unix 安装器检查和 38 项发行测试通过。Web 定向测试 52 项通过；Runtime 的 Transcript reader/projection 定向测试共 41 项，其中 40 项通过，隐藏扩展消息的 `display: false` 投影断言失败，与下方 `1.1.0-lystar.9` 已记录的失败一致。本次未修改该投影代码或测试，未将此项记为通过。

## 1.2.0-lystar.1 发布后验证（2026-10-13）

- Annotated Tag `v1.2.0-lystar.1` 指向 `96049cd4686ebea46574836733c57f1f53b25791`。Release workflow `38467995118` 的五平台原生构建、候选校验和发布共 7 个 job 全部成功；Release 于 `2026-10-13T21:12:18Z` 公开发布，不是 draft/prerelease，GitHub latest 指向本版。
- 下载的 10 个公开资产通过 metadata、五平台归档 SHA-256 和三个安装器一致性校验。Linux x64 归档的来源证明检查限定本仓库、`release.yml`、本版 Tag 与上述发行提交。
- 隔离 HOME 中从 `1.1.0-lystar.13` 执行 `lc update` 成功升级；`current` 指向 `versions/1.2.0-lystar.1`，`previous` 保留 `.13`。重复更新报告已是最新版本，两个链接保持不变；正式包版本、帮助和离线模型列表通过。
- Node CLI 与正式 Linux x64 Bun standalone 的独立 tmux 交互均返回 `RELEASE_SMOKE_OK`。正式包的 `/settings`、`80x24`、`80x8`、`120x36` 和退出检查完成；其他四平台的证据为原生 runner 构建与归档检查，未替代实机交互。
- 验证资产：`/tmp/lystar-release-1.2.0-lystar.1-nZhZwW`；正式包交互证据：`/tmp/lystar-120-public-bun-pty.log`。发布续跑日志：`/tmp/lystar-120-release-resume.log`，退出码为 `0`。两次 GitHub 状态查询的临时 `502` 未改变版本或 Tag。
- 自动文本审查有两项未完成：`.husky/pre-commit` 无扩展名，工具不支持；`packages/ai/src/providers/compat-schema.ts` 的审查响应格式无效。未记为自动审查全部通过；完整 `npm run check` 和相关模型接口测试已通过。

## Pi v1.2.0 合并验证（2026-10-13，Linux x64）

- 合入 upstream Tag `v1.2.0`（`06a466935536f8c9bcacb2d5efc0fc021be1bdff`）。保留 LYStar 产品与发行配置、中文全屏 TUI、Web 工作台和 CBOR 协议、角色协作、消息来源和上下文 Provider、Codemode steering、`ultra` 思考级别及安装更新入口。
- `npm run build:offline`、完整 `npm run check` 和 Coding Agent schema 生成通过。模型接口定向测试 70 项、Codemode sandbox/portable/deterministic 190 项、TUI 渲染/全屏/输入 185 项通过；Settings/Resource Loader/Workspace 138 项通过。Session、Codemode 和 room hook 核心测试 69 项中 64 项通过；Web Runtime 定向测试 55 项中 54 项通过。
- 三项失败已在合并前提交 `8c2a616ba` 的独立 worktree 中复现：Web Session 列表缓存的旧调用断言、extension-origin steering 排队断言、nested edit 同版本终止断言。另三项 upstream 新增 custom-message 测试直接调用 `triggerTurn` 而未提供 origin，与 LYStar 既有来源上下文要求不兼容；保留该要求，不将这些测试记为通过。
- Subagent、Session 来源、自动命名及 user-message Prompt 路径的定向测试 51 项通过；其中四项 custom-message 路径未纳入这次定向执行。未新增自写测试。
- Node CLI 的真实非交互请求及独立 tmux 中的交互请求均返回 `RELEASE_SMOKE_OK`。本机 MCP `/mcp` 重复注册及两个模型筛选警告未影响回复。五平台发行资产与 Bun standalone 交互的结果见本版发布后验证。

## 1.1.0-lystar.13 自动发布验证

- 记录时间：2026-10-13T07:09:17.289Z。Annotated Tag `v1.1.0-lystar.13` 指向 `1fb4857bbf162b40a65af8df570bb9ee6d3001e7`；Release workflow `38358856867` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.1.0-lystar.12` 升级至 `v1.1.0-lystar.13`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.1.0-lystar.13-tVsu93`。未自动执行真实模型请求或手工终端检查。

## 1.1.0-lystar.12 自动发布验证

- 记录时间：2026-10-12T03:40:40.058Z。Annotated Tag `v1.1.0-lystar.12` 指向 `32cbe85d5364c4a7bb2a04fadd1bdfb9a2d5a5f3`；Release workflow `38199662141` 的全部 job 成功，公开 Release 不是 draft/prerelease。
- 10 个公开资产通过 metadata、SHA 和安装器一致性校验；linux-x64 来源证明及独立包版本、帮助、离线模型列表通过。
- 隔离 HOME 中从 `v1.1.0-lystar.11` 升级至 `v1.1.0-lystar.12`；current/previous 和重复更新检查通过。
- 验证产物：`/tmp/lystar-release-1.1.0-lystar.12-EcnosB`。未自动执行真实模型请求或手工终端检查。

## 1.1.0-lystar.11 发行前验证（2026-10-12，Linux x64）

- 本次递增产品与 workspace 版本，同步内部依赖、根锁文件、shrinkwrap 和 install-lock。运行时代码沿用 `.10`。
- 在独立发布 worktree 中完成 `npm ci --ignore-scripts`、`npm run build:offline`、`npm run check` 和 `bash scripts/test-install-sh.sh`。干净工作区首次检查因缺少已构建的 Pi Protocol 声明失败；构建后完整检查通过。
- 已有 `config`、`lystar-updater`、`version-check` 测试共 37 项通过；`generate-release-metadata.test.mjs` 的 1 项测试通过。未新增或修改测试，未为版本递增重跑完整测试。
- Linux x64 独立归档生成成功，SHA256、`lc --version`、帮助和离线模型列表通过。Web 构建保留超过 500 kB 的 chunk 提示；Bun 编译打印 directory mismatch 内部提示，命令成功且生成包可启动。
- Node CLI 和 Bun standalone 从 `/tmp` 的独立 tmux socket 启动，默认模型 `gpt-6.1-sol` 均返回 `RELEASE_SMOKE_OK`，两个临时终端正常退出。

## 1.1.0-lystar.11 发布后验证（2026-10-12）

- Annotated Tag `v1.1.0-lystar.11` 指向 `259ef2f080de6002ee0db64e6c95cdbf4e7dc72b`。Release workflow `38168859982` 的五平台原生构建、候选校验和发布共 7 个 job 全部成功；公开 Release 于 `2026-10-11T19:42:30Z`（北京时间 2026-10-12 03:42:30）发布，不是 draft/prerelease，GitHub latest 指向本版。
- 全部 10 个公开资产下载到 `/tmp/lystar-release-11-public`。五平台归档通过 `SHA256SUMS`，`generate-release-metadata.mjs --verify` 确认 manifest、归档大小与 SHA、三个安装器一致。仅在临时 verifier 中将源码 `install.cmd` 规范为 CRLF。
- Linux x64 归档的 `gh attestation verify` 通过，限定仓库 `lystar-team/lystar-code`、`.github/workflows/release.yml`、本版 Tag 和上述发布提交。
- 在隔离 `/tmp/lystar-release-11-upgrade-home` 中，从 `.10` 执行 `lc update` 成功升至 `.11`；`current` 指向 `versions/1.1.0-lystar.11`，`previous` 保留 `.10`。重复更新报告已是最新版本，两个链接保持不变；正式安装包的帮助与离线模型列表通过，用户默认安装和既有 Web 服务未修改。
- 本机实机证据限于 Linux x64；其他四平台的证据为原生 runner 构建与归档检查。自动文本审查未覆盖 Changelog 和临时验证脚本，不记为自动审查全部通过。

## 1.1.0-lystar.10 发行前验证（2026-10-11，Linux x64）

- 修复发布元数据生成器对 `install.cmd` 仓库 URL 只替换首个匹配的问题。临时五平台归档 fixture 的 metadata 生成和 `--verify` 通过；安装器中两处地址均指向正式仓库，且无占位符残留。
- `npm run check`、`npm run build:offline` 和 `bash scripts/test-install-sh.sh` 通过。Web 构建报告超过 500 kB 的 chunk；Bun 编译器打印 directory mismatch 内部错误提示，但命令成功。
- `bash scripts/build-binaries.sh --skip-install --skip-build --offline-model-data` 生成 `.10` Linux x64 归档；归档 SHA256、`lc --version`、帮助、离线模型列表和包/锁文件/manifest/binary 五处版本一致性检查通过。
- 本机只验证 Linux x64。完整测试未为本次发行元数据修复重跑；`.9` 的失败已记录在下方预发行记录。本次 Release workflow 已完成五平台构建和候选校验，详见 `.10` 发布后验证。

## 1.1.0-lystar.10 发布后验证（2026-10-11）

- Tag `v1.1.0-lystar.10` 指向提交 `11b139d6585885ee508ea35f55f58ee57956d74e`。Release workflow `38131894009` 的五平台构建、候选校验、attestation 和 publish 均通过；公开 Release 于 `2026-10-11T10:29:56Z` 发布，共 10 个资产。
- 从 GitHub 下载的五个平台归档均通过 `SHA256SUMS`。临时 verifier 的 `generate-release-metadata.mjs --verify` 检查 manifest、归档大小与哈希及三个安装器均通过；只在临时目录把源码 `install.cmd` 规范为 CRLF。发布版 `install.cmd` 的两处地址均指向正式仓库，没有占位符。
- 在隔离 `/tmp` HOME 中安装 `.9` 后运行 `lc update`，成功升至 `.10`；`current` 指向 `versions/1.1.0-lystar.10`，`previous` 保留 `.9`。再次运行更新显示已是最新，两个链接保持不变；未修改用户 HOME。

## 1.1.0-lystar.9 发行前验证（2026-10-11，Linux x64）

- `npm run check`、`npm run build:offline` 和 `bash scripts/test-install-sh.sh` 通过。Web 打包报告超过 500 kB 的 chunk；Bun 编译器打印 directory mismatch 内部错误提示，但构建命令返回成功。
- 定向测试：AI 12 项、Codemode 62 项、Coding Agent 27 项和 Web 18 项通过；Agent 38 项中 37 项通过，1 项旧事件序列断言失败。`./test.sh` 在 Web Runtime 的 372 项中 366 项通过、6 项失败，并报告 1 个 `SessionReadIndex.dispose` 未处理拒绝；失败涉及 models.dev 请求与测试 fetch mock 的交互、Session 列表缓存调用断言和 `display: false` Transcript 投影断言。未修改测试文件。
- `bash scripts/build-binaries.sh --skip-install --skip-build --offline-model-data` 生成 `.9` Linux x64 归档；`sha256sum -c SHA256SUMS`、`lc --version`、`lc --help` 和 `PI_OFFLINE=1 lc --list-models` 通过。
- 在 `/tmp` 的独立 tmux PTY 中启动发行二进制，默认模型 `gpt-6-luna` 返回 `RELEASE_SMOKE_OK`。本机已有 MCP 扩展重复注册 `/mcp` 的警告未影响回复，未修改用户配置。
- 本机证据限于 Linux x64。Darwin ARM64/x64、Linux ARM64 和 Windows x64 将由本次 Tag 触发的原生 runner workflow 构建、校验并发布。

## 1.1.0-lystar.9 发布后验证（2026-10-11）

- Tag `v1.1.0-lystar.9` 对应提交 `eb607f3e97fe976b6d3969cc92780d7b313908af`。Release workflow `38130314122` 的五平台构建、候选校验、attestation 和 publish job 均通过；公开 Release 于 2026-10-11 10:04 UTC 发布，包含五个平台归档、三种安装器、manifest 和 SHA256SUMS，共 10 个资产。
- 从 GitHub 下载的五个平台归档均通过 `SHA256SUMS` 校验。发布后的 `install.cmd` 检查发现 PowerShell fallback URL 仍含 `__LYSTAR_RELEASE_REPOSITORY__`；当前 curl.exe 路径地址正确。该问题已在 `.10` 修复并验证；不修改 `.9` tag 或资产。

## 1.1.0-lystar.4 发行前验证（2026-10-09，Linux x64）

- `npm run check` 和 `bash scripts/test-install-sh.sh` 通过。本次只移除 Web 项目栏独立的工作区管理入口，版本与内部依赖同步至 `1.1.0-lystar.4`。
- `taskset -c 0-3 npm run release:local -- --out /tmp/lystar-1.1.0-lystar.4-local-release --force --skip-check --skip-bun-install` 通过，包含离线构建、打包、隔离 `./test.sh`、Linux x64 standalone 和 npm consumer 安装验证。静态检查单独执行；未执行另一套 Bun 包管理器安装。
- 完整测试中 Coding Agent 3259 项、Web 452 项、Web Runtime 372 项、Web Protocol 42 项通过。此前默认并行运行分别出现压缩测试超时和协作测试清理期间的 ENOENT；对应定向测试通过，限制为 4 个 CPU 后完整发行验证通过，未修改测试或实现。
- Node 安装包与 Bun standalone 从 `/tmp` 的独立 tmux socket 启动，版本均返回 `1.1.0-lystar.4`，离线模型列表及真实模型交互请求通过，两者收到 `RELEASE_SMOKE_OK`。本机已有 MCP 扩展命令重复警告未影响回复，未调整用户配置。
- 发布脚本刷新出的模型数据不属于本次变更，已恢复仓库原有数据；恢复后 `npm run check` 通过。本机证据仅限 Linux x64，其他四平台由 Tag 工作流构建并验证。

## 1.1.0-lystar.3 发行前验证（2026-10-09，Linux x64）

- `npm run check`、`./test.sh` 和 `npm run build:offline` 通过；Web 会话竞争定向测试 19 项、Gateway reload route 测试 3 项通过。
- `bash scripts/test-install-sh.sh` 通过；`npm run check:package-install` 的 13 个隔离 package consumer 安装检查通过。
- `bash scripts/build-binaries.sh --offline-model-data` 生成 Linux x64 发行包；归档 SHA-256 与 `release-manifest.json` 一致。解压后 `lc --version` 返回 `1.1.0-lystar.3`，帮助和 `PI_OFFLINE=1 lc --list-models` 通过。
- 从 `/tmp` 的独立 tmux 会话启动 Node CLI 和 Bun 发行包，分别提交真实模型请求；两者均返回 `RELEASE_SMOKE_OK`。本机现有模型筛选显示两条未匹配警告，但模型列表和请求正常，未修改用户配置。
- 本机只验证 Linux x64。macOS、Linux ARM64 和 Windows 构建、候选资产校验及 Release 由本次 Tag 触发的原生 runner workflow 执行；本机未验证这些平台的实机交互。

## 1.1.0-lystar.3 发布后验证（2026-10-09）

- Annotated Tag `v1.1.0-lystar.3` 指向 `e41ea78cf4223b84ad1504025ddedcee30da5db8`。Release workflow `37883454852` 的 5 个平台构建、候选校验和发布共 7 个 job 全部成功；Release 于 `2026-10-09T04:26:05Z` 公开发布，不是 draft 或 prerelease。
- Release 有 10 个预期资产：5 个平台归档、3 个安装器、`SHA256SUMS` 和 `release-manifest.json`。全部下载后，`generate-release-metadata.mjs --verify` 确认 manifest、归档大小与 SHA-256、校验清单和安装器内容一致。为匹配 `.gitattributes`，只在临时校验副本中把 `install.cmd` 转为 CRLF；仓库文件未修改。
- Linux x64 归档通过 `gh attestation verify`；验证限定仓库 `lystar-team/lystar-code`、`.github/workflows/release.yml` 和来源 Tag `v1.1.0-lystar.3`，attestation 列出本版全部 10 个资产。
- 在隔离 `/tmp` HOME 中安装 `1.1.0-lystar.2` 后执行 `lc update`，成功升级至 `.3` 且下载 SHA 校验通过；`current` 指向 `versions/1.1.0-lystar.3`，`previous` 保留 `versions/1.1.0-lystar.2`。再次执行 `lc update` 显示已是最新版本。
- Workflow 提示 `actions/upload-artifact` 的 Node.js 20 声明已弃用并被 runner 强制使用 Node.js 24；不影响 job 成功。

## 1.1.0-lystar.1 发行前验证（2026-10-08，本机 gate 通过）

- 原改动已提交为 `9ef54350d`，Pi `v1.1.0` 合并为 `9a081e849`；保留 LYStar 的快照行范围编辑、Tool Recovery、中文全屏 TUI、Web 工作台、角色协作、Context Provider 和 `lc`/`lystar` 入口。
- 获得用户授权后，只适配已有测试断言和 mock，不新增或删除用例。修复 Bash 卡片未采用记录耗时、结算回调被取消后仍报告完成的真实回归。
- `npm run check` 通过；`npm --workspace @earendil-works/pi-env run build:daemon` 补齐本机 Rust daemon。
- `npm run release:local -- --out /tmp/lystar-1.1.0-local-release --force --skip-check --skip-bun-install` 成功完成严格模型目录生成、全量离线构建、npm tarball 打包、隔离环境的 `./test.sh`、Linux x64 standalone 构建及全部 npm consumer 安装验证。静态检查单独执行；另一个 Bun 包管理器安装未运行，未跳过全量测试。
- 全量测试包括 Coding Agent 360 个文件、3259 项通过（1 项跳过），AI 1283 项通过（5 项跳过），Web 452 项、Web Runtime 372 项、Web Protocol 42 项、Env 41 项通过（1 项按环境跳过）；其余工作区和 TUI 测试均通过。
- `bash scripts/test-install-sh.sh` 通过。Node 安装包与 Bun standalone 从 `/tmp` 启动，版本、帮助、离线模型列表、默认模型真实非交互请求均通过，返回 `ok`。
- 独立 tmux socket 中，Node 和 Bun TUI 均收到默认模型真实回复 `ok`；Bun TUI 在 80×24、80×8、120×36 下完成设置页、resize 和退出检查，tmux 服务随退出结束。
- 本机既有模型筛选和重复 MCP 扩展配置产生警告；不影响请求和退出，未修改用户配置。Bun 构建出现 directory mismatch 提示，但返回成功，归档启动与真实请求已通过。
- 完整发行日志：`/tmp/lystar-1.1.0-release-final.log`；PTY 回复：`/tmp/lystar-110-node-pty.log`、`/tmp/lystar-110-bun-pty.log`。此前失败日志保留为 `/tmp/pi-bash-fbddaaa76bd5afd9.log`。
- 本机证据限于 Linux x64；其他四平台原生构建、候选资产校验和正式发布由 Release workflow 完成，尚未执行的跨平台实机行为不写成已验证。

## 1.1.0-lystar.1 发布后验证（2026-10-08）

- 正式 Tag `v1.1.0-lystar.1` 指向 `40394592109d3679fb0d0604f30876338f52574e`；Release workflow `37738441280` 的五平台原生构建、候选校验和发布共 7 个 job 全部成功。Release 于 `2026-10-08T06:44:35Z` 公开发布，不是 draft/prerelease。
- 已下载 10 个公开资产到 `/tmp/lystar-110-official-release`；五个平台归档 SHA-256 全部通过。按 `.gitattributes` 的规范行尾取得安装器源码后，`generate-release-metadata.mjs --verify` 确认版本、Pi 版本、仓库、五平台文件名、大小、SHA 和三个安装器一致。初次校验差异仅为本机 `install.cmd` 的 LF 与规范 CRLF。
- 使用临时 GitHub CLI 验证 Linux x64 归档的 attestation，签名来源为本仓库 `release.yml`、正式 Tag 和上述提交；结果保存在 `/tmp/lystar-110-attestation.json`，未替换本机 CLI。
- 正式 Linux x64 归档解压后，版本、帮助、离线模型列表和默认模型真实请求通过，回复 `ok`。
- 在隔离的 `/tmp/lystar-110-upgrade-home` 中，从正式 `1.0.4-lystar.1` 执行 `lc update` 升级成功；`current` 指向 `versions/1.1.0-lystar.1`，`previous` 保留 `versions/1.0.4-lystar.1`。再次更新显示已是最新版本。未更新用户默认安装或重启既有 Web 服务。
- macOS、Linux ARM64 和 Windows 的证据为对应原生 runner 的构建及归档检查；未在本机验证这些平台的完整交互或安装行为。

## 1.0.4-lystar.1 发行前验证（2026-10-06）

- `npm run check`、`npm run build:offline`、严格模型目录生成、`bash scripts/test-install-sh.sh` 通过。保留 LYStar 的 shrinkwrap、中文 TUI、Web 工作台、角色协作、上下文 Provider、读文件来源详情和安装更新入口。
- Coding Agent 定向测试 16 个文件、364 项：363 项通过；唯一失败是 `test/tools.test.ts` 仍断言 `read.details` 为空。合并前的 `5ed1f12ba` 已返回 `details.source`，原断言也已存在；本轮保留来源详情，未改写该测试。
- Web Runtime 定向测试 5 个文件、69 项，Web 对话/Transcript 定向测试 5 个文件、76 项，TUI 重绘/图片测试 145 项全部通过。Web Runtime 测试使用隔离的 `PI_CODING_AGENT_DIR`，避免本机 `lystar.json` 会话命名模型设置影响 faux Provider。
- `npm run release:local -- --out /tmp/lystar-1.0.4-local-release --skip-check --skip-bun-install` 成功；独立 npm 安装的 SDK/CLI consumer smoke 通过。跳过的静态检查已单独执行，另一个 Bun 包管理器安装未运行。
- Linux x64 standalone 归档 SHA-256 校验通过；从 `/tmp` 启动 Node 安装包和 Bun standalone，两者的版本、帮助、离线模型列表以及默认模型真实非交互请求均通过，回复 `ok`。
- 独立 tmux socket 中，Node 和 Bun TUI 均收到默认模型的真实回复 `ok`；Bun TUI 在 80×24、80×8 和 120×36 下完成启动、设置页、resize 与退出检查。
- 本机验证限于 Linux x64；其他四平台的构建、候选检查和正式资产发布由本版 Release workflow 完成，本机记录不替代跨平台实机验证。

## 0.87.1-lystar.2 发行前验证（2026-09-27）

- `npm run check`、`npm run build:offline`、`bash scripts/test-install-sh.sh` 通过。SessionManager、Web Runtime、Gateway 定向测试分别通过 38、42、6 项。
- Linux x64：使用 Bun 1.4.2 构建 `lystar-agent-v0.87.1-lystar.2-linux-x64.tar.gz`，`sha256sum -c SHA256SUMS`、发行包 `lc --version`、`--help`、离线模型列表通过。
- 从 `/tmp` 启动发行包：`lc --no-session --print 'Say exactly: ok'` 返回 `ok`；独立 tmux PTY 中同一请求收到模型回复“Yean，ok”。
- 开发 Web 服务使用 `lcd web service restart` 完成真实连接、四个大文件并发会话检查、历史分页及超大会话树响应验证；默认环境的服务未重启。
- 其他四个平台的构建与安装由 GitHub Release workflow 验证，本机记录不能替代对应平台结果。

## LYStar / Codex 架构整理定向验证（2026-09-05）

本轮验证 Skill 引用加载、系统提示、Skill 资源、SDK Skill、Subagent 失败状态，以及工具启动器和 Shell 退出码：

```bash
cd packages/coding-agent
npx vitest --run \
  test/skill-reference.test.ts test/system-prompt.test.ts \
  test/skills.test.ts test/resource-loader.test.ts test/sdk-skills.test.ts \
  test/subagent-extension.test.ts test/subagent-run.test.ts test/subagent-session-view.test.ts
npx tsgo -p tsconfig.build.json --noEmit --pretty false
npx biome check \
  src/core/system-prompt.ts src/extensions/skill-reference/index.ts \
  test/skill-reference.test.ts src/extensions/subagent/index.ts \
  test/subagent-extension.test.ts
```

结果：8 个测试文件、112 项通过；Coding Agent 定向 TypeScript 检查和 5 个改动文件的 Biome 检查通过。新增 faux RPC 回归确认并行任务失败时 ToolResult 返回 `isError: true`。使用临时运行时桩确认 `dbx`、`sshx` 会调用对应 Skill 的 `lystar-skill-update auto <skill> --quiet`；更新器成功或失败都不阻断目标脚本，`pipefail` 下失败管道退出码保持为 `1`。

本节未验证真实模型派发、真实企业微信通知、真实数据库/SSH 操作、网络更新、发布、部署、PTY 或跨平台运行。

## 本轮发版前定向验证（2026-09-01）

本轮修复工作区的类型、格式、Agent Tool 冲突、Web companion、全屏工作台、Markdown 和鼠标 Overlay 相关回归，实际运行：

```bash
npx tsgo --noEmit --pretty false
npx biome check --error-on-warnings --files-ignore-unknown=true .
npm run test:scripts
npm --workspace @earendil-works/pi-agent-core exec vitest -- --run test/agent-loop.test.ts test/harness/tools.test.ts --maxWorkers=2 --pool=forks
npm --workspace @earendil-works/pi-coding-agent exec vitest -- --run test/web-companion.test.ts test/interactive-web-companion.test.ts test/apply-patch-extension.test.ts test/assistant-message.test.ts test/edit-tool-no-full-redraw.test.ts test/file-mutation-queue.test.ts test/interactive-tui.test.ts test/lystar-tui.test.ts test/lystar-workspace.test.ts test/subagent-session-view.test.ts test/system-prompt.test.ts test/task-workbench-components.test.ts test/tool-execution-component.test.ts test/tool-recovery.test.ts test/tool-system-prompt-contributions.test.ts --maxWorkers=2 --pool=forks
npm --workspace @earendil-works/pi-coding-agent run build:unbundled
npm --workspace @earendil-works/pi-coding-agent test -- --maxWorkers=2 --reporter=json --outputFile=/tmp/coding-local.json
cd packages/tui && node --test test/markdown.test.ts test/tui-alt-screen.test.ts
node scripts/lcd.mjs --version
```

结果：TypeScript 检查、Biome 检查、脚本测试（33 项）、Agent 定向测试（2 个文件、71 项）、Coding Agent 定向测试（15 个文件、234 项）、Coding Agent unbundled build、Coding Agent 完整测试（263 个文件、2323 项，其中 2322 项通过、1 项按平台跳过）、TUI 定向测试（138 项）和源码快捷入口版本检查均通过，返回 `0.84.4-lystar.1`。本节未替代完整 CI、离线构建、PTY、多平台实机和发行包安装验证。

## Pi v0.84.4 合并验证（2026-08-31）

本轮在当前工作区完成：

```bash
npm ci --ignore-scripts
npm run check
npm run build:offline
npm exec -- vitest --run --maxWorkers=1 \
  packages/agent/test/harness/nodejs-env.test.ts \
  packages/coding-agent/test/config.test.ts \
  packages/coding-agent/test/model-resolver.test.ts \
  packages/coding-agent/test/suite/agent-session-model-extension.test.ts \
  packages/coding-agent/test/interactive-tui.test.ts \
  packages/coding-agent/test/session-id-readonly.test.ts \
  packages/ai/test/model-catalog-types.test.ts \
  packages/ai/test/xai-responses.test.ts \
  packages/ai/test/zai-coding-plan-models.test.ts
cd packages/tui && node --test test/tui-render.test.ts
```

结果：静态检查、离线构建、定向 Vitest（9 个文件、149 项）和 TUI 渲染测试（29 项）通过。未在本轮验证真实 Provider、PTY、多平台实机、Tauri 和发行包安装运行。


## Tool Recovery 验证

当前恢复经验链路包含 candidate 自动验证、显式 active 批准、Session ledger 重放、账本游标幂等、history checkpoint 归档，以及代码侧注册的 `safe_refresh` handler。当前实际运行的定向验证为：

```bash
cd packages/coding-agent
npx vitest --run test/tool-recovery.test.ts test/lessons-store.test.ts \
  test/file-mutation-queue.test.ts test/apply-patch-extension.test.ts \
  --maxWorkers=2 --pool=forks
# 4 个测试文件，78 项通过

cd ../agent
npx vitest --run test/agent-loop.test.ts --maxWorkers=2 --pool=forks
# 1 个测试文件，41 项通过
```

本轮只增加三个有明确契约价值的运行链路 E2E：`custom safe_refresh` handler、真实 `apply_patch` 重建，以及由独立 Node 进程执行两次的 Session ledger reconcile 幂等。它们分别覆盖自定义 handler 的 active 门槛、补丁失败到重建成功的关联、以及进程重启后的补偿重放；未扩展为全 Tool、全 Provider 或全 Session 的 E2E 矩阵。

已通过 `npx tsgo -p packages/coding-agent/tsconfig.build.json --pretty false`、根目录 `tsgo --noEmit`、`npm run check --silent` 和 `git diff --check --no-ext-diff`。跨进程真实进程重启、真实 Provider、Windows、macOS、Tauri 和发行包实机运行仍未在本轮验证。

## 验证入口

依赖安装：

```bash
npm ci --ignore-scripts
```

局部测试：

```bash
npm --workspace @lystar/code-web-protocol test
npm --workspace @lystar/code-web-runtime run test:required
npm --workspace @lystar/code-web-runtime test
npm --workspace @earendil-works/pi-coding-agent test -- test/doctor-command.test.ts
```

静态检查与构建：

```bash
npm run check:schema
npm run check
npm run build:offline
npm run test:scripts
```

发行链路：

```bash
bash scripts/test-install-sh.sh
bash scripts/build-binaries.sh --skip-install --skip-build --offline-model-data
```

## Web/Gateway 首轮垂直闭环验证（2026-09-03）

本轮新增本地 fake OpenAI Responses SSE 集成测试，并修正 WebSocket `operation_updated` 投影按 Session ID 查找的问题。实际运行：

```bash
npm run build --workspace=@lystar/code-web-runtime
npm run build --workspace=@lystar/code-web
npm run build --workspace=@lystar/code-web-gateway
./node_modules/.bin/tsgo --ignoreConfig --noEmit --pretty false \
  --noErrorTruncation --target ES2022 --module Node16 \
  --moduleResolution Node16 --strict --skipLibCheck \
  --allowImportingTsExtensions --types node \
  packages/web-gateway/test/vertical-loop.test.ts
node --import tsx --test --test-reporter=spec \
  --test-name-pattern='Web Gateway fake Provider' \
  packages/web-gateway/test/vertical-loop.test.ts
```

结果：Host、Web 和 Gateway 构建通过；集成测试 1 项通过。测试使用临时 Agent 目录和本地 fake Provider，实际覆盖项目添加、Session 创建、`select` 类型 Project Trust 响应、Prompt `202 Accepted`、Provider Responses SSE、WebSocket `session_progress`、`transcript_committed`、带 Session ID 的 `operation_updated`、Transcript API 和 Session JSONL 持久化；公开响应未包含 Session 路径、CWD、Operation 路径或客户端内部字段。

浏览器验收继续使用 `http://127.0.0.1:14320/`：Token 登录、项目目录选择、Session 创建、Project Trust、文件查看、Settings、移动端项目抽屉均已通过；axe 结果为 `passes: 27`、`violations: 0`、`incomplete: 0`。真实 Provider 仍返回 `403 unsupported_country_region_territory`，因此真实模型回复、Tool 执行和认证流程未验证。根目录完整 check/build、多浏览器 Lease 冲突、Gateway/Host 重启恢复、跨平台和反向代理仍未验证。

## Web Gateway 稳定性与减载优化验证（2026-09-05）

本轮完成 Gateway、Web Runtime 和 Web 工作台的本地优化闭环：保留单一 Host RuntimeSession，通过租约共享读写；会话发现改为 metadata-only 并做并发去重；Host/Gateway 写入、重连、心跳、租约恢复和上下文清理均有边界；Bootstrap、项目会话列表和前端初始化请求做缓存或 in-flight 去重；进度事件按 50 ms 合并并限制队列；Web Transcript 对外移除原始 `payload`，保留 `view` 投影。

实际运行：

```bash
(cd packages/web-gateway && node --import tsx --test --test-reporter=spec --test-timeout=90000 \
  test/config.test.ts test/project-registry.test.ts test/server-resilience.test.ts \
  test/vertical-loop.test.ts test/resilience-loop.test.ts)

npm --workspace @lystar/code-web-protocol test -- --reporter=dot
(cd packages/web-runtime && ../../node_modules/.bin/vitest --run \
  test/ipc-process.test.ts test/lease-manager.test.ts test/service-observation.test.ts \
  --maxWorkers=1 --pool=forks --reporter=dot)
(cd packages/coding-agent && ../../node_modules/.bin/vitest --run \
  test/session-info-modified-timestamp.test.ts test/session-list-dedup.test.ts \
  --maxWorkers=1 --reporter=dot)
npm --workspace @lystar/code-web-protocol run build
npm --workspace @lystar/code-web-runtime run build
npm --workspace @lystar/code-web-gateway run build
(cd packages/web && npm run check -- --pretty false)
git diff --check
```

结果：Web Gateway 全套 9 项通过；Web Runtime Protocol 26 项通过；Web Runtime IPC/租约/观察定向测试 3 个文件、6 项通过；Session 去重定向测试 4 项通过；Runtime、Gateway 和 Web 构建及 Web TypeScript 检查通过。新增可信 Runtime IPC 解码回归，确认默认 ServerMessageDecoder 仍做完整校验，可信解码器只做 envelope 校验；可信 transcript 请求只校验 generation/revision 元数据，不再对整页执行 TypeBox 深校验。公开 Session 列表的 `firstMessage` 限制为 512 个字符，保留标题用途并降低 Bootstrap/项目列表传输和前端渲染量。Resilience loop 覆盖两个 Web Client 同时观察同一 RuntimeSession、租约串行写入、实时进度与 Transcript 共享，以及 `manageRuntime=1` 时 Runtime 断开后的自动重启、重连和 Bootstrap 恢复。服务端回归覆盖进度增量合并、非进度事件顺序、无浏览器连接时丢弃高频事件、WebSocket 心跳终止和公开 Transcript 不含 `payload`。

本轮重建并重启了共享 Web Runtime（PID `2020855`）和 Web Gateway（PID `2023143`），健康检查 `1420`、`1422` 均返回 `{"ok":true,"gateway":"ok","host":"connected"}`。Gateway Node inspector 采样 10 秒、并发读取 Transcript 期间得到 8924 个样本，其中 8738 个为空闲，TypeBox 检查仅出现少量调用，先前占主导的完整 `parseServerMessage` 校验路径不再出现。通过 `http://127.0.0.1:1420/` 完成真实浏览器 Prompt smoke：Session 控制返回 `200`，Prompt 返回 `202`，页面收到 `WEB_GATEWAY_SMOKE_20260905` 的流式回复并继续可交互；重新打开页面后未产生新的模块加载错误。最新 Bootstrap 为 264203 字节，330 个会话的公开 `firstMessage` 最大长度为 512。

当前工作区完整 `npm run check` 仍会被其他 Web UI 文件已有改动触发的 Biome 格式/导入检查阻断；本轮涉及的 Gateway、Runtime、Session 和 Web 工作台文件已单独通过定向检查。Web Runtime 完整 `test:required` 的 112 项中有 111 项通过，唯一失败是现有 Skill 引用 RPC/Runtime 隔离契约不一致，不属于本轮 Gateway 回归。没有清理、回退或提交其他工作区改动。

本节没有替代真实 Provider、真实用户 Web/TUI 同时输入、PTY、多平台实机、反向代理和 `PI_WEB_MANAGE_RUNTIME=0` 下的自动 Runtime 重启验证；真实机器链路由用户执行。

## 会话冷读、异步接管与加载解耦补充（2026-09-05）

在上一节网关减载基础上，本轮继续修复了会话读取链路中剩余的两个真实阻塞点：冷读时对完整 JSONL 做内容哈希，以及 Host 在取得会话控制权时同步加载整个历史文件。

实现内容：

- `packages/web-runtime/src/transcript-reader.ts` 将游标版本提升为 `3`，把 generation 指纹改为文件头部与尾部各最多 64 KiB 的有界指纹；追加内容只校验旧尾部，游标不再为了确认旧文件而扫描数百 MB。对“只追加未完成 JSONL 尾巴”的情况保留 generation 和游标有效性。
- Web Runtime Protocol 的 `list_sessions` 增加可选 `metadataOnly`；Web Gateway 的 Bootstrap 和项目会话列表明确走 metadata-only，Host/TUI 默认行为保持兼容。新增 Host 回归确认 metadata-only 不返回完整消息文本。
- `SessionManager.openAsync()` 改为取得写锁后使用异步分块加载，避免 Host 事件循环被大文件同步解析长时间卡住；`CodingAgentRuntimeAdapter.openSession()` 使用该异步入口。同步 `SessionManager.open()` 和正常 Session 写入语义未改。
- Web 工作台选择会话时先启动 Transcript 请求，再等待控制权；即使摘要标记为 `controlled_elsewhere`/`locked_externally`，也会先请求 control，让 Host 尝试已有 Runtime 或 WebCompanion，只有控制失败时才回退只读；会话选择尚未完成时抑制重复 Transcript 刷新。

定向验证：

```bash
npx biome format packages/web-runtime/src/transcript-reader.ts
npx biome format packages/coding-agent/src/core/session-manager.ts
npm --workspace @earendil-works/pi-coding-agent exec vitest -- run test/session-manager/file-operations.test.ts --maxWorkers=1 --reporter=verbose --no-file-parallelism
npm --workspace @lystar/code-web-runtime exec vitest -- run test/service-observation.test.ts --maxWorkers=1 --reporter=dot --no-file-parallelism
npm --workspace @earendil-works/pi-coding-agent run build
npm --workspace @lystar/code-web-runtime run build
npm --workspace @lystar/code-web run build
cd packages/web && npm run check -- --pretty false
```

结果：Session 文件操作测试 30 项通过，Host 观察/metadata-only 测试 3 项通过；Coding Agent、Web Runtime 和 Web 构建通过，Web TypeScript 检查通过。`runtime-adapter.ts` 的 Biome 全文件检查仍会显示本轮之前已存在的 import/格式差异；本轮改动的调用点已通过构建，未顺手改动无关格式。

实时证据：

- 有界 `TranscriptReader` 冷读：981 MB 文件约 20 ms，294 MB 文件约 14 ms；同一 Reader 二次读取约 4–8 ms。这里的计时只覆盖历史首屏读取，不代表完整 Runtime 初始化时间。
- 重建并重启共享 Host/Gateway 后，`1420`、`1422` 健康检查均返回 `{"ok":true,"gateway":"ok","host":"connected"}`；当前进程为 Web Runtime PID `2777461`、Web Gateway PID `2778359`。
- 最新 Bootstrap 约 0.569 s、263373 bytes；项目会话列表约 0.007 s、232944 bytes。
- 对 294 MB 会话发起控制权接管时，控制请求约 9.791 s；同时发起的 Transcript 请求约 0.101 s、238949 bytes，证明大文件 Runtime 初始化不再阻塞只读历史响应。控制请求成功后已释放租约。
- Host Node Inspector 10 秒采样得到 8977 个样本，其中 8377 个为空闲；未出现旧的整文件同步解析热点，残余非空闲样本主要是正常租约/文件状态检查。热身后现场进程观测约为 Host 16%、Gateway 2%，仍受当前活动会话影响。
- 真实浏览器重新打开 `http://127.0.0.1:1420/` 后无新的页面错误；选中已知外部控制会话时可以读取 Transcript，输入框保持只读，未再为该选择发起控制 POST。

本节仍未替代真实用户同时在 TUI/Web 输入、网络中断恢复、PTY、反向代理、跨平台和真实 Provider 验证；`PI_WEB_MANAGE_RUNTIME=0` 下的自动 Runtime 重启也只保留已有的自动化 `manageRuntime=1` 证据。

## Web 会话共享控制权修复补充（2026-09-05）

本轮确认输入框显示“当前会话不可写”的直接原因：Web 工作台把 Session 摘要中的 `locked_externally` 和 `controlled_elsewhere` 提前当成永久只读，因此没有调用 `/control`。对于由 TUI 持有 JSONL 锁的会话，Host 的 `CodingAgentRuntimeAdapter.openSession()` 会继续尝试 `WebCompanionRuntime`；该共享路径可在不创建第二个独立 Runtime Writer 的前提下返回 Web lease。

修复内容：

- `packages/web/src/state/use-workbench.ts` 删除外部锁/其他客户端状态的前端短路，所有会话统一先尝试控制权；Host 无法接管时仍通过 `webApi.session()` 展示只读快照。
- 控制响应返回前增加会话选择代次检查，避免旧会话的异步 control 响应覆盖当前会话状态。
- 保留单一 Host Runtime、TUI/Web 共享和租约串行写入语义。

实时验证：

- 对当前 TUI 持锁会话直接请求 `/api/sessions/<id>/control` 返回 HTTP `200`，结果为 `owned: true`、快照 `writeAccess: "owned"`。
- 重建并重启 Vite 后，真实浏览器重新加载同一外部锁会话，网络记录出现一次 `POST /api/sessions/<id>/control`，返回 `200`；输入框从 `当前会话不可写` 恢复为 `描述你想完成的工作…`，`disabled` 为 `false`。
- 对另一个已有客户端控制的同一会话再次请求 control 也返回 HTTP `200`，确认 `controlled_elsewhere` 不代表 Web 必须只读。
- `npm --workspace @lystar/code-web run check` 通过；Web 构建通过；`git diff --check` 通过。
- 本地 `1420`/`1422` 健康检查均返回 `{"ok":true,"gateway":"ok","host":"connected"}`。

真正没有可用 TUI/WebCompanion、Host 运行时无法接管或控制请求失败的会话仍会显示只读，这是预期降级，不再把摘要状态本身当作最终结论。

## TUI/Web 共享会话模型与思考强度切换补充（2026-09-05）

本轮补齐了 TUI Companion 到 Host Runtime 的模型与思考强度控制链，不再把“请在 TUI 中切换”作为共享会话的固定限制。新增 `set_model`、`set_thinking_level`、`cycle_model` 和 `cycle_thinking_level` Companion 请求；TUI 侧实际调用当前 `AgentSession` 的模型/思考强度方法，Host 侧继续复用同一个 TUI Runtime，不创建第二个 JSONL Writer。

同时，Web 工作台的模型和思考强度操作改为控制权优先：即使 Session 摘要显示 `controlled_elsewhere` 或 `locked_externally`，也先尝试 `/control`，成功后再执行修改；控制或修改失败时捕获错误并显示提示，不产生未处理 Promise。TUI Companion 完成远程修改后会请求 TUI 重绘，Host 会用返回快照同步 Web 状态。

本轮验证：

- `npx vitest --run test/web-companion.test.ts --passWithNoTests`：3 个测试通过。
- `cd packages/web-runtime && npx vitest --run test/runtime-adapter.test.ts test/service-observation.test.ts`：21 个测试通过。
- 临时隔离 TUI + 新构建 Host Runtime 线协议探针通过：模型直接切换、思考强度直接切换、模型循环切换、思考强度循环切换均成功；临时 JSONL 生成并观察到对应配置变更记录，验证后已清理。
- Coding Agent 与 Web Runtime 构建通过；Host 重启后 `1420`/`1422` 健康检查均返回 `{"ok":true,"gateway":"ok","host":"connected"}`。
- 浏览器工作台重新加载后仍保持已连接，未发现新的页面错误；本轮未通过长期运行的旧 TUI 进程验证模型操作，因为未为加载新 Companion 协议而中断用户会话。

当前 Web 生产构建仍受工作区内无关的 `packages/web/src/components/ai-elements/tool-batch.tsx` 语法错误阻塞；这不是本轮模型/思考强度改动引入的问题。


可见 TypeScript TUI 修改需要使用独立 tmux socket 覆盖至少以下尺寸：

- `80x24`
- 极小高度，例如 `80x8`
- `120x36`
- 流式回复、完成后状态、`/settings`、overlay、Tool/Diff 展开、resize 和退出恢复

验证结束后只关闭本轮创建的 tmux session，并检查 `git diff --check`。没有真实 Provider、Windows、macOS、Tauri 或远端 Host 实机证据时，不把本地构建结果写成跨平台运行通过。

## 会话标题发现与侧栏/详情同步补充（2026-09-05）

本轮修复会话列表只读 metadata 扫描无法发现首轮 64 KiB 之后 `session_info` 的问题，并统一侧栏与详情头部的标题来源：

- `packages/coding-agent/src/core/session-manager.ts` 在不解析完整历史的前提下，有界扫描首轮，最多读取 16 MiB；同一首轮存在多个 `session_info` 时取最后一个。
- metadata-only 缓存记录 `metadataNameResolved`；已解析的空标题以空字符串保留，避免项目会话列表刷新时把“明确清空标题”误当成“尚未发现标题”。
- `packages/web/src/components/workbench.tsx` 的 `SessionButton` 始终使用 `sessionTitle(summary)`，不再给当前活动会话单独覆盖标题。
- `packages/web/src/state/use-workbench.ts` 将 Bootstrap、control、snapshot、rename 及非当前会话的 `session_snapshot` 标题回写到对应侧栏摘要；明确清空标题时删除旧摘要名称，回退到稳定的 `firstMessage`/“未命名会话”。

定向验证：

```bash
cd packages/coding-agent
npx vitest --run test/session-info-modified-timestamp.test.ts --reporter=verbose --retry=0
npx biome check --no-errors-on-unmatched \
  src/core/session-manager.ts test/session-info-modified-timestamp.test.ts \
  --diagnostic-level=error
npx tsgo -p tsconfig.build.json --noEmit --pretty false

cd ../..
npm --prefix packages/coding-agent run build
npm --prefix packages/web-runtime run build
npm --prefix packages/web-gateway run build
npm --workspace @lystar/code-web run build
npx tsgo -p packages/web/tsconfig.json --noEmit --pretty false --incremental false
git diff --check
```

结果：SessionInfo 测试 6 项通过；Coding Agent/Web Runtime/Web Gateway/Web 构建通过；Web TypeScript 检查通过；标题扫描与空标题回归的 Biome 检查通过。重建后仅重启本轮允许重启的 Web Runtime 与 Web Gateway，未中断既有 TUI；健康检查 `127.0.0.1:1421/healthz` 与 `127.0.0.1:14320/healthz` 均返回 `{"ok":true,"gateway":"ok","host":"connected"}`。Gateway Bootstrap 实测返回 331 个会话，其中 9 个带已发现标题。

浏览器实测使用 `http://127.0.0.1:1421/`：初始活动会话的详情头部与侧栏同名；切换到“LYStar Code Web版模型供应商配置方案制定”后，详情头部与侧栏同名；切回“LYStar Code Web Prompts命令支持开发”后，原会话标题仍保持，三次状态均无页面告警。未通过真实重命名操作验证清空路径，以避免改写用户现有会话；该路径由 metadata-only 空标题单测和 snapshot/rename 状态代码覆盖。

当前完整根目录 `npm run check` 仍受其他 Web UI 文件已有 Biome 问题阻断；Web 工作台文件的整体格式检查还会报告既有 import、可访问性和格式差异，本节只把 Web TypeScript/build 与标题相关行为作为本轮证据。真实 Provider、跨平台、反向代理、同时 Web/TUI 输入及 `PI_WEB_MANAGE_RUNTIME=0` 下自动 Runtime 重启仍未验证。


## Web/Gateway 固定端口与单实例补充（2026-09-05）

本轮将本地 Web 开发入口和 Gateway 默认端口重新固定，避免因手工启动参数或旧进程残留造成端口漂移：

- Web Vite 开发服务器固定监听 `0.0.0.0:1420`，`packages/web` 增加 `npm run dev` 入口，并保持 `strictPort`；
- Web Gateway 默认固定监听 `0.0.0.0:1422`，Web Vite 的 `/api`、`/healthz` 和 `/ws` 代理统一指向 `http://127.0.0.1:1422`；
- Gateway 在 `${PI_CODING_AGENT_DIR}/web/gateway.lock` 使用原子创建的 PID 锁。同一 Agent 目录已有 Gateway 时直接拒绝重复启动，即使第二次启动显式传入另一端口，也不会创建第二个 Gateway；已退出进程留下的锁可按 PID/进程启动标识清理；
- `PI_WEB_PORT` 和 `PI_WEB_GATEWAY_URL` 仍保留作为明确的测试/特殊部署覆盖，不属于默认启动路径。

实际验证：

```bash
cd packages/web-gateway
node --import tsx --test test/config.test.ts test/instance-lock.test.ts
npm run build
cd ../web
npm run check
```

结果：Gateway 配置与单实例锁测试 3 项通过，Gateway 构建和 Web TypeScript 检查通过。重建后仅重启本轮允许重启的 Gateway 与 Web Vite，未中断 Web Runtime 或既有 TUI；当前监听为一个 Gateway `0.0.0.0:1422` 和一个 Web Vite `0.0.0.0:1420`，本机与 `192.168.2.35:1420` 的 Web 根页面均返回 HTTP `200`，两个 `/healthz` 均返回 `{"ok":true,"gateway":"ok","host":"connected"}`。使用另一端口再次启动 Gateway 被锁拒绝，当前 Gateway 进程数保持为 1。远程浏览器应访问 `http://<本机IP>:1420/`；`1422` 是 Gateway 后端端口，通常不需要直接打开。

## 远程 Web 页面离线与 WebSocket 来源校验补充（2026-09-05）

远程访问 `0.0.0.0:1420` 时，页面实际通过 Vite 代理连接本机 Gateway。浏览器发送的 `Origin` 是远程访问地址，例如 `http://10.218.2.35:1420`；旧代理没有改写该来源，Gateway 的 Host 白名单只允许本机回环来源，因此：

- `/control` 返回 `403 origin_not_allowed`，工作台将当前会话降级为“当前会话不可写”；
- `/ws` 握手被 Gateway 直接关闭，Vite 记录 `ws proxy error: socket hang up`，前端随后显示离线并反复重连。

修复内容：

- `packages/web/vite.config.ts` 为 `/api`、`/healthz` 和 `/ws` 使用统一的本地 Gateway 代理配置；
- 代理启用 `changeOrigin`，并将转发给本机 Gateway 的 `Origin` 统一改为 Gateway 本身的地址；
- 远程浏览器仍然只访问 `http://<本机IP>:1420/`，不需要直接访问 `1422`；
- Gateway 的 Token 鉴权和本地 Host 边界仍保留，未通过放宽 Gateway 为任意远程 Origin 来掩盖问题。

实际验证：

- 使用远程来源 `http://10.218.2.35:1420` 通过 Vite 代理建立 WebSocket，握手成功并正常关闭；
- 浏览器重新打开 `http://192.168.2.35:1420/` 后，`POST /api/sessions/<id>/control` 返回 `200`；
- 输入框恢复为“描述你想完成的工作…”，不再显示“当前会话不可写”；
- 浏览器无新错误，Vite 重启后的日志不再产生新的 WebSocket 代理错误；
- Web 构建、Gateway 构建、Web Gateway 配置/锁/稳定性测试共 6 项通过，Web TypeScript 检查通过。

## 远程 Web 页面离线根因与 WebSocket 代理修复补充（2026-09-05）

本轮复现了远程页面进入后立即离线的问题。浏览器实际连接的是：

```text
ws://10.218.2.35:1420/ws?token=...&clientId=...
```

根因不是 Session 被其他客户端占用，而是远程浏览器的 `Origin` 为 `http://10.218.2.35:1420`。Vite 将请求代理到本机 Gateway 后，Gateway 的来源白名单只允许回环地址，导致：

- `/control` 返回 `403 origin_not_allowed`，前端把会话显示为不可写；
- `/ws` 握手被 Gateway 关闭，Vite 报 `ws proxy error: socket hang up`；
- 前端 WebSocket 反复重连，页面最终显示离线。

修复内容：

- `packages/web/vite.config.ts` 将 `/api`、`/healthz`、`/ws` 统一配置为本机 Gateway 代理；
- 代理启用 `changeOrigin`，并把转发给本机 Gateway 的 `Origin` 改为 Gateway 地址；
- 远程浏览器仍然只访问 `http://<本机IP>:1420/`，不需要直接访问 `1422`；
- Gateway 仍保留 Token 鉴权和自身 Host 白名单，没有通过放宽 Gateway 为任意远程 Origin 来掩盖问题。

实际验证：

- 使用 `Origin: http://10.218.2.35:1420` 通过 Vite 代理建立 WebSocket，握手成功并以关闭码 `1000` 正常结束；
- 浏览器重新打开 Web 工作台后，`POST /api/sessions/<id>/control` 返回 `200`；
- 输入框恢复为“描述你想完成的工作…”，不再显示“当前会话不可写”；
- 浏览器无新错误，Vite 重启后的日志不再出现新的代理错误；
- Gateway 配置/锁/稳定性测试共 6 项通过，Web 和 Gateway 构建、TypeScript 检查通过。

## Web Runtime 验证

- 浏览器 smoke、Transcript 首屏和分页搜索。
- Session 创建、切换、释放、恢复、abort 和断线重连。
- operation journal 的重复请求、响应丢失和 payload 冲突。
- 标准 Extension `ui_request`/`ui_response`。
- Web Runtime 进程退出后的 Gateway 恢复和会话状态恢复。

## Bundled `lc web` 验证（2026-09-09）

本轮完成 bundled Web 发行链路和本机安装目录同步，实际验证：

```bash
npm run build:offline
cd packages/web-gateway
node --import tsx --test --test-reporter=spec test/*.test.ts
cd ../..
npx biome check --error-on-warnings \
  scripts/local-release.mjs .github/workflows/release.yml \
  packages/web-gateway/src packages/web-runtime/src/cli-runner.ts \
  packages/web-runtime/src/cli.ts packages/web-runtime/src/index.ts \
  packages/coding-agent/src/cli.ts packages/coding-agent/src/cli/args.ts \
  packages/coding-agent/src/cli/web-command.ts \
  packages/web/src/components/workbench/settings/security.tsx \
  packages/web/src/components/workbench/token-gate.tsx packages/web/vite.config.ts \
  scripts/lystar-bun-cli.mjs scripts/write-web-version.mjs \
  packages/web-gateway/test/*.test.ts
bash scripts/build-binaries.sh --skip-install --skip-build --skip-deps \
  --offline-model-data --out /home/yean/lc-release-output
cd /home/yean/lc-release-output
sha256sum -c SHA256SUMS
cd -
bash scripts/test-install-sh.sh
git diff --check --no-ext-diff
```

结果：Web Gateway 全量 28 项通过；Web Runtime、Web Protocol、Web 构建、TypeScript 检查和发行资源检查通过；`scripts/build-binaries.sh` 生成的 Linux x64 压缩包通过 SHA-256 校验；真实发行包运行 `install.sh` 后同时包含 `lc` 和 `web/`；`scripts/test-install-sh.sh` 的安装、PATH、校验、回退、卸载和物化检查通过；`packages/web/dist/version.json` 的 `productVersion` 为 `0.84.4-lystar.1`，生产资源未生成 sourcemap。

使用 Bun 1.3.9 在用户目录生成 Linux x64 发行二进制，并与同目录 `package.json`、`web/` 资源组成临时发行目录。实际通过：

- `lc --version` 返回 `0.84.4-lystar.1`；
- `lc web --help`、静态 `index.html`、`web-config.json`、认证安全设置 API 和 `/healthz` 通过；
- `lc web` 创建 Runtime Socket 和 PID 文件；
- POST 安全设置后 Gateway 切换端口，Runtime PID 保持不变；
- 本机 `~/.local/share/lystar-agent/current` 已原子切换到带 `web/` 的本地目录，旧目录保留为 `previous`；
- 本轮未停止或重启已有 Gateway/Runtime 进程。

`/tmp` 不作为 Bun 编译输出目录；该路径在当前环境生成了不可执行文件，改用用户目录后产物为可执行 ELF 并通过运行验证。Windows、macOS 实机运行、正式 Release workflow 和 Windows 安装器实机验证未在本轮执行。完整 `npm run check` 未记录为通过：`check:schema` 检测到工作区已有的 `packages/web-protocol/generated/web-protocol.schema.json` 改动后退出。

## 结果记录规则

只记录本轮实际运行的命令、测试数量和平台。历史文档、旧 release artifact、未运行的 CI job 和其他机器结果必须明确标为未验证，不能代替当前证据。