# Agent Hub 安装与验收

[English](https://github.com/RaymondLuo0320/agent-hub/blob/main/docs/SETUP.en.md) | **简体中文**

每位使用者有自己的 Hub、数据目录和飞书应用。Hub 负责 Web 和飞书话题路由；每台设备的 Node 负责读取该账号的会话索引、按需提供历史、调用本机 Agent。设备离线时不能远程执行新任务。Node 指设备端程序，Node.js 是它的运行环境。

## 1. 判断本次任务

| 情况 | 从哪里开始 |
| --- | --- |
| 只想在一台电脑试用 | 第 2 步构建，第 3 步选本机模式，第 4 步在同一台机器配对 |
| 一台常驻主机管理多台电脑 | 第 3 步选跨设备模式；每台需要管理的机器分别做第 4 步 |
| 已有 Hub，只新增一台设备 | 首台 Agent 按第 3 步「邀请与验收」发邀请。新设备收到后使用完整的 `agenthub-node-lite` 目录做第 4 步。只有源码则先做第 2 步，不启动 Hub |
| 已经配过对，重启或排障 | 第 4 步先查 `doctor` 和 `status`，再看第 7 步；不要删除旧配置 |
| 只想查飞书命令 | 跳到第 6 步，不安装、不重启 |

用运行本地 Agent 的同一账号操作，不使用 `sudo` 或管理员 PowerShell。确认用户要接入哪些适配器；不要默认把所有本地会话接入。优先沿用用户现有的安装位置、端口和配置目录。

## 2. 从源码构建一次

已有构建包时跳过。在仓库根目录运行，Windows PowerShell 若无法调用 `npm`，请使用 `npm.cmd`。使用 Node.js 24.14+ 和 npm。若原生 SQLite 依赖编译失败，先检查当前 Node.js 版本、架构和本机 C++ 构建环境，保留首条安装错误。

```sh
node -v
npm -v
npm ci
npm run build:skills
```

产物根目录是 `dist/skills/agenthub-setup`。若目标已存在，用 `npm run build:skills -- --out dist/next`，产物改为 `dist/next/agenthub-setup`。以下路径相对于产物根目录。不要把 `skills/agenthub-setup` 源文件目录当成完整安装包。

- `hub/`：个人 Hub 和预构建 Web。只在 Hub 主机上安装依赖，不能跨系统复制已安装的原生依赖。
- `agenthub-node-lite/`：可整目录复制给每台设备，包含依赖，目标机只需 Node.js 24.14+。不要漏掉 `node_modules`。登录自启前放在稳定路径，避免清理构建目录导致服务失效。
- `SKILL.md`、`INSTALL.md`、`FEISHU.md`：交给安装 Agent。源码中的飞书说明位于 `docs/FEISHU.md`。

## 3. 只在个人 Hub 主机执行

进入 `hub` 子目录，执行 `npm ci --omit=dev`。以下启动方式二选一，运行后保留终端。若已有服务，先核实原配置和数据路径，不要另起实例。

**本机试用：** 执行 `npm start`，默认监听 `http://127.0.0.1:8700`。默认数据在 `hub/server/data`，仅本机可访问。如果之后切换为独立数据目录，须先停服并迁移完整数据目录，不要直接换空库。

**跨设备或长期使用：** 在仓库外创建个人配置文件 `~/.agenthub/hub.env`（Windows 为 `$HOME\.agenthub\hub.env`）。使用本机私密输入方式填写，勿把内容发到聊天。以下值均为示意，实际路径用绝对路径，不能直接写 `~`。替换内网地址、令牌、数据目录；仅本机长期使用可将地址设为 `127.0.0.1`。

```dotenv
AGENTHUB_HOST=本机可供其他设备访问的内网IP
AGENTHUB_PORT=8700
AGENTHUB_USER_TOKEN=个人独立随机令牌至少32字符
AGENTHUB_DATA=本机独立持久目录的绝对路径
```

在 `hub` 目录运行（PowerShell、macOS 和 Linux 通用）：

```sh
node --env-file="$HOME/.agenthub/hub.env" server/src/index.ts
```

如果 `AGENTHUB_HOST` 是其他电脑可访问的具体内网 IP，默认用它和端口生成邀请。如果监听 `0.0.0.0`、`::` 或使用反向代理，在同一环境文件设置 `AGENTHUB_PUBLIC_URL`，如 `http://192.0.2.10:8700`（替换为真实可达地址）或 `https://hub.example.com`。邀请仅使用协议、主机和端口。此变量不改变监听范围；仅监听回环时需另有可达的代理。代理应同时转发 HTTP 和 WebSocket。

从单机改为多机时，沿用原数据目录；如已有设备连 `127.0.0.1`，应保留回环可达性，例如用原有反向代理，或确认网络范围后改成通配监听并设置上面的地址和独立令牌。不要为更改监听而清空配对。

这两种启动方式都是前台运行。要常驻，请按用户已有服务管理方式运行同一条命令，保留运行账号、工作目录、Node 绝对路径和配置文件。设备端的 `install` 不会安装 Hub 服务。

### 邀请与验收

看到 `AgentHub listening on ...` 后，在 `hub` 目录另开终端，使用与运行中 Hub 相同的环境。示例使用环境文件；无环境文件且已继承相同变量时省略 `--env-file`。管理令牌只留在主机，不交给设备端。Web「设备」仍可选用。

```sh
node --env-file="$HOME/.agenthub/hub.env" server/src/manage.ts devices
```

| 将上面最后的 `devices` 替换为 | 何时执行、如何使用结果 |
| --- | --- |
| `devices` | 首先确认能连上原 Hub，记下原有全部 `id`。返回 `[]` 表示尚无设备。HTTP 401 时核对启动环境 |
| `pair-local` | 需要管理 Hub 本机的 Agent 且尚未配对时使用。将输出命令放到同机设备包目录执行，不发给其他机器 |
| `pair` | 首台安装完成后，主动询问是否要接入其他电脑。用户准备好后为每台新设备分别生成邀请，立即将整段输出私下交给用户转发。也可以在飞书私聊主界面发 `/配对` |
| `wait-new ID1 ID2` | 邀请发出后，传入生成前查到的全部旧 ID，空格分隔，没有旧设备时只写 `wait-new`。每 3 秒检查一次，最多 10 分钟，返回新增且在线的设备。不是按配对码匹配，需核对设备名、平台和短 ID |

首台 Agent 在看到新设备上线后再运行 `devices`，核对适配器和当前索引会话数，向用户报告并引导设置昵称、继续接入下一台。若无法持续等待，在用户反馈后直接查 `devices`。未上线时区分没有新记录、已配对未启动、正在重连；不要直接重配。

## 4. 在每台目标设备执行

进入固定位置的 `agenthub-node-lite` 目录，先运行 `node agenthub.mjs doctor --all` 和 `node agenthub.mjs status`。`agents` 是所有支持项的本机发现结果，`adapters.names` 才是当前选择。`pairingFilePresent: true` 表示有配对文件，不表示已在线。若原服务在运行，先用飞书 `/设备` 或请首台 Agent 核对，避免再起一个进程。配置默认在 `~/.agenthub`，指定过 `--config-dir` 时每条命令都要使用同一目录。

| 系统 | 运行环境 | 登录自启与检查 |
| --- | --- | --- |
| Windows | 普通 PowerShell，`Get-Command node` 检查运行环境。WSL 内的 Agent 按 Linux 设备处理 | 当前用户计划任务 `AgentHub Node <SID>`；`status` 应显示 `Running` |
| macOS | 用已登录图形桌面的同一用户打开终端，`command -v node`。Apple Silicon 和 Intel 都可用轻量版 | 用户 LaunchAgent `com.agenthub.node`；`status` 显示 `running`。仅 SSH 且无桌面会话时先以前台验证 |
| Linux | 普通用户终端，`command -v node`。需要自启时先确认 `systemctl --user` 可用 | 用户服务 `agenthub-node.service`；`status` 显示 `active`。没有用户服务管理器时先前台运行，不保证注销后常驻 |

有内置运行时的完整设备包则无需系统 Node.js，Windows 将下列 `node` 替换成 `.\node.exe`，macOS/Linux 替换成 `./node`。确认包的系统和 CPU 架构匹配。设备端完整包也不包含 Hub。

**选择实际使用的适配器**，多个名称用英文逗号分隔。以下是两种 Agent 同时接入的例子。`configure --adapters` 会替换列表，已有设备需保留用户仍要使用的适配器。

```sh
node agenthub.mjs configure --adapters "codex,claude-code"
node agenthub.mjs doctor
```

| 名称 | 前提和可用能力 |
| --- | --- |
| `codex` | 本机有 Codex 会话；写入需可用的 Codex CLI 或已接入的桌面端。原会话被占用时先核实，不强停、不分叉 |
| `claude-code` | 已登录 Claude CLI，原项目目录存在。符合条件的会话支持飞书续聊，Web 只读。避免本机终端与飞书同时写同一会话 |
| `dsh` | 历史可见不等于可写。按设备端 `README.md` 配置本机 DSH 连接插件或适用的 Web 接口 |
| `hermes` | Linux 已登录的 Hermes CLI 和可恢复的项目会话可用飞书续聊；其他平台或来源按只读处理 |
| `antigravity` | App 和独立 IDE 可读取已有历史。仅 App 的本机 Sidecar 在线时可在原会话发文字；不支持新建、停止、附件或切换模型 |
| `doubao-work` | 官方 CLI 支持同账号下的已有会话后台续聊。未配置 CLI 时使用本地桌面窗口。详见设备包 README 的“豆包工作”小节 |

**Antigravity 可选桥接：** 更新 Hub 和设备端，保留原有数据与设备身份。用 `doctor --all` 查看 `agents.antigravity`，`appHistoryPresent`、`ideHistoryPresent` 表示发现了相应的历史来源。只读用户只需选择适配器。例如，原先只用 Codex 的设备要增加 App 续聊：

```sh
node agenthub.mjs configure --adapters "codex,antigravity"
node agenthub.mjs configure --install-antigravity-sidecar
node agenthub.mjs doctor
```

按下方流程启动设备端，已有配对则重启原设备端。由用户在 Antigravity App 的 **Automations** 启用 **Agent Hub: Antigravity Bridge**。`sidecarConfigured: true` 仅代表配置文件存在。去飞书 `/最近` 选择已有 App 测试会话，确认没有「只读」标记，再验证原话题和桌面双向续聊。升级时若移动了设备包或更换运行时，重新执行桥接安装并在 App 中重新启用。详见设备包 `antigravity-sidecar/README.md`。

**仅新设备配对：** 用第 3 步邀请里的地址和码替换 `HUB_URL` 和 `PAIR_CODE`，或直接执行同机 `pair-local` 输出的配对命令。每台设备需要不同的码，10 分钟内使用一次。构建期间若过期，让用户再发 `/配对`，不用重新安装。不要使用同事的 Hub 或复制其他机器的 `node.json`。

```sh
node agenthub.mjs pair HUB_URL PAIR_CODE
node agenthub.mjs run
```

`pair` 只写入配置；`run` 才开始同步。已有配对且服务未运行时只执行 `run`。看到 `connected to hub` 后，报告设备名、平台、设备短 ID 和适配器，用飞书 `/设备` 或请首台 Agent 确认上线及会话数，再决定是否注册登录自启。

## 5. 设备端命令

以下命令在设备包目录执行。前台验证结束先按 `Ctrl+C`，经用户确认后执行 `node agenthub.mjs install` 和 `node agenthub.mjs status`，再从飞书或 Hub 命令行确认在线。每个系统账号只注册一个设备端。

| `node agenthub.mjs` 后接 | 用途 |
| --- | --- |
| `help`、`doctor`、`doctor --all` | 查看用法、检查已选适配器、只读检查全部适配器。发现结果不代表联网或登录成功 |
| `configure --adapters "codex,claude-code"` | 更新选择，重启设备端生效。已有 `AGENTHUB_ADAPTERS` 环境变量时它优先 |
| `configure --enable-feishu-exports` | 按需启用设备端文件导出目录，重启设备端后按 `FEISHU.md` 放置文件 |
| `configure --install-antigravity-sidecar` | 安装或更新本机 Antigravity App 桥接，仍需在 App 中启用 |
| `configure --uninstall-antigravity-sidecar` | 先在 App 中停用桥接，再移除本机 Sidecar；保留设备配对 |
| `pair HUB_URL PAIR_CODE`、`run` | 首次绑定、前台运行。不能把 `run` 当作后台服务管理命令 |
| `install`、`status` | 注册并立即启动登录任务、检查本机服务状态 |
| `stop`、`start` | 停止、启动已安装的设备端。重启依次执行这两条，没有单独的 `restart` |
| `uninstall` | 停止并取消登录自启，保留配对和安装目录 |
| `codex-writer NATIVE_THREAD_ID` | 查看原生 Codex 线程的本机写入占用情况，不发送消息 |

## 6. 在 Hub 配置一次飞书

1. 使用个人自建应用，在飞书开放平台启用机器人、私聊和长连接。按 `FEISHU.md` 配置消息权限，订阅 `im.message.receive_v1` 和卡片回调 `card.action.trigger`，发布到本人可用范围。不要共用他人的应用。
2. 二选一：已有可用 `lark-cli` 配置时，在 Hub 环境设置 `AGENTHUB_FEISHU_CLI_PROFILE` 和 `AGENTHUB_FEISHU_CLI_APP_ID`；SDK 模式设置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_OWNER_OPEN_ID`。Owner 必须是该应用对应的用户 Open ID。使用应用登记信息核对，不猜测，不在聊天粘贴密钥。完整 SDK 配置优先。
3. 把配置放在原 Hub 的环境中。按第 3 步使用环境文件时，追加到同一个文件，正常停止原进程后按原命令启动一次。不要重复启动监听器。SDK 日志 `long connection ready` 表示已连通，不等于已完成双向续聊。

| 发送位置 | 指令 | 效果 |
| --- | --- | --- |
| 私聊主界面 | `/帮助` 或 `/help` | 查看帮助 |
| 私聊主界面 | `/配对`、`/添加设备` 或 `/pair` | 获取转交给自己新设备 Agent 的安装邀请 |
| 私聊主界面 | `/设备` 或 `/devices` | 查看设备、在线状态、当前会话数、Agent 和项目；注意英文复数 |
| 私聊主界面 | `/昵称 办公室 Mac` 或 `/nickname 办公室 Mac` | 按平台、短 ID 和原名称选设备。重连后保留 |
| 私聊主界面 | `/恢复原名` 或 `/resetname` | 清除选中设备的昵称 |
| 私聊主界面 | `/最近`、`/会话`、`/recent`、`/sessions` | 可加空格和关键词，例如 `/最近 测试` |
| 私聊主界面 | `/打开` 或 `/open` | 不加参数选择最近会话，或加空格和 Hub 会话 ID 直达 |
| 私聊主界面 | `/项目` 或 `/projects` | 可加空格和目录关键词，选择已登记项目 |
| 私聊主界面 | `/新建`、`/new`、`/create` | 选择支持新建的项目，点击新建按钮，进入话题发第一条消息 |
| 根卡话题内 | 普通消息、附件、`/file report.pdf` | 继续该会话、发送附件或取回已导出文件。停止任务用卡片按钮 |

## 7. 验收和故障定位

1. **设备**：用 `devices` 或飞书 `/设备` 核对平台、在线状态、适配器和当前索引会话数。`online` 仅表示已连接，`sessionCount` 不是本轮同步进度，离线后也会保留。会话数为 0 时先等待初扫，再查运行账号、适配器和本地会话目录。
2. **飞书**：在主聊天发 `/devices`，选择设备、Agent、测试项目和非业务会话。没有卡片时核对应用所有者、长连接、事件权限和发布范围。按钮失效时重新发命令获取新卡片。
3. **双向**：在会话卡话题内发「只回复 HUB-TEST-OK」。核对本机原会话和同一飞书话题各收到一次答复，其他会话不受影响。未确认投递先查 `/最近`，不要直接重发。
4. **恢复**：后台装好后再次检查在线与续聊。若前台可写、后台只读，检查用户服务的 `PATH` 和 CLI 路径。未实际注销或重启时，不要宣称已验证登录自启。
5. **交付**：报告 Hub 所在机器和地址、各设备的适配器与在线状态、当前会话数、测试结果、启动方式及仍需用户操作的步骤。未配飞书可以交付命令行验收结果，但须明确飞书尚未验证。
