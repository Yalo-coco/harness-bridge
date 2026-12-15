# Harness Bridge DSH 侧桥

该插件运行在 DeepSeek Harness Desktop 进程内，为 Botmux 的 `harness-bridge` 提供一个仅监听 `127.0.0.1` 的本地 HTTP 接口。整体交互与 Antigravity 的 push + Sidecar + Stop Hook 模式一致：bridge 只负责发起和拉取状态，真正的 prompt 由持有会话的 Desktop 进程执行。

它解决 DSH 的单写者限制：

- DSH 同一会话同一时间只允许一个写入者；
- 当一条会话已在 DSH Desktop 中打开时，外部 SDK 进程无法接管；
- 本插件使用 Desktop 自己的 `sessionController` 提交 prompt，并在会话事件中维护 turn 状态。
- bridge 发送 prompt 后轮询 turn 状态；插件同时会把最终结果回调到 `harness-bridge` 的 `/internal/dsh-stop`，因此 bridge 重启后仍可完成卡片收尾。

## 本地接口

端口和随机 token 写入 `~/.dsh/harness-bridge-sidecar.json`（权限 `0600`）。所有请求都必须携带 `x-harness-bridge-token` 请求头。

- `GET /health`：返回当前 Desktop 进程内可用的 live/running 会话 ID；
- `POST /send`：请求体 `{ "sessionId": "...", "text": "...", "requestId": optional, "callbackUrl": optional, "callbackToken": optional }`，prompt 被接受后立即返回 `{ "ok": true, "requestId": "..." }`；
- `GET /turn?requestId=...`：返回该 turn 的 `queued/running/done/error` 状态、最近回复文本、模型和错误；
- `POST /cancel`：请求体 `{ "requestId": "..." }`，取消排队/执行中的对应 turn；
- 完成回调：向 `callbackUrl` POST `{ "runId": "...", "sessionId": "...", "type": "done|error", "content": "...", "model": "...", "provider": "...", "error": {...} }`。

## 限制

- 只允许本机访问；
- 仅对已安装并启用该插件的 DSH profile 生效；
- 插件需要 DSH profile 重新加载后才会启动。
