---
name: harness-bridge
description: Use when the user asks about bridging or continuing local Antigravity, Codex, or DeepSeek Harness sessions from Feishu via the unified /hb command.
---

# Harness Bridge (`harness-bridge`)

Unified Botmux plugin that bridges local AI Harnesses (**Antigravity Desktop App**, **Codex**, and **DeepSeek Harness**) directly into Feishu with a single `/hb` command:

- Automatically selects the default Harness driver based on the Bot's `cliId` in `~/.botmux/bots.json` (`antigravity`, `codex`, `dsh`).
- `/hb list [n]` (or `/hb list [all|agy|codex|dsh] [n] [keyword]`): Lists recent local sessions as an interactive Card 2.0 with top driver filter pills and one-click attach buttons.
- Once attached, normal messages in that Feishu thread/chat (or card inline input) are forwarded straight to the bound local session, with one-card-per-turn in-place PATCH updates (including rolling tool-call/reasoning execution steps) and automatic freezing of older cards. Attaching to an already-running session automatically live-watches its execution progress.
- `/hb history [page]` (or the `📜 历史多轮` card button): Paginated multi-turn history viewer across AGY, Codex, and DSH.
- `/hb status` / `/hb send <text>` / `/hb detach`: Inspect driver status, send explicit prompts, or disconnect back to normal Bot conversation.
- Codex live sessions: detects active Desktop App / TUI writer locks (`flock`) and rollout run state, routing open sessions via official `codex queue` without closing Codex Desktop App.
- DSH Desktop live sessions: install `@harness-bridge/dsh-sidecar` (done by `scripts/install.sh`) to let Feishu continue a session while it is open in DeepSeek Harness Desktop; sessions owned by other processes remain read-only and are marked `🔒 占用中`.
