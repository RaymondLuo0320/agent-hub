---
name: agenthub-setup
description: 在 Windows、macOS、Linux 上安装或诊断个人 Agent Hub，邀请和配对新设备、检查同步、设置昵称、配置飞书机器人和登录自启，连接 Codex、Claude Code、DSH、Hermes 或 Antigravity，并验证原会话双向续聊。
---

# 个人 AgentHub

先读同目录的 [INSTALL.md](INSTALL.md)，按用户场景选择步骤。已有安装包时，使用含 `hub` 和 `agenthub-node-lite` 的目录。只有仓库源码时，在仓库根目录执行 `npm ci` 和 `npm run build:skills`，再进入 `dist/skills/agenthub-setup`。构建需要 Node.js 24.14+ 和 npm。只接入设备也可以直接使用已构建的设备端目录。用日常使用 Coding Agent 的系统账号操作。

## 选择部署方式

收到含 Hub 地址和配对码的邀请时，直接到「接入设备」，不要启动第二个 Hub 或飞书监听器。初次安装选一台常驻机器，先问是否跨设备。设置 `AGENTHUB_DATA` 到独立持久目录，升级时保留该目录。默认只监听 `127.0.0.1:8700`，跨设备请先按 INSTALL 第 3 步配置可达地址和令牌。整个配对和验收流程无需打开管理网页。

仅在 Hub 主机的 `hub` 子目录安装依赖并启动（跨设备改用 INSTALL 第 3 步的环境文件启动命令）：

```sh
npm ci --omit=dev
npm start
```

## 配置自己的飞书

不接飞书也可先用命令行接入设备。需要飞书时用自己的自建应用；尚无应用时先协助在飞书开放平台创建并启用机器人、私聊和长连接，订阅 `im.message.receive_v1` 与 `card.action.trigger`，配置发送消息、接收私聊和读取消息权限，发布到本人可用范围。使用本机已有 lark-cli profile 或先完成该应用的 CLI 配置。

在启动 Hub 的环境设置 `AGENTHUB_FEISHU_CLI_PROFILE` 和 `AGENTHUB_FEISHU_CLI_APP_ID`，从应用登记信息自动解析 Owner，不向用户索要 Open ID。若需要附件导入或撤回，使用 SDK：用已配置的 Bot 查询应用 Owner，设置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_OWNER_OPEN_ID`，增配文件资源权限和 `im.message.recalled_v1`。SDK 优先。不要在对话或日志中打印密钥。修改配置后安排重启，确认旧监听已退出。

## 首台 Agent 主动引导

完成首台安装及本机所需的设备接入后，主动问：「还有其他 Windows、Mac 或 Linux 电脑需要接入吗？我可以生成一段直接发给那台电脑上 Agent 的安装邀请。」用户已明确要加设备则直接继续。仅管理远端的 Hub 主机无需配对自己。

1. 在 `hub` 目录用与 Hub 相同的启动环境运行 `node server/src/manage.ts devices`，记下所有旧设备的完整 ID（含离线）。使用环境文件时，以下所有管理命令都在 `node` 后加 `--env-file="$HOME/.agenthub/hub.env"`。
2. 确认地址可从新设备访问。用户准备好后执行 `node server/src/manage.ts pair`，将输出作为一段可复制的私密邀请立即交给用户转发给自己的新设备 Agent。每台单独生成，10 分钟内一次有效。不要转发管理令牌、配置文件或数据库。也可让用户在机器人私聊主界面发 `/配对`、`/pair` 或 `/添加设备`。
3. **先让用户看到邀请，再等待**。用 `node server/src/manage.ts wait-new` 后接第 1 步所有旧 ID（空格分隔，原来无设备则不加参数），最多等 10 分钟。支持时后台等待，不能跨轮等待时在用户反馈后立即复查 `devices`。超时先看是否已配对但未运行，不能直接重新配对。
4. 按新设备名、平台和短 ID 核实目标，多台同时上线时逐一核对。初扫后再查 `devices`，报告 `online`、`adapters` 和当前 `sessionCount`；0 也如实报告，在线不等于同步完成。引导 `/昵称 新名字`，再问是否继续添加设备。

## 接入设备

在 `agenthub-node-lite` 子目录用 `node agenthub.mjs doctor --all` 和 `node agenthub.mjs status` 检查现有配对、全部支持的 Agent 和服务。根据 `agents` 的发现结果和用户选择接入，已有设备保留原适配器和配对，已在运行的不要再启动。同机首次配对由 Hub 主机执行 `node server/src/manage.ts pair-local`，将输出的配对命令在设备目录执行；异机则使用邀请里的实际地址和码。仅接入 Claude Code 的新设备示例：

```sh
node agenthub.mjs configure --adapters claude-code
node agenthub.mjs doctor
node agenthub.mjs pair HUB_URL DEVICE_PAIR_CODE
node agenthub.mjs run
```

看到 `connected to hub` 后报告设备名、平台、设备短 ID 和适配器，请首台 Agent 复查或用飞书 `/设备` 查看。已配置飞书时选择指定项目和非业务测试会话，在话题中发一条短消息并核对原会话回复和飞书回传。未验证的步骤明确列出。

设备端验证成功且用户同意登录自启后，先停止前台 Node，再用 `node agenthub.mjs install` 和 `node agenthub.mjs status` 注册并检查，再确认上线。此操作不安装 Hub 后台服务。更多设备配置见 `agenthub-node-lite/README.md`。

## Antigravity 桌面端

发现 `agents.antigravity` 时看 `appHistoryPresent` 和 `ideHistoryPresent` 的实际值，不要仅凭字段存在判断已安装。询问用户是只看历史还是要在 App 原会话续聊。保留已选适配器，追加 `antigravity`。仅查看历史无需安装 Sidecar，独立 IDE 仍只读。

豆包工作使用 `doubao-work`。保留原适配器。优先用官方 CLI，确认账号一致并说明会索引 CLI 可见的所有会话标题。通过 `configure --doubao-cli <doubao.exe 绝对路径>` 绑定，检查 `doctor --all` 中的 `accountMatches`。未配置 CLI 时使用 Windows 桌面模式，检查 `sessionsPresent`、`appRunning` 和 `bundled` 或 `compilerPresent`。桌面模式会占用前台窗口。使用独立测试会话核对上下文和回复。

需要续聊时按 INSTALL 第 4 步配置，提醒用户在 App 的 Automations 启用桥接。`sidecarConfigured` 仅说明已写入配置，不代表在线。用已有的非业务 App 会话验证飞书和桌面各收到一次回复、原 ID 不变；投递未确认先核对桌面，不重发、不另建会话。

## 给设备起昵称

在 AgentHub 机器人私聊主界面（不是会话话题）发送 `/昵称 办公室 Mac`，将示例换成想用的名字，再按平台、短 ID 和主机名选择目标设备。用 `/devices` 核对；要恢复最近上报的主机名，发送 `/恢复原名` 并选择设备。昵称保存在个人 Hub，重连后保留，Web 也会更新。若 `/help` 没有昵称命令，检查 Hub 版本，不需要重装设备端或重新配对。

## Codex 提示「已在另一个应用中打开」

先看 Codex Desktop 原会话：输入框已恢复就直接继续。只有仍提示占用且有“重试”按钮时，才在原应用释放后点它。

Orca 创建的原会话被 Codex Desktop 接管后，仍可在绑定它的飞书话题发言。设备端遇到写入冲突会查询桌面端是否已加载同一个本地线程，确认后只发一次。若提示未投递，先确认桌面端打开的是原线程；若结果未确认，先查原会话再决定是否重发。

需要排查时，在对应设备的 `agenthub-node-lite` 下执行 `node agenthub.mjs codex-writer NATIVE_THREAD_ID`，只传 Codex 原生线程 ID。`busy` 不能区分占用者，可能就是已恢复的桌面端；`free` 只表示此刻未检测到占用。`missing` 或 `unknown` 不能断言已释放。不要删锁、强停进程、自动创建分支或把黄页的 `release` 当作解锁。

## 交付

说明哪些设备在线、哪些操作只读，列出测试会话的双向验证结果、服务管理方式和未验证项。把飞书指令和故障处理入口交给用户。飞书详情见安装包同目录的 `FEISHU.md`，源码中为 `docs/FEISHU.md`。
