# Agent Hub Antigravity Sidecar Bridge

[English setup guide](https://github.com/RaymondLuo0320/agent-hub/blob/main/docs/SETUP.en.md#antigravity) | **简体中文**

该 Sidecar 运行在 Antigravity 桌面端 App 内，仅通过本机回环 IPC（Windows 命名管道 / macOS & Linux 0600 Unix Socket）连接同一系统用户的 AgentHub Node，不监听公网端口、不接收 Hub 令牌，且启动时不会自动发送任何消息。

## 安装步骤

1. 更新 Hub 和设备端。使用运行 Antigravity 的系统账号，在稳定的设备包目录执行 `node agenthub.mjs doctor --all`。`appHistoryPresent` 和 `ideHistoryPresent` 分别表示发现 App、IDE 历史来源。若仅查历史，只需配置适配器并正常启动设备端。
2. `--adapters` 会替换列表。以下假设已启用 `codex,claude-code`，请按实际情况保留原有选择。需要桌面 App 续聊时再执行第二条。完整版用 `.\node.exe` 或 `./node` 替换 `node`：

   ```sh
   node agenthub.mjs configure --adapters "codex,claude-code,antigravity"
   node agenthub.mjs configure --install-antigravity-sidecar
   ```

3. 按设备包 README 配对并运行，已配对的设备只需重启原设备端。在 Antigravity App 的 **Automations** 启用 **Agent Hub: Antigravity Bridge**。`doctor` 中的 `sidecarConfigured` 只表示发现了配置，不能证明桥已在线。
4. 在飞书私聊发 `/最近`，选择已有 App 会话。没有项目路径的记录也可以从这里找。独立 IDE 和桥接离线的 App 会话只读。首版仅支持已有会话的文字续聊，不支持新建、停止、附件或切换模型。

## 排障与卸载

安装会将 `bridge.mjs` 和使用当前 Node.js 绝对路径的 `sidecar.json` 写入 `~/.gemini/config/sidecars/agenthub-bridge/`。升级时重新执行安装命令，并在 App 中停用后再启用。若使用自定义配置目录，macOS/Linux 上需让 Sidecar 与设备端使用相同的 `AGENTHUB_NODE_CONFIG_DIR`，或为两端指定同一个 `AGENTHUB_ANTIGRAVITY_BRIDGE_PIPE`。

要退回只读，在 App 停用桥接后执行 `node agenthub.mjs configure --uninstall-antigravity-sidecar`。不用删历史或重新配对。

## 真机复验

原分支实测环境为 Windows 11 x64、Antigravity App 2.43.0.0、Node.js 24.14.0。其他系统和 App 版本需另行验证。仅用非业务会话：

1. 桌面手动创建 A、B，在 A 约定一个测试词。切到 B 后，在飞书打开 A 并要求回复测试词。确认 A 的原生 ID 不变，新增一次输入、一次回复，飞书原话题收到一次回复；B 无变化、没有新会话。
2. 在桌面 A 再手动续聊，核对原话题。重启设备端，确认原话题仍能续聊、不重放旧消息。再试桌面取消、重复事件、桥接断开与重新启用。
3. `agentapi` 确认接收不等于模型完成。回执缺失或目标不匹配时，先核对 A 是否已有输入，不要自动重发。反馈系统版本、各端新增消息数和未验证项，不附业务消息或设备令牌。
