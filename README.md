# harness-bridge

把本机 AI Harness（当前支持 **Antigravity Desktop App**）正在运行的活跃会话，直接桥接到飞书（Lark）的 **Botmux Plugin**。

> 离开工位、去开会或在通勤路上，打开飞书给你的 Botmux 机器人发一句 `/agy list 5`，卡片里点一下「续接」，就能直接续聊电脑上 Antigravity 桌面端正在跑的**原活会话**——不另起失忆副本、不消耗 Botmux 原模型额度、任务完成后自动把结果推回飞书话题。

---

## 核心特性

- **原活会话续接**：通过 Antigravity 官方 Sidecar + `agentapi send-message` 直连本机正在运行的桌面端会话，上下文、工作目录、模型和桌面 UI 实时同步。
- **卡片一键选会话**：飞书发送 `/agy list [n] [关键词]` 返回 Card 2.0 列表（持久化稳定编号 `#1/#2` 防串线），支持原地翻页、刷新与一键「续接」。
- **话题内直接发消息无缝续聊**：绑定后，通过 Botmux `prompt.submit` 同步闸直接拦截当前话题/单聊的普通消息转发给本机原会话（不触发 Botmux 原 CLI 会话），也支持在最新回复卡片内嵌输入框直接提交。
- **一轮一卡 + 原地更新 + 自动冻结旧卡**：
  - 每轮发消息立刻在话题生成 1 张「🔵 处理中」卡片并回显 **`💬 你的提问`**；
  - 任务中途过渡状态全部原地 `PATCH` 更新这张卡，不刷屏；
  - 跑完最终结论后同一张卡原地翻蓝为完整回复卡（支持长文折叠、安全分卡与代码围栏自动闭合）；
  - 新一轮发起时自动冻结上一张卡（移除旧输入框与按钮、长回复自动折叠），全话题仅最新卡片可操作。
- **多话题独立隔离**：在单聊话题模式或群话题里，可以同时开多个话题分别续接不同的 Antigravity 会话，互不干扰，随时 `/agy detach` 切回正常 Bot 对话。

---

## 工作原理

```text
飞书话题 / 单聊
   │
   ├─ /agy list / use / status / detach ──▶ Botmux Plugin Commands ──┐
   ├─ 卡片按钮 & 表单提交 ────────────────▶ Botmux Plugin CardActions ├─▶ agy-bridge Host Service (127.0.0.1:9361)
   └─ 已绑定话题普通消息 ─────────────────▶ Botmux prompt.submit 闸 ──┘         │
                                                                                │ 1. 回环 Bearer Token 鉴权
                                                                                ▼
                                                          Antigravity Sidecar (127.0.0.1:19471)
                                                          - ConversationService (实时列表/状态)
                                                          - agentapi send-message (唤醒并续聊原活会话)
                                                                                │
                                                                                ▼
                                                            本机 Antigravity Desktop App
                                                                                │
   飞书话题 Card 2.0 原地 PATCH 更新 ◀── lark-cli (--as bot) ◀── agy-bridge ◀──┘
                                                       (Antigravity Stop Hook + 轮询兜底)
```

---

## 目录结构

```text
harness-bridge/
├── README.md
├── scripts/
│   ├── install.sh                 # Botmux 用户一键安装脚本
│   └── uninstall.sh               # 一键卸载/回滚脚本
├── sidecar/
│   └── botmux-agy-bridge/         # Antigravity Desktop App 官方 Sidecar
│       ├── sidecar.json
│       └── server.mjs
└── plugins/
    └── agy-bridge/                # 标准 Botmux Plugin（命令/卡片回调/Host Service/Dashboard/CLI）
```

---

## 前置条件（Botmux 用户）

安装前请确认本机已满足：

1. **已安装并运行 Botmux**（建议 `v3.60+`，已有可用的飞书机器人且已开启卡片回调 `card.action.trigger`）。
2. **已安装并运行 Antigravity Desktop App**（桌面端 2.0）。
3. **Node.js 22+**、`npm`、`python3`、`sqlite3` 在 `PATH` 中。
4. **已安装并配置好 `lark-cli`**（用于由你的 Bot 主动推送和原地更新 Card 2.0 回复卡片）：
   - 如果 `lark-cli` 默认 profile 对应的就是你的 Botmux 飞书应用，无需额外参数；
   - 如果你给 Botmux 机器人配了单独的 profile（例如 `--profile mybot`），安装时传 `--lark-profile mybot` 即可。

---

## 快速安装（以 Botmux 用户为例）

### 方式一：一键脚本安装（推荐）

```bash
# 1. 拉取仓库
git clone <你的仓库地址>/harness-bridge.git
cd harness-bridge

# 2. 一键安装（单机器人 + 默认 lark-cli profile 可直接无参运行）
./scripts/install.sh
```

如果你的 Botmux 上挂了多个机器人，或者 `lark-cli` 使用了自定义 profile，建议显式指定 `--bot`（你的机器人 `appId`）和 `--lark-profile`：

```bash
./scripts/install.sh --bot cli_xxxxxxxxxxxx --lark-profile mybot
```

> 开发者若希望修改源码后通过重新 `npm run build` 热同步，可追加 `--link` 参数。

脚本会自动完成以下 5 件事（修改前自动备份原有配置，不会覆盖你已有的 Hook 或 Sidecar）：
1. 在 `plugins/agy-bridge` 执行 `npm ci && npm test` 构建并校验插件包；
2. 安装、启用插件并启动 `agy-bridge` 常驻 Host Service（`mode=auto`，端口 `9361`）；
3. 将 `sidecar/botmux-agy-bridge` 安装到 `~/.gemini/config/sidecars/botmux-agy-bridge/` 并在 `~/.gemini/config/config.json` 启用（Antigravity 桌面端会自动热加载，监听 `127.0.0.1:19471`）；
4. 合并写入 Antigravity `Stop` Hook（`~/.gemini/config/hooks.json`）与 Botmux `prompt.submit` 同步闸（`~/.botmux/data/hooks.json`）；
5. 输出健康检查结果，确认两个本地服务均为 `"ok": true`。

> **生效说明**：安装完成后**无需重启 Botmux、无需新开飞书会话**，下一条消息立即生效。

---

### 方式二：手动分步安装（了解每一步做了什么）

<details>
<summary>展开查看手动步骤</summary>

1. **构建并安装 Botmux 插件**
   ```bash
   cd plugins/agy-bridge
   npm ci && npm test
   botmux plugin install .
   botmux plugin enable agy-bridge
   botmux plugin service start agy-bridge
   ```
   > 若使用非默认 `lark-cli` profile，写入 `~/.botmux/plugins/agy-bridge/config.json`：
   > ```json
   > { "larkProfile": "你的profile名" }
   > ```

2. **安装并启用 Antigravity Sidecar**
   ```bash
   mkdir -p ~/.gemini/config/sidecars/botmux-agy-bridge
   cp sidecar/botmux-agy-bridge/sidecar.json sidecar/botmux-agy-bridge/server.mjs \
      ~/.gemini/config/sidecars/botmux-agy-bridge/
   ```
   在 `~/.gemini/config/config.json` 的 `sidecars` 中加入：
   ```json
   "botmux-agy-bridge": { "enabled": true }
   ```

3. **配置 Antigravity `Stop` Hook（`~/.gemini/config/hooks.json`）**
   ```json
   "agy-bridge": {
     "Stop": [
       {
         "type": "command",
         "command": "/你的node路径/node ~/.botmux/plugins/agy-bridge/dist/hooks/agy-stop-hook.js",
         "timeout": 10
       }
     ]
   }
   ```

4. **配置 Botmux `prompt.submit` 同步闸（`~/.botmux/data/hooks.json`）**
   ```json
   [
     {
       "event": "prompt.submit",
       "mode": "sync",
       "command": "/你的node路径/node ~/.botmux/plugins/agy-bridge/dist/hooks/prompt-gate.js",
       "timeoutMs": 3000,
       "onError": "allow",
       "filter": { "larkAppId": "cli_你的机器人AppId" }
     }
   ]
   ```

</details>

---

## 飞书内使用指南

在任意一个与你的 Botmux 机器人的**单聊或群话题**中（群聊需 `@机器人`）：

| 指令 / 操作 | 说明 |
|---|---|
| `/agy list [n] [关键词]` | 列出近 `n` 条本机 Antigravity 桌面端会话（默认 8，最多 20），如 `/agy list 5`、`/agy list 10 proxy` |
| 点击卡片上的 **「续接」** | 将当前飞书话题绑定到该本机会话，原地展开上一条回复回顾 |
| `/agy use <编号>` | 文本方式按编号绑定（例如 `/agy use 1`） |
| **直接发消息 / 用卡片输入框** | 绑定后直接发普通消息（或在最新卡片底部输入点「继续发送」），自动发往本机原会话并原地更新进度与结果 |
| `/agy send <内容>` | 显式发送续聊消息（适合发送以 `/` 开头的指令） |
| `/agy status` | 查看当前话题绑定与 Sidecar 健康状态 |
| `/agy detach` 或点 **「断开续接」** | 解除绑定，恢复为正常 Bot 对话（本机原会话不受影响） |

**Dashboard 管理页**：打开 Botmux Dashboard 后，可在插件页 `#/plugins/agy-bridge` 查看 Sidecar 状态、活跃绑定列表（支持一键断开）和近期桌面端会话。

**桌面端显示提示**：从飞书发出的消息在 Antigravity 桌面端里会以 `[飞书] <消息摘要> >` 的折叠行展示在原会话流中，点开 `>` 可查看全文，AI 回复与桌面端实时完全同步。

---

## 常见问题排查

1. **检查服务健康状态**
   ```bash
   botmux agy-bridge:status
   # 或直接检查本地端口
   curl -s http://127.0.0.1:9361/health
   curl -s http://127.0.0.1:19471/health
   ```
2. **`Sidecar` 显示离线（`sidecarOnline: false`）**
   - 确认 Antigravity Desktop App 正在运行；
   - 查看 Sidecar 日志：`~/.gemini/antigravity/sidecar_data/botmux-agy-bridge/logs/sidecar.log`；
   - 如刚首次写入 `sidecars` 配置仍未自动拉起，重启一次 Antigravity Desktop App 即可。
3. **点击卡片「续接」没反应**
   - 确认已执行机器默认启用 `botmux plugin enable agy-bridge`（而非仅 `--bot` 后未重启 daemon）；
   - 确认飞书开放平台应用已开启 `card.action.trigger` 卡片回调；
   - 查看插件日志：`~/.botmux/plugin-supervisor/logs/agy-bridge-out.log` 与 `-err.log`。
4. **未收到自动推回的结果卡**
   - 检查 `lark-cli` 的 Bot 身份是否有发消息与更新消息权限（`im:message` / `im:message:update`）；
   - 若 `lark-cli` 使用了自定义 profile，确认 `~/.botmux/plugins/agy-bridge/config.json` 中已配置 `"larkProfile"`。

---

## 安全边界

- **仅限本机 Owner 操作**：`/agy` 命令与所有卡片回调均校验 Botmux 宿主计算的 `privileges.canOperate`，非管理员无法访问或操控你的本地 Antigravity 会话。
- **全链路本地回环鉴权**：Host Service（`127.0.0.1:9361`）与 Sidecar（`127.0.0.1:19471`）均仅绑定 `127.0.0.1`，并通过 `0600` 权限随机生成的独立 Bearer Token 鉴权；所有 Token 均不入仓。
- **Fail-open 保护**：Botmux `prompt.submit` 同步闸设置 `"onError": "allow"`，即使插件服务停止也绝不影响你的 Botmux 机器人正常对话。

---

## 卸载

```bash
./scripts/uninstall.sh
```
