# USTC 中国科学技术大学词元计划接入 Orca

让已经获授权的中国科大用户在 Windows 上通过词元工坊（TokenWorks）使用学校模型。可以在 **Orca 内置终端**直接聊天，也可以让新启动的 **Orca 原生 Chat** 通过 DeepSeek Harness（DSH）的 ACP 接口连接。

这是个人维护的非官方适配工具，与中国科学技术大学、网络信息中心、DeepSeek 和 Orca 均无隶属或背书关系。仓库只提供连接脚本和测试，不分发客户端、依赖、学校配置或账号权限。请遵守学校的服务和数据使用规定。

## 先确认条件

- Windows x64、Windows PowerShell 5.1 和本机 Orca。已核对 Orca 1.4.329 的原生启动逻辑，普通 Chat 仍需在本机验证。
- 使用下表中的完整校方安装包。两版均随附 Node.js 24.24.0 和 ACP SDK 1.4.0，无需另装 Node.js、全局 DSH 或 npm 依赖。
- 先在[词元工坊](https://tokenworks.ustc.edu.cn/guide/)中完成中国科大统一身份认证，等应用取得配置，确认能正常聊天。学校网关需要校园网 IP，校外请先连学校认可的 iWAN。无需填写 API Key，也不要复制登录文件。
- 只从可信来源获取本仓库并审阅脚本。仓库、词元工坊和独立数据目录均应放在可信的本地磁盘，避免其他人写入。请使用完整的官方安装目录，不要手动解包或替换厂商文件。

| 校方发行说明 | 支持的 Windows x64 构建 | 随附 DSH |
| --- | --- | --- |
| [0.3.4](https://tokenworks.ustc.edu.cn/releases/0.3.4.html) | 0.3.4.1210 | 0.3.0-rc.5 |
| [0.3.3](https://tokenworks.ustc.edu.cn/releases/0.3.3.html) | 0.3.3.1106 | 0.3.0-rc.3 |

维护时依据[校方稳定版清单](https://tokenworks.ustc.edu.cn/desktop/stable/latest-windows-amd64.json)核实对应的签名原包。启动时 [start.ps1](start.ps1) 核对中国科学技术大学和 OpenJS Foundation 的签名、版本及两个程序的 SHA-256。[runtime.mjs](runtime.mjs) 按桌面构建核对 `app.asar` 的 SHA-256 和 DSH 版本，不同归档使用各自的副本。未知构建或混装会停止。

仅在原文件缺失时检查同目录的 `app.asar.bak`，要求内容与原包完全一致。启动器不会从另行展开的 `resources/app` 加载 DSH。校方更新构建后，维护者需要重新核对签名、归档布局、依赖和协议兼容性。

校方[发布说明](https://tokenworks.ustc.edu.cn/releases/0.3.5.html)与 Windows 稳定包可能分批上线。0.3.5 尚未通过本项目兼容性验证。请按本机实际构建核对支持表，保留版本和签名检查。

## 在 Orca 终端验证和聊天

在 Orca 打开本仓库的 **PowerShell** 终端。按行执行，输入包含 `词元工坊.exe` 的文件夹，不要加引号。参数 `RemoteSigned` 只作用于该次 PowerShell 子进程。若单位策略不允许运行，请遵守本机策略。

```powershell
$tw = Read-Host '词元工坊安装目录'
$start = Join-Path $PWD 'start.ps1'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File $start -TokenWorksDir $tw -Mode Check
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File $start -TokenWorksDir $tw -Mode List
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File $start -TokenWorksDir $tw -Mode Test
```

| 模式 | 判断依据 |
| --- | --- |
| `Check` | 检查安装、版本、归档或已有副本，并运行 46 项离线测试。不会请求模型。 |
| `List` | 联网完成 ACP 握手和新建会话，打印当前账号的校方模型与默认项。此时还没有验证推理。 |
| `Test` | 显式设定本次目录的默认项，显示 ACP 确认的模型名，再发送一条只要求回复 `OK` 的消息。应看到 `模型回复 OK · end_turn`、`会话已关闭` 且命令正常退出。需要少量学校额度。 |

通过后可在同一终端启动交互式文本对话。输入模型序号或回车选默认项，逐行提问。在选模或提问时都可输入 `/exit` 退出。若标准输入在等待时结束（EOF），客户端会丢弃未提交的末行并关闭会话。

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File $start -TokenWorksDir $tw -Mode Chat
```

首次运行 `List`、`Test`、`Chat` 或 `Orca` 时，启动器会在独立数据目录创建经过校验的 DSH 本地副本，可能需要几分钟。以后每次运行启动器都会重新校验副本。不要共享、打包或提交副本。

`List`、`Test` 和 `Chat` 使用临时空工作区、临时用户目录和只读模式。子进程保留 `APPDATA`，供官方组件读取已有登录状态。这些模式不挂载 MCP，禁用工具、技能提示、工作目录提示及项目指令。正常退出会清理临时会话。

文字模式在 DSH 调用模型前再次检查消息来源和内容类型。只允许用户输入的文字和同一校方模型在本次对话中的回复。系统提示、工具声明、工具历史和附件会被拒绝。即便消息角色是用户，只要来源标为工作目录或运行环境，也会停止请求。输入的文字会原样发往校方服务，请勿包含密码、路径或敏感材料。

文字客户端按 [ACP 配置选项协议](https://agentclientprotocol.com/protocol/v1/session-config-options)核对建会、选模响应和本会话的后续配置通知。模型列表可以重新排序，但只能有一个模型选择器，所有选项都须来自 `ustc-llm`，当前值须对应所选模型且仍在列表里。若收到不符合条件的更新，客户端会阻止下一次发送。请求已发出时无法撤回，客户端会丢弃该轮答复并尝试关闭会话。

## 让 Orca 原生 Chat 使用相同的入口

[Orca 原生 Chat 文档](https://orca.dev/docs/agents/native-chat)列出了 DeepSeek Harness 使用的 `dsh --profile acp`。原生启动逻辑与终端命令设置分开。仅修改终端的 Command 可能不会影响 Chat。

如果曾单独部署同名 `dsh.cmd`，更新源码不会同步那份入口。先确认原生进程能找到包含续期前拦截、排除桌面提供方补丁的版本，再查询模型。仅禁止保存登录记录仍可能让服务端轮换凭据。Orca 可能为列模型创建临时会话。普通 Chat 会加载指令补丁，手动审批也可能带入工具定义和工作区上下文。要求纯文字隔离时，请使用上面的终端模式。

1. 保存工作，完整退出 Orca，包括托盘。用独立的 Windows PowerShell 在本仓库目录运行下方命令。启动器遇到仍在运行的 Orca 会停止，不会强制退出它。
2. 默认从当前用户的标准安装位置启动。如安装在别处，可在命令末尾追加 `-OrcaExe (Read-Host 'Orca.exe 完整路径')`，只选择可信的本机程序。
3. 在新 Orca 的终端运行 `where.exe dsh`，确认首项是本仓库的 `bin\dsh.cmd`，再运行 `orca agent models --agent dsh` 辅助核对。终端和原生 Chat 的命令发现可能不同，仍要实际发消息。
4. 在空白、可信的本地工作区新建 **DeepSeek Harness → Chat**，使用手动审批。核对模型来自 `ustc-llm` 后发送「不要使用工具，只回复 OK」。确实收到回复才算完成。若只出现其他提供方，停止发送，按下表排查。

```powershell
$tw = Read-Host '词元工坊安装目录'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\start.ps1 -TokenWorksDir $tw -Mode Orca
```

此方式只为新启动的 Orca 进程及其子进程设置命令搜索路径和独立的 `DSH_HOME`。期间该环境中的 `dsh` 仅接受版本查询及 ACP 启动参数。请在普通系统终端使用其他 DSH 命令。原生 Chat 可以运行工具并包含项目上下文，取决于 Orca 的权限与设置。只在受信工作区使用，勿加载陌生的 `--patch` 文件，它们可以执行本机代码。

## 如何解决能列模型却不能对话

1. `bin/dsh.cmd` 调用词元工坊随附的 Node，清除外部 OIDC 配置路径。[`launch.mjs`](launch.mjs) 用 [DSH 的 profile 启动接口](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.zh.md)为每次连接创建独立的 ACP 配置。它跳过 Orca 用于导入其他桌面提供方的 `desktop-providers.patch.json`，保留其余补丁的顺序和继承的只读模式。
2. 官方桌面插件在临时目录取得并验证签名部署。[`bridge.mjs`](bridge.mjs) 先用禁止写入的子进程检查官方存储能否加载，再向本次启动的官方 OIDC 组件提供只读接口。目录组件只能通过校方授权接口获取对应配置，没有登出权限。脚本不自行读取令牌值。
   - 官方组件可能提前续期，或在收到 HTTP 401 后续期。服务端可能在本地保存前就轮换登录凭据。因此桥接程序在本次独立实例发起续期之前停止，保留官方授权检查和本地写入保护。续期由词元工坊客户端完成。
3. 避免让通用提供方处理校方路由。先等校方目录就绪，核对目录与 DSH 适配器的交集并解析默认调用配置，再开放 ACP。等待条件放在 ACP 启动阶段，保留 Orca 对会话的权限依赖。默认优先选目录中的 DeepSeek Flash，其次为其他 DeepSeek，最后为交集中的首项。不会回退到个人提供方。
4. 可选模型随账号、授权和学校部署变化，详见[校方教程第 11 节](https://tokenworks.ustc.edu.cn/guide/)。以本次会话的实际目录为准。学校平台的健康状态有采样延迟，也可能包含当前账号无权调用的模型。目录可见和状态正常都不能代替一次真实回复。

**验证范围**　已在 0.3.4.1210 上保留续期保护，使用随附 ACP SDK 经本仓库的 `dsh.cmd --profile acp` 和附加启动补丁完成真实对话。隔离测试覆盖隐式默认、显式设定默认项和切换至另一模型，均收到答复与 `end_turn`，会话成功关闭，进程正常退出。输入无效模型序号时，客户端关闭会话并以失败状态退出，没有发送提问。终端测试不能确认 Orca 图形界面选中了哪个程序，也不能保证普通 Chat 与文字模式有同样的隔离。未重测旧版联网、全部模型、会话恢复、附件、远程主机或工具执行。此组合依赖当前安装包的插件布局，学校和厂商未承诺兼容。

## 排错

| 现象 | 操作 |
| --- | --- |
| 检查安装或签名失败 | 选择含主程序的目录，确认使用学校发布的完整版本。不要关闭签名检查或替换厂商文件。 |
| `USTC_ARCHIVE` | 核对构建、归档、原生依赖和磁盘空间。只使用学校发布的完整安装，勿自行改写校验值。 |
| `USTC_CACHE` | 完全退出使用该副本的进程，核对独立目录里的 `dsh-*` 副本。确认无误后将其移出该目录，再运行 `List` 重建。保留 `sessions`。 |
| `initialize (缺少 session/close)` | 随包服务须声明支持 [ACP 会话关闭](https://agentclientprotocol.com/protocol/v1/session-setup#closing-active-sessions)。缺少该能力时，客户端在建会前停止。请核对安装包与支持表。 |
| 模型序号无效、`session/set_config_option`、`config_option_update` | 核对本次目录和选模结果。若选项混入其他提供方、所选项消失或模型意外切换，先核实入口和校方目录，再新建会话。发送后才报错时，请先确认上一轮是否已执行，避免重复提交。 |
| `USTC_TIMEOUT`、`session/close` 或 `USTC_SHUTDOWN` | 单次 ACP 操作限时 60 秒。建会后发生错误时，客户端仍尝试关闭会话，最多再等 5 秒。若关闭也失败，会单独报告并保留原错误。关闭输入后若 5 秒内未退出，文字客户端尝试结束自己启动的进程树。检查本次进程及临时目录，勿按进程名批量结束其他会话。 |
| `USTC_LOGIN_REFRESH` | 官方组件要求续期，桥接程序在发送续期请求前已停止。请在校园网或 iWAN 中打开词元工坊，等客户端更新配置并确认能正常聊天，再运行一次 `List`。 |
| `USTC_LOGIN_SAVE`、`USTC_LOGIN_CLEAR` | 分别表示拒绝保存或清除登录记录。旧版 `USTC_LOGIN_READONLY` 没有区分这两种操作，无法据此断定登录过期。请停止重复尝试，按官方客户端提示处理登录。不要复制登录文件或放开写权限。 |
| `USTC_OIDC` | 无法确认官方登录组件提供了预期的续期接口。核对安装与支持的构建版本，保留校验和写入保护。 |
| `USTC_STORE`、`USTC_STARTUP` 或握手失败 | 先在词元工坊确认能加载配置和正常聊天。按[校方教程](https://tokenworks.ustc.edu.cn/guide/)核对校园网或 iWAN 以及系统代理与命令行的网络差异。仅凭 `TypeError` 不能判断登录已失效。确认过期后再由官方客户端重新认证。 |
| `pi-ai adapter does not own provider ustc-llm` | 重跑 `Test`。若通过，核对 Orca 是否完整退出后从此脚本启动，排除其他同名 DSH 或旧会话。若原生 Chat 仍未选中入口，可在内置终端使用 `Chat`。 |
| 模型下线、`has no configured model`、限流或超时 | 重新运行 `List` 并新建会话，按当前目录选模。核对校园网和额度。不要循环重发。 |
| 出现权限提示或找不到工具 | 终端文字模式禁用工具。原生 Chat 按实际任务逐次审批，勿为排错打开完全权限。 |

## 退出与回滚

- 文字模式输入 `/exit`。原生模式保存工作后退出 Orca，再从原来的快捷方式启动。没有常驻代理、计划任务或永久 PATH 修改，也无需覆盖原 DSH 配置。
- 独立数据目录默认为 `%LOCALAPPDATA%\USTC-TokenWorks-for-Orca`，可用 `-DataRoot` 指定其他已存在的私有父目录。原生模式在其中的 `sessions` 保存会话，`dsh-*` 为可重建的本地副本。异常退出可能留下 `preparing-*`、`client-*` 或 `runtime-*` 临时目录。Orca 自己也可能保留历史。不要共享或提交这些文件。
- 如需彻底移除，先确认程序已退出并处理好要保留的会话，再移除本项目独立目录及源码。不要删除词元工坊或其他 DSH 的数据。撤销登录请使用词元工坊的账号菜单。
