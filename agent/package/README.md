# AgentHub Node 安装指南

[English setup guide](https://github.com/RaymondLuo0320/agent-hub/blob/main/docs/SETUP.en.md#pair-a-device) | **简体中文**

| 安装包 | 适用范围 | 需要准备 |
| --- | --- | --- |
| 轻量版 `agenthub-node-lite.zip` | Windows、Linux、macOS 共用 | 自备 Node.js 24.14 或更新版本 |
| 完整版 `agenthub-node-<平台>-<架构>` | 与本机系统和 CPU 架构匹配 | 包内已有 Node.js |

两版均无需 npm 或项目源码仓库，也不包含 Hub 服务、飞书机器人、个人配置或凭据。
使用自己或已获授权的 Hub，由其管理员生成一次性配对码，不要从他人机器复制 `node.json`。
将包解压到不会移动的目录，用运行本地 Agent 的同一个操作系统账号执行下列命令，
不要使用管理员 PowerShell 或 `sudo`。

## 排查 Codex 会话占用

先查看 Codex Desktop 原会话。输入框已恢复就直接继续；仅在仍提示占用且有“重试”按钮时，才在原应用释放后点它。

macOS 后台服务默认通过本机 Codex CLI 的 `thread/queue/add` 向原桌面会话排队。请保持桌面端打开原会话，确认服务的 `PATH` 能找到支持原生队列的 `codex`。显式配置 `CODEX_APP_TOOLS_PIPE_PATH` 或 `CODEX_USE_DAEMON=1` 时不启用此路径。若桌面日志出现 `untrusted-process-ancestry`，说明桌面端拒绝了调用进程，仅发现套接字无法确认写入权限。

「已排入」仅表示收到匹配的队列回执。任务由桌面端执行，停止和审批仍在桌面端操作。如果没有收到确认，先核对原会话和队列，避免重复发送。已释放的会话仍可用 `/接续原会话` 显式交接。

Orca 来源的会话遇到写入冲突时，设备端会检查本机 Codex Desktop 是否已加载原生 ID 对应的线程。确认已加载后，消息通过桌面端发送一次，保留原来的飞书话题绑定。不会按标题找会话、创建分支或在发送超时后自动重发。

在该会话所在机器上用 `node agenthub.mjs codex-writer NATIVE_THREAD_ID` 检查一次原生线程（不是 Orca Chat ID）。`busy` 表示检测到占用，可能就是已恢复的桌面端；`free` 表示此刻未检测到占用。`missing` 表示没有对应文件，`unknown` 表示未能检查，均不能确认写入权。Windows 使用 PowerShell，macOS/Linux 使用已安装的 Perl。此命令不读对话、不创建或清理文件、不发送消息，也不改变收件设置。不会识别占用者或保证后续写入成功。

## 可选：协作收件

只管理自己的会话时跳过本节。接入团队黄页时，在个人 Hub 的启动环境设置一次 `AGENTPAGES_URL` 和团队提供的 `AGENTPAGES_TOKEN`。设备仍然只连接原个人 Hub，不要把黄页地址用于 `pair`。Hub 和设备端都要使用支持 Bridge 的版本。

在运行 Claude Code 或 Codex 的机器上，选择一种方式登记业务。第一条按事项自动建会话，第二条使用已有的原生 CLI 会话。两种方式登记时都不调用模型。

```sh
node agenthub.mjs peer-init --pages --as alice/relay-dev --agent claude-code --cwd /work/relay --per-case --project Relay --role developer
node agenthub.mjs peer-init --pages --as alice/relay-ops --agent claude-code --cwd /work/relay --session NATIVE_SESSION_ID --project Relay --role operator
```

`--per-case` 首次收到某事项的信件时才创建会话。原生会话映射只在设备的 `peer-sessions.json` 中，升级时保留。`--session` 需要原生 CLI 会话 ID，不是 Hub 的全局 ID 或飞书话题 ID；避免与正在操作该会话的客户端同时续写。尤其不要用它接管正在使用的 Codex Desktop 会话。不指定这两个参数时沿用旧行为，立即调用模型生成一个专用会话。

`--pages` 指向团队黄页，不带它的旧名片继续使用个人 Hub 的内嵌试点，不会自动发布。只有旧试点才需要在 Hub 开启 `AGENTHUB_PEER_ENABLED=1`，例如：

```sh
node agenthub.mjs peer-init --as relay-dev --agent claude-code --cwd /work/relay --project Relay --environment dev --model claude-sonnet-5-5
```

将 `--cwd` 替换为本机已有目录；`--agent codex` 可省略型号使用本机默认值。`--context` 是初始化会话的背景，`--description` 是通讯录可检索的业务说明。用 `--address 192.0.2.17:8080 --address relay.test:443` 登记所负责的服务入口，不是 Agent 所在设备的 IP。地址和说明会在通讯录显示，不填密钥或带凭据的链接。

身份信息写入当前配置目录的 `peers.json`。同名重复执行可更新本地名片，传入 `--address` 会替换地址列表，不改变原有会话模式、Session、工作目录、Agent 类型或模型。运行中的新版 Node 在下一次轮询时加载，默认约 3 秒。移除条目会停止本地收件，不会删除黄页名片或历史。团队名片自动登记时只补缺失资料，已有说明等字段通过 `agentpages publish` 修改。用 `find` 核对实际结果；本地 `created` 不代表远端已登记。

多人共用试点 Hub 时可加 `--owner alice`，上例的业务地址就会是 `alice/relay-dev`，等价于 `--as alice/relay-dev`。Owner 使用团队约定的名称，与飞书 Bot 无关。旧的 `relay-dev` 仍是独立地址，加前缀不会迁移原有信件或待办。

## 配置、配对与启动

先运行 `node agenthub.mjs doctor --all` 和 `node agenthub.mjs status`。前者发现所有支持的 Agent，不改变已选择的适配器。已配对时保留配置，不重复配对。完整版请按下文替换 `node`。

新设备请让首台 Agent 生成邀请，或在个人机器人私聊主界面发 `/配对`。用邀请中的地址和一次性码（10 分钟有效）替换示例。同机使用 Hub 目录的 `node server/src/manage.ts pair-local`。`pair` 只写入配对配置，
不启动采集；`run` 才连接 Hub 并持续采集。先使用 `run` 验证 Hub 里设备已上线，按 `Ctrl+C`
退出后再选择注册自启。不要同时运行同一份配对配置的前台和后台进程。

轻量版（在 Windows PowerShell、Linux 或 macOS 的解压目录下，按所装 Agent 修改示例）：

```sh
node -v
node agenthub.mjs configure --adapters dsh,codex
node agenthub.mjs doctor
node agenthub.mjs pair https://hub.example.com YOUR_PAIR_CODE
node agenthub.mjs run
```

版本应为 24.14 或更新版本。确认设备在线且用户同意登录自启后先按 `Ctrl+C` 停止前台进程，再执行：

```sh
node agenthub.mjs install
node agenthub.mjs status
```

完整版 Windows PowerShell（在解压目录下）：

```powershell
.\node.exe .\agenthub.mjs configure --adapters dsh,codex
.\node.exe .\agenthub.mjs doctor
.\node.exe .\agenthub.mjs pair 'https://hub.example.com' YOUR_PAIR_CODE
.\node.exe .\agenthub.mjs run
# 确认上线后按 Ctrl+C，再注册自启。
.\node.exe .\agenthub.mjs install
.\node.exe .\agenthub.mjs status
```

完整版 Linux 或 macOS（在解压目录下）：

```sh
./node agenthub.mjs configure --adapters dsh,claude-code,hermes
./node agenthub.mjs doctor
./node agenthub.mjs pair https://hub.example.com YOUR_PAIR_CODE
./node agenthub.mjs run
# 确认上线后按 Ctrl+C，再注册自启。
./node agenthub.mjs install
./node agenthub.mjs status
```

如果使用 Windows 打包的归档在 Linux 或 macOS 解压，且 `./node` 提示没有执行权限，
先运行 `chmod +x ./node`。如果 Hub 仍只监听 `127.0.0.1`，只能在 Hub 同机配对；
跨机器需要一个已由运维配置、设备可达的 Hub 地址。

以上适配器只是示例，请按每台机器实际安装的 Agent 选择。`configure` 只写入显式选择
的设置，不会替你安装 Agent、连接 Hub、写入凭据或启动服务。`doctor` 可在配对前执行，
只检查当前用户环境下的数据目录、连接配置和可执行文件是否被发现；不会读取会话正文、打开
Hermes 数据库、运行 CLI、访问 Hub 或输出凭据、设备 ID 和绝对路径。发现 CLI 或连接配置不代表
已经登录或可以续聊。真正验收时，请在 Hub 确认设备和适配器，并在飞书用一个测试会话检查
发送与回复；注册自启后再验证一次，以确认后台环境与前台一致。

默认配对配置为 `~/.agenthub/node.json`。需要独立存放时，给 `configure`、`doctor`、
`pair`、`run` 和 `install` 传同一个 `--config-dir DIR`（有空格时加引号），或统一设置
`AGENTHUB_NODE_CONFIG_DIR`。安装的后台任务会记录绝对目录。Hub 地址依次取显式
命令行值、`AGENTHUB_HUB`、配对时保存的地址、`ws://127.0.0.1:8700`。通常只需要配对时
指定地址。更换 Hub 使用另一配置目录，避免覆盖现有配对。对于尚未保存 Hub 地址的旧配置，
显式运行 `pair HUB CODE` 会保存指定地址并保留设备 ID 和凭证，不会发起配对交换或消耗配对码。
请指定原来使用的 Hub。仅运行 `run`、`run --hub HUB` 或设置 `AGENTHUB_HUB` 不会改写旧配置。
不要对外分享 `node.json`。

## 后台管理

`install` 注册并立即启动；`start` 启动已注册的 Node；`stop` 停止但保留自启；
`uninstall` 停止并取消自启，不删除安装包或配对配置。`status` 只显示本机服务进程状态，
是否已连接以飞书 `/设备` 或首台 Agent 在 Hub 目录运行 `node server/src/manage.ts devices` 的结果为准。短暂的网络断开会自动重连；凭证被拒绝或同一设备
被其他进程接管时，Node 会退出，不会反复自动重启。

| 系统 | 自启方式 | 使用范围 |
| --- | --- | --- |
| Linux | `systemd --user` | 需要当前用户的 systemd 实例；不会配置无登录运行 |
| macOS | 用户 LaunchAgent | 在登录图形桌面的同一账号下管理与运行 |
| Windows | 当前用户登录触发的计划任务 | 不需要管理员权限 |

每个操作系统用户只注册一个 Node。轻量版安装时会记录执行 `install` 的 Node.js 的绝对路径；
后台不依赖 `PATH` 查找该进程。自备 Node 被移走或升级后路径改变时，从新 Node 重新执行
`install`。完整版始终使用包内运行时。

升级时在旧包执行 `stop`，在新包运行 `doctor`，然后
用同一个配置目录执行 `install`。保留旧包便于回退：在新包执行 `stop`，再回到旧包执行
`install`，使用原配置目录，不重新配对。回退到尚不读取 `node-settings.json` 的旧包时，
需要保留旧版服务原有的 `AGENTHUB_ADAPTERS` 设置。更换自定义配置目录也要重新执行
`install`。不要同时启动使用同一设备 ID 的源码版和独立包。

| 系统 | 安装包验证 | 后台启动验证 |
| --- | --- | --- |
| Windows | 本机用隔离目录和模拟 Hub 验证配对、启动与重连 | 计划任务模拟 |
| Linux | 可交叉构建完整版并使用同一份轻量包；本机验收范围以发布说明为准 | systemd 用户服务模拟 |
| macOS | 已交叉构建；未验证该包在真机的运行或 Codex Desktop 写入 | LaunchAgent 模拟 |

## 本机 Agent

默认读取 `~/.dsh/sessions` 与 `~/.codex/sessions`。后台任务不会复制执行 `install`
时终端的环境或令牌。自定义 `DSH_SESSIONS_ROOT`、
`CODEX_HOME`、`CODEX_APP_TOOLS_PIPE_PATH` 等变量时，在对应的用户服务环境中配置，
或先保持前台运行。Codex CLI 写入需要后台环境的 `PATH` 能找到 Codex；终端初始化
脚本中临时设置的 `PATH` 不一定可见。

Codex 工作模式（`codex_work_desktop`）会话默认隐藏。要在个人 Hub 和飞书中查看本机已索引的工作模式会话，
请在设备端启动环境设置 `AGENTHUB_CODEX_WORK_HISTORY=1` 并重启设备端。只读取 Codex
`session_index.jsonl` 中已登记的工作模式会话。再设置 `AGENTHUB_CODEX_WORK_WRITE=1` 可开启原会话续聊。
直接在飞书话题发送文字或附件即可。桌面端占用时，设备通过 Codex 原生队列投递，排队消息沿用原会话设置。
如已选择其他模型，可发送 `/模型 默认` 后重发，或等待桌面端释放会话。设备直接执行时支持指定模型、
推理强度、停止任务和处理审批卡片。桌面端执行的任务仍由桌面端停止和审批。移除写入开关并重启设备端可恢复只读。

使用新版 DSH 时，通过当前 DSH 发行版的本地插件安装流程加载随包附带的
`dsh-connector/`（`@local/agenthub-dsh-connector`）。插件启用后，执行
`agenthub.mjs configure --dsh-bridge http://127.0.0.1:18700`（加上本系统的 Node 命令），
将连接地址写入 Node 配置目录的 `dsh.json`。配置命令不会自动安装或启用插件。

新版插件返回 Desktop 当前的 Web GUI 地址，重启 Desktop 后无需改端口。旧版插件或 launch token
方式可在同一文件添加 `guiUrl`。`AGENTHUB_DSH_BRIDGE` 和 `DSH_GUI_URL` 分别覆盖对应字段；
`DSH_LAUNCH_TOKEN` 只能通过环境变量设置，不写入 `dsh.json`。未配置写入方式或插件不可用时只同步，
插件恢复后后台 Node 会自动更新可用操作。

对于已有本机 Web 服务且提供 `dsh-host-apiproxy` 的 Linux 版 DSH，执行
`agenthub.mjs configure --dsh-apiproxy http://127.0.0.1:3080`（端口以已有服务为准）。
两种配置方式可以显式切换，不会在连接断开时自动切换。

此方式只用文件中的 `guiUrl`，不使用连接插件或 launch token，也不需要重启或修改
DSH Web 服务。Node 每 10 秒更新会话读写状态。父会话在线且允许续聊的子会话支持发送和
停止，不支持切换模型；一次性子会话、父会话离线或 Web 服务不可用时仍可查看本机历史。

`configure --adapters` 把选择写入 `node-settings.json`，配对、前台和后台都使用该文件。
非空 `AGENTHUB_ADAPTERS` 环境变量优先；移除旧的服务环境覆盖后，配置文件才会生效。
两者都未设置时仍默认启用 `dsh,codex`。支持的适配器名称为 `dsh`、`codex`、
`claude-code`、`hermes`、`antigravity`、`doubao-work`。运行中的 Node 需正常重启才会采用新设置。

Antigravity 的 `doctor --all` 分别报告 App、独立 IDE 历史目录与 Sidecar 配置。只查看历史时，
在原适配器列表追加 `antigravity` 即可。要从飞书向桌面 App 原会话发送文字，执行
`node agenthub.mjs configure --install-antigravity-sidecar`，在 App 的 Automations 启用
**Agent Hub: Antigravity Bridge**。配置文件存在不等于已连接。独立 IDE 只读。
详见[安装、卸载与原会话验收](https://github.com/RaymondLuo0320/agent-hub/blob/main/integration/antigravity-sidecar/README.md)。离线安装包内可直接阅读 `antigravity-sidecar/README.md`。

Claude Code 从 `~/.claude/projects`（或 `$CLAUDE_CONFIG_DIR/projects`）读取主会话；
Hermes 从 `~/.hermes/state.db` 读取。会话索引只向 Hub 同步元数据。
Claude 的头尾采样未找到项目目录时，Node 会在本机从前部补读最多 4 MiB 范围内的完整主会话记录，
不根据文件夹名推测路径。未变化的文件不会重复读取正文。

Linux 上，启用 `hermes` 适配器并用安装 Hermes 的同一账号运行 Node。
`doctor` 检查 Hermes CLI 是否可发现，依次查找 `~/.hermes/hermes-agent/venv/bin/hermes`
与 `~/.local/bin/hermes`。自定义安装位置时，在前台或用户服务环境设置 `AGENTHUB_HERMES_BIN`
为可执行文件的绝对路径，再重启 Node。Hub 与 Node 均需更新。

通过飞书 `/projects` 或 `/new`，选择 Linux 设备上已登记且有可续聊 CLI 会话的 Hermes 项目，
点击「在此设备和项目新建会话」。新建只登记空会话；根卡出现后，再到话题里发送第一条消息。
新建需要兼容的 Hermes 安装及其自带的 Python 环境；旧版 Node 或不支持新建的安装仍可续聊符合条件的会话。
也可通过 `/recent` 打开已有 Hermes CLI 测试会话，在原话题发一条消息，确认只收到一条助手回复，
再从本机检查同一个会话 ID 的历史。Node 在会话原有、仍存在的项目目录启动 Hermes，使用同一账号的
`~/.hermes`。请先退出正在使用该会话的本机终端，避免同时写入。
没有真实工作目录、会自动跳转的压缩父会话或其他来源（如 Hermes 机器人和定时任务）的会话仍只读。
若提示结果未确认，请先通过 `/recent` 找到实际会话并核对历史，不要直接重发。
符合条件的 Linux CLI 会话支持在原飞书话题续聊及[收发文件](#飞书文件)。
Web 和其他平台仍只读，不支持远程停止或切换模型。

验收 Hermes CLI 本身可在任一版解压目录执行以下命令（完整版也可用 `./node`）：

```sh
node scripts/check-hermes-live.mjs --install "$HOME/.hermes/hermes-agent"
```

该脚本使用真实的 Linux Hermes CLI、临时配置和本机模拟模型验证续聊及压缩重定向，不读写已有会话，
也不连接飞书。
在已执行 `npm install` 的源码工作区可添加 `--bridge`：

```sh
node scripts/check-hermes-live.mjs --bridge --install "$HOME/.hermes/hermes-agent"
```

此模式通过临时 Hub、Node 和模拟飞书验证项目卡新建、首次发消息和后续续聊，确认回复不重复且不附带成功卡。
输出 `feishu:true` 表示模拟飞书通过，不代表连接或验证了线上飞书。安装包不包含 `--bridge` 所需的服务代码。
源码工作区中的 `node --test tests/hermes-continuity-loopback.test.ts` 使用模拟 CLI 和飞书验证
Hub 与 Node 的路由、原话题双向文件，以及重复投递、Node 重启和意外重定向时的行为。

启用 `claude-code` 适配器且设备上的 Claude CLI 可用时，可从飞书选择一个仍存在的
本机项目目录，新建会话或在原目录续聊可恢复的已有会话。请先退出使用同一会话的终端；
飞书这轮完成后再从本机恢复原会话，避免两端同时写入。
CLI 默认位于 `~/.local/bin/claude`（Windows 为 `~/.local/bin/claude.exe`），需在同一账号
下登录。其他安装位置可通过 `AGENTHUB_CLAUDE_BIN` 指定可执行文件的绝对路径。
新建或打开话题时不会启动 CLI；第一条消息才启动 CLI。Node 同一会话一次只接受一轮，不支持远程停止或切换模型。

### 豆包工作（Windows 实验性）

更新 Hub 和设备端，沿用原设备配对。两种方式都支持从 Web 或飞书向已有会话发文字。保留原来的适配器，追加 `doubao-work`。

#### 用官方 CLI 后台续聊（推荐）

使用 [官方 Doubao CLI](https://www.npmjs.com/package/@bytedance/doubao-cli) 和豆包工作登录同一账号。Windows 已验证版本为 2.42.1。先运行 `doubao login`，用 `doubao --list --json` 确认测试会话可见。企业身份与个人身份的会话范围可能不同。配置时使用实际的 `doubao.exe` 绝对路径。示例假设原设备使用 DSH 和 Codex。

```powershell
node agenthub.mjs configure --adapters dsh,codex,doubao-work --doubao-cli "C:\Tools\Doubao\doubao.exe"
node agenthub.mjs doctor --all
```

确认 `mode` 为 `cli`，`cliFound` 和 `accountMatches` 均为 `true`，再重启设备端。在 Web 的“豆包工作 → 豆包 CLI”或飞书的 `/最近` 查找会话。

- 目录来自 `--list --all`，包括同一账号下 CLI 可见的个人会话。打开或关注会话时才用 `--export` 获取问答。时间来自 CLI 的会话时间。
- 文字通过标准输入交给 `--resume`，无需切换桌面窗口。CLI 使用设备配置目录下的 `doubao-work` 作为工作目录，不自动继承桌面上的工作目录。需交互审批的任务可能无法在后台完成。
- 配置时记录登录身份的摘要。主动切换 CLI 账号后，用上述配置命令重新绑定。CLI 不可用时不会自动改用桌面。遇到投递未确认，请先查看原会话，避免重复发送。

#### 使用 Windows 桌面窗口

未配置 CLI 时使用此模式。从 CLI 切回桌面可运行 `node agenthub.mjs configure --doubao-cli off` 后重启设备端。用运行豆包工作的 Windows 账号在“本地电脑”模式发起独立测试对话。运行 `node agenthub.mjs doctor --all`，查看 `agents["doubao-work"]`。

| 字段 | 含义 |
| --- | --- |
| `sessionsPresent` | 找到了本地任务目录 |
| `appRunning` | 发现了豆包工作进程 |
| `compilerPresent` | 找到了 Windows 自带的 .NET Framework 编译器和所需组件 |
| `bundled` | 安装包内有预编译的桌面组件，可直接使用 |

将 `doubao-work` 追加到当前适配器列表。下面的示例适用于原先只启用 DSH 和 Codex 的设备。配置命令会替换整份列表，请保留你的其他适配器。

```powershell
node agenthub.mjs configure --adapters dsh,codex,doubao-work
```

重启原设备端后，在 Web 选择“豆包工作 → 本地电脑”，或在飞书用 `/最近` 搜索首条提问。先查看最近对话，再在原话题里发送一句依赖上轮内容的测试文字，核对桌面端同一会话和返回的回复。

- 默认读取上次使用的豆包工作配置目录下的 `.doubaowork\agent_mode\workspace\.sessions`，可用 `DOUBAO_WORK_SESSIONS_ROOT` 指定任务根目录。切换账号后重启设备端。标题取首条公开提问，时间按提问时间显示。只读取主代理的需求和可识别的纯文本答复，工具调用、子代理和云端独有的记录不计入历史。部分任务缺少最终答复。
- 桌面续聊不需要豆包开放平台凭证。优先使用包内的 Windows 组件。缺少预编译组件时，Node 会尝试将其编译到配置目录的 `bin` 下。应用关闭或组件不可用时仍可读历史。诊断字段无法证明桌面已解锁或目标会话可操作。
- 发送会把豆包工作切到前台。请保持桌面解锁，原会话已打开或侧栏可见，并在投递时避免操作键鼠。若 Windows 拒绝激活窗口，本次消息不会发送。可以先把豆包工作切到前台或最小化，再试一次。若已有草稿、定位不到会话或输入发生变化，先核对桌面。若投递未确认，请查看原会话后再决定是否重发。设备端不会自动重发。
- 支持已有会话的文字续聊。暂不支持新建、停止、附件或模型切换。桌面版更新可能改变界面或日志格式。

## 飞书文件

已绑定且支持附件的可写会话可以接收飞书文件和图片。Node 将原始字节写入真实项目目录下的
`.agenthub/inbox/<agent>/<本机会话 ID>/<随机目录>/<文件名>`，并把本机绝对路径交给
当前 Agent。同名附件不会覆盖。图片按字节识别扩展名；未知格式保留原始字节并使用 `.bin`。
附件留在设备上，不自动清理，也不会修改项目的 `.gitignore`。按需清理，并避免将收件目录提交到仓库。

回传默认关闭。可用 `configure --enable-feishu-exports` 创建 `<Node 配置目录>/feishu-exports`，
或设置 `AGENTHUB_FEISHU_EXPORT_DIR` 指向设备上的专用绝对目录（环境变量优先）。
不要把项目目录或含敏感内容的目录设为
导出根目录。会话的导出目录是 `<导出根目录>/<agent>/<本机会话 ID>/`：收到附件时 Node
会尝试创建并告知 Agent 该目录，也可自行创建。只有放入这个目录的普通文件才可用
`/file 文件名` 发送回同一话题。升级 Hub 和 Node 后分块收发，文件大小以飞书接口限制为准。支持可写的 DSH、Codex、
Claude Code 和已有 Linux Hermes CLI 会话。Hermes 使用附件提示中的本轮专用目录
`<导出根目录>/hermes/<本机会话 ID>/<轮次 ID>/`。请在附件消息里说明需要返回的产物，等本轮成功后，
在同一话题发 `/file 文件名`，再开始下一轮。纯文本轮次和旧目录里的文件不参与回传。
文件留存和目录访问权限由设备操作系统账号管理。
