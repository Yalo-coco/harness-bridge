---
name: agy-bridge
description: Use when the user asks about bridging or continuing local Antigravity Desktop App conversations from Feishu via /agy commands.
---

# Antigravity Bridge (`agy-bridge`)

This Botmux plugin bridges local Antigravity Desktop App conversations directly into Feishu:

- `/agy list [n] [keyword]`: List recent local Antigravity Desktop App conversations as an interactive Card 2.0 with one-click attach buttons.
- `/agy use <num|id-prefix>`: Attach the current Feishu chat/thread to a local Antigravity conversation.
- Once attached, normal messages in that Feishu chat/thread are seamlessly forwarded to the bound Antigravity Desktop App conversation via the `botmux-agy-bridge` Sidecar (`agentapi send-message`), and completed turns are automatically pushed back as Card 2.0 replies via Antigravity `Stop` Hook + poller fallback.
- `/agy send <text>`: Explicitly send a message to the bound conversation.
- `/agy status`: Show current binding and Sidecar health.
- `/agy detach`: Disconnect and return the Feishu chat/thread to normal Bot conversation.
