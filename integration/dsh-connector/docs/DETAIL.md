# AgentHub 本机连接

在 `127.0.0.1:18700` 提供 `/connect`。该端口只接受来自本机 AgentHub 的 loopback 请求。插件从 `webServer.getOrigin()` 取得 DSH 当前 Web GUI 地址，通过官方 `webserver/entry-url` 事件（旧版为 `connection.authenticatedUrl()`）获取一次性 launch URL，再通过 `/connect` 交换为权限为 `none` 的 API cookie。响应同时返回 Web GUI origin 和 cookie，Desktop 重启或更换端口后不需要为 AgentHub 另行配置 GUI 地址。

插件仅在运行期间在内存中复用 API cookie，不额外写入凭据存储、项目文件或日志。AgentHub 遇到官方 API 返回未授权时会重新获取授权，但不会自动重发写入命令。插件不转发任意 RPC，也不接受远程网络连接。AgentHub 仍通过官方 `session/*` API 创建会话、排队消息、查询状态和取消任务。
