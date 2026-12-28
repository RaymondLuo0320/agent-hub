# Agent Hub

[English](README.md) | **简体中文**

**在飞书里，接着电脑上那场对话聊。**

比如，出门前让电脑上的 Codex 跑一轮测试。路上想起来还漏了个场景，就在手机飞书里打开那场对话，用语音转文字补一句：「再测一下断网重连，先别改代码。」回到电脑前，补充的要求和结果都在原来的会话里。

我做 Agent Hub 有两个很私人的理由。一个是飞书的语音转文字实在太好用了。另一个是，我通常知道自己想找哪个 Agent、接着做哪件事。我想直接跟它说，不想再花一轮对话让一个 Super Agent 猜我指的是哪个项目。

所以 Agent Hub 只做这件事：**一个飞书机器人连上自己的多台电脑，一个飞书话题对应一个原会话。** 你选设备、Agent、项目和会话，任务仍在原来的电脑上执行。日常操作全在飞书里，管理网页可选。

[快速开始](#快速开始) · [日常使用](#日常使用) · [飞书指令](#飞书指令) · [接入其他电脑](#接入其他电脑) · [手动安装](#手动安装) · [隐私与数据](#隐私与数据)

## 快速开始

准备一台经常开机的 Windows、macOS 或 Linux 电脑作为主机。主机可以就是你平时写代码的电脑，不必另外租服务器。你需要已经安装并登录的 Coding Agent，以及一个能创建或使用飞书自建应用的账号。

把下面这段话发给主机上能执行命令的 Coding Agent：

```text
请克隆 https://github.com/RaymondLuo0320/agent-hub.git，阅读 README.zh-CN.md、AGENTS.md 和
skills/agenthub-setup/SKILL.md，帮我安装个人 Agent Hub。
先检查是否已有服务和配对，已有的沿用。问我准备接哪些设备和 Agent，再开始配置。
带我创建自己的飞书机器人，密钥由我在本机填写。用一个测试会话验证飞书和电脑双向续聊。
最后告诉我怎么添加另一台电脑、怎么启动和停止服务，以及还有哪些步骤没验证。
```

需要你亲自做的是在[飞书开发者后台](https://open.feishu.cn/app)创建应用、启用机器人、配置权限和长连接、发布给自己。应用密钥只填在主机上。按[飞书配置指南](docs/FEISHU.md)逐项操作即可。想先不接飞书，直接[本机试用](#手动安装)也可以。

## 日常使用

我平时从 **`/设备`** 开始。

1. 在飞书里私聊自己的机器人，发 `/设备`，选一台在线电脑和它上面的 Agent，比如「办公室 Mac · Claude Code」。
2. 选项目，再点要继续的会话。支持新建的项目也可以点「在此设备和项目新建会话」。如果记得对话标题，直接发 `/最近 断网重连` 更快。
3. 点开会话卡片的**话题**，在话题里输入文字，或用飞书语音转文字后发送。第一次建议用无敏感内容的测试会话，发「只回复 HUB-TEST-OK」，核对电脑原会话和飞书话题各收到一次回复。
4. 要换任务，回到私聊主界面再选一个会话。之前的话题仍然指向原来的会话；回到旧话题，接着说就行。

**主聊天用来选会话，话题用来跟 Agent 说话。** 直接在主聊天发任务、引用卡片或者在群聊里发消息，都不会自动转给某个“当前 Agent”。

### 支持哪些 Agent

| Agent | 怎么用 | 注意事项 |
| --- | --- | --- |
| Codex | 选择已有会话或新建，在飞书和电脑间接续。在[话题卡片](docs/FEISHU.md#在原话题回答-codex)上回答问题和审批操作 | 桌面端持有会话时需要可用的本机桥接。桌面端独占的阻塞式请求仍需在桌面端处理 |
| Claude Code | 用已登录的本机 CLI 在原项目目录续聊或新建 | 先退出正在使用同一会话的终端，避免两端同时写入 |
| Antigravity | 打开已有桌面 App 会话，启用 [Sidecar](integration/antigravity-sidecar/README.md) 后可发文字 | 首版在 Windows App 验证。独立 IDE 或桥接离线时只读，暂不支持新建、停止、附件和切模型 |
| [豆包工作](agent/package/README.md#豆包工作windows-实验性) | 在 Web 或飞书查看和续聊已有会话 | Windows 实验性。官方 CLI 支持后台续聊，桌面模式需要前台窗口 |
| DSH | 接入本机连接插件，或使用支持 API Proxy 的 Linux 版本 | 未配置写入通道时只同步。见[设备端配置](agent/package/README.md#本机-agent) |
| Hermes | 在 Linux 上续聊可恢复的 CLI 会话，兼容的项目可新建 | 机器人、定时任务等来源及其他平台只读 |

能看到会话，不一定能发送消息。以设备在线状态和卡片显示的可用操作为准。只有支持的会话会显示停止按钮。

## 飞书指令

在**机器人私聊主界面**发送。方括号表示可选参数，不用输入括号。也可以把 `/设备`、`/最近`、`/新建` 和 `/配对` 配成机器人的快捷指令。

| 命令 | 其他写法 | 用途 |
| --- | --- | --- |
| `/设备` | `/devices` | 查看设备、在线状态、当前索引的会话数，选择 Agent 和项目 |
| `/最近 [关键词]` | `/recent`、`/sessions`、`/会话` | 按标题或项目目录找最近的会话 |
| `/打开 [会话ID]` | `/open` | 打开指定 Hub 会话，或从最近会话中选择 |
| `/项目 [关键词]` | `/projects` | 按项目目录筛选 |
| `/新建` | `/new`、`/create` | 选择设备和项目，新建后在卡片话题里发第一条消息 |
| `/配对` | `/pair`、`/添加设备` | 生成新设备安装邀请 |
| `/昵称 办公室 Mac` | `/nickname 办公室 Mac` | 输入昵称后选设备，不改变系统主机名或原话题绑定 |
| `/恢复原名` | `/resetname` | 选设备，恢复最近上报的主机名 |
| `/帮助` | `/help` | 查看常用入口 |

**在会话话题内**可以直接发消息。支持附件的会话可在 SDK 模式下接收文件。需要取回报告时，先[启用设备端导出](docs/FEISHU.md#在原话题收发文件)，让 Agent 将产物放进该会话的导出目录，再发 `/file report.pdf`。这个命令不能读取电脑上的任意路径。

## 接入其他电脑

每个人只需要一个 Hub 和一个飞书机器人。**每台有会话的电脑各跑一个设备端**，主机上也有会话就同样装一个。手机只需要飞书。

1. 让主机上的 Agent 确认其他电脑能通过可信局域网或 VPN 访问 Hub。默认的 `127.0.0.1` 仅供本机使用。跨机地址、令牌和持久目录见[安装指南第 3 步](skills/agenthub-setup/INSTALL.md)。
2. 私聊机器人发 `/配对`，或让主机 Agent 生成邀请。只把邀请正文发给**自己新电脑上的 Agent**。配对码一次有效，10 分钟过期；每台电脑单独取码。
3. 新电脑只安装设备端，不需要飞书密钥或 Hub 管理令牌。首次接入后发 `/设备` 核对平台、在线状态和会话数，再发 `/昵称 家里的电脑` 选中它。

## 可选的共享话题

同一个人的个人账号和公司账号可以使用 [跨组织双账号模式](docs/FEISHU.md#同一个人的跨组织双账号)。公司账号无需私聊机器人，可在专用群里确认加入，一起操作主账号选中的 Codex 会话。默认关闭。

SDK 模式可由主控创建一个[逐条审核的群话题](docs/FEISHU-SHARED.md)。默认关闭。群成员只可提问，主控决定提交给 Codex 的指令和向全群发布的文字。

## 手动安装

以下是全新安装、同机试用的最短路径。准备 Git、Node.js 24.14+ 和 npm，用运行本机 Agent 的同一系统账号操作。Windows PowerShell 不能执行 `npm` 时可换成 `npm.cmd`。已有部署请先读[升级与自启说明](agent/package/README.md)，不要重复启动或覆盖配对。

1. 获取源码并构建安装包：

   ```sh
   git clone https://github.com/RaymondLuo0320/agent-hub.git
   cd agent-hub
   npm ci
   npm run build:skills
   ```

   完整安装包在 `dist/skills/agenthub-setup`。已有构建目录时用 `npm run build:skills -- --out dist/next`，不要覆盖运行中的目录。

2. 在第一个终端启动 Hub。长期使用时，先把 `AGENTHUB_DATA` 设为独立的持久目录，升级时沿用。

   ```sh
   cd dist/skills/agenthub-setup/hub
   npm ci --omit=dev
   npm start
   ```

3. 在仓库根目录另开终端。以下以新接入 Codex 为例，Claude Code 用户将 `codex` 换成 `claude-code`。已有配对的设备跳过配置和取码，已运行的不要重复启动。

   ```sh
   cd dist/skills/agenthub-setup/agenthub-node-lite
   node agenthub.mjs doctor --all
   node agenthub.mjs configure --adapters codex
   node ../hub/server/src/manage.ts pair-local
   ```

4. 在设备端目录执行 `pair-local` 输出的整条 `node agenthub.mjs pair ...` 命令，再运行 `node agenthub.mjs run`。配对只保存身份，启动后才会同步。
5. 在 `hub` 目录另开终端，运行 `node server/src/manage.ts devices`。确认 `online` 为 `true`，`adapters` 包含刚选的 Agent，`sessionCount` 与本机会话大致相符。默认本机管理页在 `http://127.0.0.1:8700`。
6. 按[飞书配置指南](docs/FEISHU.md)接入机器人。若使用 `hub.env`，之后运行管理命令也要带相同环境文件，例如 `node --env-file="$HOME/.agenthub/hub.env" server/src/manage.ts devices`。

前台试用结束用 `Ctrl+C` 停止。要让设备端登录后自启，在设备包的稳定目录里执行 `node agenthub.mjs install`，再用 `node agenthub.mjs status` 检查。Windows 使用计划任务，macOS 使用 LaunchAgent，Linux 使用 systemd 用户服务。`install` 不会安装 Hub 服务，主机需要单独保持 Hub 运行。

## 隐私与数据

- 无需项目作者提供的中转服务，也无需给飞书开放公网回调地址。Hub 在你自己的机器上运行，会保存设备、会话索引、话题绑定等数据；设备端按需提供历史。同步到飞书的消息和附件会经过飞书，模型调用沿用你所选 Agent 的配置。
- 只接入你有权访问和同步的会话。默认回环配置只适合本机试用，跨设备请使用独立随机令牌和可信网络，不要把默认 HTTP 端口直接暴露到公网。机器人可用范围限本人，保管好配置、数据库和配对邀请。
- 话题里的指令可能实际改动原项目。撤回飞书消息不等于停止任务或撤销已执行的操作。收到“投递未确认”时，先查看原会话，再决定是否重发。

## 常见问题

**设备在线，为什么显示 0 个会话？** 等待首次扫描，检查 `node agenthub.mjs doctor --all` 的发现结果和实际启用的适配器。确认设备端和本机 Agent 用的是同一系统账号。`configure --adapters` 会替换整个列表，更改后重启设备端。

**机器人没有反应？** 在主聊天试 `/帮助`，检查应用发布范围、所有者 Open ID 和长连接。文字能用但按钮点不动，检查卡片交互回调，或重新发命令获取新卡片。

**升级需要重新配对吗？** 不需要。保留原 Hub 数据目录、配置和设备端配置目录，在新目录构建，停旧版再启动新版。不要同时启动两个使用相同设备身份的进程。

## 开发与反馈

在仓库根目录执行 `npm ci`、`npm test`，用 `npm run build:skills` 验证分发包。开发 Web 时可运行 `npm run build:web`、`npm run dev:server`，避免与已安装的 Hub 占用同一端口。

欢迎在 [Issues](https://github.com/RaymondLuo0320/agent-hub/issues) 反馈问题。请写明系统、Node.js 和 Agent 版本、出现问题的步骤、预期和实际结果。不要贴完整日志、聊天正文、密钥、配对码或包含私人项目路径的截图。
