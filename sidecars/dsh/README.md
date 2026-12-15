# @harness-bridge/dsh-sidecar

DeepSeek Harness Desktop sidecar for Botmux `harness-bridge`.

Install the repository's `scripts/install.sh`; it adds this bundle to the
`desktop` DSH profile when DeepSeek Harness Desktop is present. The sidecar
starts with DSH Desktop, listens only on `127.0.0.1`, and writes its port and
random access token to `~/.dsh/harness-bridge-sidecar.json` (`0600`).

It exposes:

- `GET /health` — live/running session IDs owned by this Desktop process;
- `POST /send` — queues a prompt into the live `sessionController` and returns
  immediately;
- `GET /turn?requestId=...` — polls the turn state and latest reply;
- `POST /cancel` — cancels a queued/running turn by request id;
- completion callback to harness-bridge's `/internal/dsh-stop`.

All requests require the `x-harness-bridge-token` header. See
[docs/DETAIL.md](docs/DETAIL.md) for the wire format.
