# Agent Hub setup guide

**English** | 简体中文：[安装与配对](../skills/agenthub-setup/INSTALL.md) · [飞书配置](FEISHU.md)

Start with the [build steps](../README.md#manual-setup). The commands below run from either `hub/` on the host or `agenthub-node-lite/` on a device. Both directories are under `dist/skills/agenthub-setup/` in a default build. A single computer can run both.

| Goal | Start here |
| --- | --- |
| Try a single computer without Feishu | [Local trial](../README.md#manual-setup) |
| Keep the Hub running or reach it from another computer | [Network and storage](#network-and-storage) |
| Set up the bot once on the host | [Connect Feishu](#connect-feishu) |
| Join an existing Hub | [Pair a device](#pair-a-device) |
| Update an existing installation | [Upgrades](#upgrades) |

## Network and storage

On the host, run `npm ci --omit=dev` in `hub/` once. Install dependencies on the target OS because SQLite uses a native module. Keep configuration and data outside the checkout. Create `~/.agenthub/hub.env` (`$HOME\.agenthub\hub.env` on Windows) in a private editor. Replace every placeholder before starting the Hub:

```dotenv
AGENTHUB_HOST=<host IP reachable over your LAN or VPN>
AGENTHUB_PORT=8700
AGENTHUB_USER_TOKEN=<unique random secret of at least 32 characters>
AGENTHUB_DATA=<absolute path to a persistent data directory>
```

For a local-only installation use `127.0.0.1`. Use an absolute path, not `~`, inside the file. If you've already paired a device during a trial, **keep the existing data directory** or stop the Hub and migrate the entire directory first. The trial default is `hub/server/data`. Starting with an empty directory will make the device list appear empty.

From `hub/`, start the Hub and leave it running:

```sh
node --env-file="$HOME/.agenthub/hub.env" server/src/index.ts
```

In a second terminal in `hub/`, check the host:

```sh
node --env-file="$HOME/.agenthub/hub.env" server/src/manage.ts devices
```

`[]` is normal before the first pairing. For HTTP 401, check that both commands use the same configuration. Keep the admin token on the host.

Invitations normally use the concrete address and port above. With a wildcard listener or a reverse proxy, set `AGENTHUB_PUBLIC_URL` to the origin devices should use, for example `https://hub.example.com`. This changes invitations, not the listening address. Forward both HTTP and WebSocket traffic. Keep any address already used by paired clients reachable. Don't expose the default HTTP service directly to the internet.

## Connect Feishu

These instructions use the Feishu developer console. Set up one app per personal Hub, not one per device. The bot handles direct messages from its configured owner. Your Feishu client and tenant must support replies in threads.

1. In the [developer console](https://open.feishu.cn/app), create a custom app and add the bot capability. Find the **App ID** and **App Secret** under credentials. Keep the secret on the Hub host.
2. Look up **your own Open ID for this app**. In the API Explorer, select this app, choose an endpoint with a `user_id_type` option, select `open_id`, then use the Open ID picker to select yourself. Don't reuse an ID from another app. [Feishu's Open ID guide](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
3. Grant `im:message:send_as_bot` to send messages and `im:message.p2p_msg:readonly` to receive direct messages. Add `im:resource` for attachments and `im:message.reactions:write_only` for progress reactions as needed.
4. Add the following to the host's `hub.env`. Keep the existing network, data, and token settings. Replace the placeholders locally, not in a chat.

   ```dotenv
   FEISHU_APP_ID=<app ID starting with cli_>
   FEISHU_APP_SECRET=<app secret>
   FEISHU_OWNER_OPEN_ID=<your Open ID starting with ou_>
   ```

5. Stop the existing Hub and restart it with the [environment file command](#network-and-storage). For SDK mode, look for `long connection ready`. Keep it running while you configure the app.
6. Under **Events and callbacks**, select the long connection option for both events and callbacks. Subscribe to `im.message.receive_v1` and add the `card.action.trigger` callback. Optionally subscribe to `im.message.recalled_v1` for recall notifications. No public callback URL is needed.
7. Create and publish an app version with availability limited to yourself. Wait for any required approval. Send `/help` to the bot, then `/devices`. If you haven't connected a computer yet, [pair one](#pair-a-device). Verify a round trip in a [test thread](../README.md#everyday-use).

If text works but buttons don't, check that you published the **callback**, not just the message event. Selection buttons expire after 30 minutes. Send `/recent` to get a new menu. A live SDK connection alone doesn't verify delivery.

### Using an existing CLI profile

If the host already uses `lark-cli`, you can set `AGENTHUB_FEISHU_CLI_PROFILE` and `AGENTHUB_FEISHU_CLI_APP_ID` instead of the SDK credentials. The Hub must be able to find `lark-cli` under the account that owns the profile. Grant `im:message:readonly` for CLI card callbacks. The Hub checks the registered app owner; it does not assign ownership to the first sender.

Complete SDK credentials take precedence. `FEISHU_TENANT_KEY` requires SDK mode. Don't run a second listener for the same app. CLI mode supports text and configured file exports, but not incoming attachments or recall handling.

## Pair a device

**On the host:** For a second computer, use `/pair` in Feishu or run this in `hub/`:

```sh
node --env-file="$HOME/.agenthub/hub.env" server/src/manage.ts pair
```

The invitation includes the Hub address and a code good for one use within 10 minutes. Share it only with your own device. For a client on the host itself, replace `pair` with `pair-local` and use the printed command locally. If the Hub was started with defaults and no environment file, omit `--env-file`.

**On the target computer:** Copy the entire `agenthub-node-lite/` directory, including `node_modules`, to a permanent location. It requires Node.js 24.14 or later. Use the same OS account as your coding agent. You don't need another Hub or a copy of anyone else's `node.json`.

```sh
node agenthub.mjs doctor --all
node agenthub.mjs status
```

`agents` lists what the client discovered. `adapters.names` lists what it will actually use. If `pairingFilePresent` is true, check the existing connection first. Don't pair again or start a second copy. If you use a custom `--config-dir`, specify the same directory on every client command.

For a **new** device, choose adapters and replace `HUB_URL` and `PAIR_CODE` with the values from your invitation:

```sh
node agenthub.mjs configure --adapters "codex,claude-code"
node agenthub.mjs pair HUB_URL PAIR_CODE
node agenthub.mjs run
```

`--adapters` replaces the list. Keep every adapter you still want enabled. `AGENTHUB_ADAPTERS` in the service environment takes precedence. Pairing saves the identity; `run` starts synchronization. Check `/devices` for the correct platform, adapters, and indexed session count. A count can remain visible when a device is offline.

### Adapter notes

- **Codex (`codex`):** Use an available CLI or a connected desktop bridge. If a session is busy, wait for the current turn to finish. `node agenthub.mjs codex-writer NATIVE_THREAD_ID` checks local write ownership without sending a message. Don't delete locks or create a fork to resolve a temporary conflict.
- **Claude Code (`claude-code`):** Sign in to the CLI and keep the original project directory available. Exit the local session before writing from Feishu. Wait for the turn to finish, then use `claude --resume` in that directory to return to it.
- **Hermes (`hermes`):** Use a signed-in Linux CLI with a resumable session and a real working directory. Set `AGENTHUB_HERMES_BIN` to the executable's absolute path for a custom install. Stop writing in the local terminal before continuing in Feishu.

### Doubao Work

Add `doubao-work` to the existing adapter list and update the Hub and device package. Keep the same pairing. For background delivery, sign in to the [official Doubao CLI](https://www.npmjs.com/package/@bytedance/doubao-cli) with the same identity. Run `node agenthub.mjs configure --doubao-cli "C:\Tools\Doubao\doubao.exe"` with the actual executable path. Verify `accountMatches` in `doctor --all` and restart the device. The CLI indexes all visible titles, including personal chats. It exports history on demand and resumes the exact ID using stdin. The CLI working directory is `doubao-work` under the device configuration directory. A CLI error never triggers desktop delivery.

For desktop mode, leave the CLI unconfigured or run `node agenthub.mjs configure --doubao-cli off` and restart. In the Chinese Windows client, start a test conversation in **本地电脑** (local computer) mode. Run `node agenthub.mjs doctor --all` to check for the task directory, running app, and .NET Framework compiler.

The device client reads the main agent's local assignments and final text responses. Tool activity and subagent logs are omitted. History can be incomplete. The first prompt supplies the Hub title. Sending text uses Windows UI Automation and takes focus. Leave the desktop unlocked and the target session open or visible in the sidebar. If Windows blocks activation, bring Doubao Work to the front or minimize it and try again. Clear any drafts yourself before sending. Check the original conversation after an uncertain delivery. Remote creation, stopping, model selection, attachments, and cloud-only tasks are unsupported.

### Antigravity

Select the `antigravity` adapter. History can be read without the bridge. For desktop app text replies, run `node agenthub.mjs configure --install-antigravity-sidecar` in the client directory. Restart the device client and enable **Agent Hub: Antigravity Bridge** in the app's **Automations**. `sidecarConfigured` only confirms that the configuration exists. Open an existing app session via `/recent` and verify it isn't marked `只读` (read-only).

If you move the package or change the Node.js executable, repeat the Sidecar installation and re-enable it in the app. To remove it, disable the automation first, then run `node agenthub.mjs configure --uninstall-antigravity-sidecar`. This keeps the device pairing.

### DSH

Select `dsh`. For desktop use, load the bundled `dsh-connector/` through DSH's local plugin installer, enable it, and run `node agenthub.mjs configure --dsh-bridge http://127.0.0.1:18700`. On Linux installations that already provide `dsh-host-apiproxy`, use `node agenthub.mjs configure --dsh-apiproxy http://127.0.0.1:3080` instead. Substitute the actual local port. Restart the client. These commands configure a connection; they don't install the plugin.

## Start at login

After a successful foreground test, stop that client with `Ctrl+C`. From its permanent directory run `node agenthub.mjs install`, then `node agenthub.mjs status` and check `/devices`.

| OS | Service | Expected status |
| --- | --- | --- |
| Windows | Current user's scheduled task. Treat WSL as Linux. | `Running` |
| macOS | `com.agenthub.node` LaunchAgent in the logged-in desktop account | `running` |
| Linux | `agenthub-node.service` under `systemctl --user` | `active` |

Use `node agenthub.mjs stop` and `node agenthub.mjs start` to restart. `node agenthub.mjs uninstall` removes auto-start without deleting pairing data. If a background client becomes read-only, check the service account, `PATH`, and CLI locations.

This installs **only the device client**. Run the Hub separately with your usual service manager, keeping the same account, working directory, absolute Node.js path, and `hub.env`.

## File transfers

With SDK mode and resource permissions, send a file in a writable session thread. Supported clients save incoming files under the project's `.agenthub/inbox/`. Voice attachments are files, not automatic transcription. Use Feishu voice typing for dictated prompts.

For exports, run `node agenthub.mjs configure --enable-feishu-exports` on the device and restart the client. Alternatively set `AGENTHUB_FEISHU_EXPORT_DIR` to a dedicated absolute directory. Don't use your entire workspace as the export directory.

Ask the agent to place `report.pdf` in `<export directory>/<agent>/<native session ID>/`, then send `/file report.pdf` in that same thread. For Hermes, request the output with the incoming attachment and use the turn-specific directory supplied in the prompt. Retrieve it after that turn finishes and before starting the next one. Files remain on the device until you remove them.

## Upgrades

1. Build into a new directory, for example `npm run build:skills -- --out dist/next`. Keep the previous package, device configuration, `hub.env`, and a backup of the Hub data.
2. Install the new Hub's dependencies on the host. Stop the old Hub before starting its replacement with the original environment and persistent data directory.
3. For each installed client, run `node agenthub.mjs stop` in the old package, then `node agenthub.mjs doctor` and `node agenthub.mjs install` in the new one with the same configuration directory. For foreground use, stop the old process and run the new client instead.
4. Confirm the same device identities, adapters, and existing threads with `/devices` and a test reply. If a device client needs to be rolled back, stop the new one and reinstall the old one with the original configuration. Don't generate another pairing code.

[Back to Agent Hub](../README.md) · [Feishu command reference](../README.md#feishu-commands)
