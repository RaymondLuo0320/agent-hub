# Agent Hub

**English** | [简体中文](README.zh-CN.md)

**Pick up your coding session in Feishu, right where you left off.**

Say you ask Codex to run some tests before you leave the house. Halfway down the street, you remember a missing case. You open the conversation in Feishu on your phone and dictate: “Test what happens when the network reconnects, too. Don't change the code yet.” When you get back to your desk, your message and the results are in the original session.

I built Agent Hub for two reasons. I love Feishu's voice typing. And when I have a follow-up, I usually know exactly which agent and project I mean. I'd rather talk to that agent directly than explain the context to another bot and have it decide where to send my message.

**One Feishu bot connects your computers. Each thread maps to one original session.** You choose the device, agent, project, and session. The work stays on the computer where it started. You can do all of this from Feishu without opening the optional web dashboard.

[Quick start](#quick-start) · [Everyday use](#everyday-use) · [Commands](#feishu-commands) · [Add a computer](#add-another-computer) · [Manual setup](#manual-setup) · [Privacy](#privacy-and-data)

## Quick start

Choose a Windows, macOS, or Linux computer that usually stays on. Your everyday development machine works fine. You don't need to rent a server. You'll need a coding agent that's already installed and signed in, plus access to a Feishu custom app with a bot.

Give this prompt to a coding agent that can run commands on the host:

```text
Clone https://github.com/RaymondLuo0320/agent-hub.git and help me set up a personal Agent Hub.
Read README.md, docs/SETUP.en.md, AGENTS.md and skills/agenthub-setup/SKILL.md.
Check for existing services and pairings first. Reuse them if present.
Ask which computers and agents I want to connect before changing configuration.
Walk me through setting up my Feishu bot. I'll enter secrets locally.
Verify that messages go both ways in one test session, then explain how to add a
computer, start and stop the services, and what you haven't verified. Reply in English.
```

You'll need to create the app in the [Feishu developer console](https://open.feishu.cn/app), enable its bot, configure permissions and events, and publish it to yourself. Follow the [Feishu setup guide](docs/SETUP.en.md#connect-feishu). To try the Hub locally first, skip to [manual setup](#manual-setup).

> The bot accepts English and Chinese commands. Its cards and some setup messages are in Chinese. The examples below include the labels you'll see in Feishu.

## Everyday use

I usually start with **`/devices`**.

1. Send `/devices` in a direct message to your bot. Choose an online computer and an agent, for example **Office Mac · Claude Code**.
2. Pick a project and an existing session. To start a new one, look for `在此设备和项目新建会话` (new session on this device and project). If you remember the title, try `/recent reconnect` instead.
3. Open the **thread on the session card**. Type a message or use Feishu's voice typing. For a first test, use a session with no sensitive data and send “Reply only with HUB-TEST-OK.” Check that the reply appears once in the original session and once in the Feishu thread.
4. To switch tasks, go back to the main chat and open another session. Returning to an older thread takes you back to the session you originally picked.

**Use the main chat to choose a session. Use the thread to talk to the agent.** Sending a task in the main chat, quoting a card there, or posting in a group won't forward it to a “current” agent.

### Supported agents

| Agent | What you can do | What to check |
| --- | --- | --- |
| Codex | Open or create sessions and continue between Feishu and your computer. | If the desktop app holds the session, you need its local bridge. Wait for the current task to finish before retrying. You don't need to fork the conversation. |
| Claude Code | Resume or create a session in its project directory using the local CLI. | Sign in first and exit any terminal writing to the same session. |
| Antigravity | Send text to existing desktop app sessions with the [Sidecar](docs/SETUP.en.md#antigravity). | Tested on Windows. The standalone IDE and sessions with an offline bridge are read-only. No creation, stop, attachments, or model switching yet. |
| [Doubao Work](docs/SETUP.en.md#doubao-work) | Browse and continue existing conversations from the Web or Feishu. | Experimental on Windows. The official CLI runs in the background. Desktop mode needs an unlocked foreground window. |
| DSH | Connect the [local plugin or Linux API proxy](docs/SETUP.en.md#dsh). | Without a write connection, you can only view sessions. |
| Hermes | Resume eligible Linux CLI sessions and create sessions in compatible projects. | Other platforms, bots, and scheduled tasks are read-only. |

An indexed session isn't necessarily writable. Check the device status and look for `只读` (read-only). The stop button appears only for sessions that support it.

### Answer Codex in a thread

When Codex asks a question, choose an option or enter an answer on the card in the same Feishu thread. For a set of questions, the card submits your answers together after the last one. You can also approve or decline an operation. Approvals apply to a single operation or to the current turn for extra permissions.

Update both the Hub and the Node running Codex. Agent Hub can answer requests on its own Codex connection and forward new asynchronous questions from a bridged desktop session. Handle blocking prompts owned by Codex Desktop in the desktop app.

## Feishu commands

Send these in the **main chat with the bot**. Brackets indicate optional arguments; don't type the brackets. For quick access, add `/devices`, `/recent`, `/new`, and `/pair` to your bot's shortcuts.

| Command | Aliases | What it does |
| --- | --- | --- |
| `/devices` | `/设备` | List devices, connection status, and indexed session counts. Pick an agent and project. |
| `/recent [keyword]` | `/sessions`, `/最近`, `/会话` | Search recent sessions by title or project path. |
| `/open [session ID]` | `/打开` | Open a Hub session by ID or choose from recent sessions. |
| `/projects [keyword]` | `/项目` | Filter projects by directory. |
| `/new` | `/create`, `/新建` | Choose a project and device. Send the first message in the new thread. |
| `/pair` | `/配对`, `/添加设备` | Generate a single-use invitation for another computer. |
| `/nickname Office Mac` | `/昵称 Office Mac` | Choose the device to rename. This doesn't change its hostname or thread bindings. |
| `/resetname` | `/恢复原名` | Restore the device's last reported hostname. |
| `/help` | `/帮助` | Show the main commands. |

**Inside a session thread**, send your prompt directly. In SDK mode, supported sessions also accept attachments. To get a report back, [enable exports](docs/SETUP.en.md#file-transfers), ask the agent to put it in the session's export directory, then send `/file report.pdf`. This command can't fetch arbitrary paths.

## Add another computer

You need one Hub, one Feishu bot, and **one device client on each computer that runs your agents**, including the Hub host if you want its sessions too. Your phone only needs Feishu.

1. Make sure the new computer can reach the Hub over a trusted LAN or VPN. The default `127.0.0.1` only works on the same computer. See [network and storage settings](docs/SETUP.en.md#network-and-storage).
2. Send `/pair` in the bot's main chat or ask the agent on the host to generate an invitation. Forward the invitation privately to **your agent on the new computer**. Each code works once and expires in 10 minutes.
3. Install only the device client there. It needs neither the Feishu secret nor the Hub admin token. Send `/devices` to check the platform, connection, and session count. Try `/nickname Home PC` and pick the new device.

## Manual setup

These steps are for a fresh, single-computer trial. Use Git, Node.js 24.14 or later, and npm under the same OS account as your agent. In Windows PowerShell, use `npm.cmd` if `npm` is blocked. For an existing deployment, see [upgrades](docs/SETUP.en.md#upgrades) instead.

1. Clone and build:

   ```sh
   git clone https://github.com/RaymondLuo0320/agent-hub.git
   cd agent-hub
   npm ci
   npm run build:skills
   ```

   The installer is in `dist/skills/agenthub-setup`. If that directory exists, choose a new destination with `npm run build:skills -- --out dist/next`. Never overwrite a running installation.

2. Start the Hub in the first terminal. For a permanent installation, [configure persistent storage](docs/SETUP.en.md#network-and-storage) before starting it.

   ```sh
   cd dist/skills/agenthub-setup/hub
   npm ci --omit=dev
   npm start
   ```

3. Open a second terminal at the repository root. This example connects Codex. For Claude Code, replace `codex` with `claude-code`.

   ```sh
   cd dist/skills/agenthub-setup/agenthub-node-lite
   node agenthub.mjs doctor --all
   node agenthub.mjs configure --adapters codex
   node ../hub/server/src/manage.ts pair-local
   ```

4. In the same device client directory, run the complete `node agenthub.mjs pair ...` command printed by `pair-local`, then run `node agenthub.mjs run`. Pairing saves the device identity. Sync starts when the client runs.
5. In another terminal in `hub/`, run `node server/src/manage.ts devices`. Check that `online` is `true`, `adapters` contains your agent, and `sessionCount` looks right after the first scan. The optional dashboard is at `http://127.0.0.1:8700`.
6. [Connect Feishu](docs/SETUP.en.md#connect-feishu). If you use `hub.env`, pass it to management commands too: `node --env-file="$HOME/.agenthub/hub.env" server/src/manage.ts devices`.

Stop foreground processes with `Ctrl+C`. To start the device client at login, stop the foreground client first, then run `node agenthub.mjs install` from a permanent location and check `node agenthub.mjs status`. This sets up a Windows scheduled task, a macOS LaunchAgent, or a Linux systemd user service. **The Hub runs separately.**

## Privacy and data

- The Hub runs on your own computer. No relay operated by the project author or public Feishu callback URL is required. The Hub stores device records, session indexes, and thread bindings. Clients supply history on demand. Synced messages and attachments pass through Feishu. Model requests still use your agent's configuration.
- Connect only sessions you're allowed to share. Use a private network and a unique random token for multiple devices. Don't expose the default HTTP port to the public internet. Restrict the bot to yourself and protect your configuration, database, and pairing invitations.
- Thread messages can change real project files. Recalling a Feishu message doesn't undo work or guarantee that a task stopped. If delivery is uncertain, check the original session before resending.

## Troubleshooting

**Online but no sessions?** Wait for the first scan. Compare `node agenthub.mjs doctor --all` with the enabled adapters and check the OS account. `configure --adapters` replaces the entire list. Restart the client after changes.

**No response from the bot?** Try `/help` in the main chat. Check the app's availability, owner Open ID, and long connection. If text works but buttons don't, check the card callback and request a fresh card.

**Do upgrades require pairing again?** No. Keep the Hub data and both configuration directories. Build in a new location and stop the old processes before starting the new ones. Never run two clients with the same identity.

## Development and feedback

Run `npm ci`, `npm test`, and `npm run build:skills` from the repository root. For web development, run `npm run build:web` and `npm run dev:server` without another Hub on the same port.

When [reporting an issue](https://github.com/RaymondLuo0320/agent-hub/issues), include OS, Node.js and agent versions, steps to reproduce, and expected and actual results. Leave out full logs, conversation text, credentials, pairing codes, and screenshots showing private paths.
