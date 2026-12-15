# harness-bridge

一个统一的 [Botmux](https://deepcoldy.github.io/botmux/plugins.html) 插件仓库：通过**唯一命令 `/hb`**，在飞书任意单聊 / 群聊 / 话题中直接浏览、一键续接并无缝多轮对话你本机运行的 AI Harness 会话。

目前已内置三个驱动，并支持按 **Bot 当前绑定的 `cliId` 自动选择默认 Harness**：

| Harness | 缩写 | Bot `cliId` 自动映射 | 执行模式 | 依赖要求 |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity Desktop App** | `agy` | `antigravity` / `agy` | Push（官方 Sidecar + `agentapi` + Stop Hook，直接驱动桌面 App 实况对话） | Antigravity Desktop App |
| **Codex** | `codex` | `codex` / `codex-app` / `codex*` | Subprocess（读 `~/.codex/state_*.sqlite` + `codex exec resume --json`） | 本机已安装 `codex` CLI |
| **DeepSeek Harness** | `dsh` | `dsh` / `deepseek` / `deepseek-harness` | DSH Desktop 侧桥（live 会话）+ Subprocess SDK fallback（读 `~/.dsh/storages/session_projcache/` + `dsh --profile sdk` JSON-RPC） | DeepSeek Harness Desktop（推荐）；或带 `sdk` profile 的 `dsh` CLI |
| **其他 / 未识别 `cliId`** | `all` | 任意其他值 | 聚合全部已就绪的 Harness | — |

---

## 核心特性

1. **统一单一命令 `/hb`**：不管接入多少种 Harness，永远只需要记住 `/hb`。
2. **按 Bot 自动匹配 Harness**：
   - 在 `cliId: antigravity` 的机器人下发 `/hb list 5` → 默认展示 Antigravity 最近 5 条会话；
   - 在 `cliId: codex` 的机器人下发 `/hb list 5` → 默认展示 Codex 最近 5 条会话；
   - 在 `cliId: dsh` 的机器人下发 `/hb list 5` → 默认展示 DeepSeek Harness 最近 5 条会话；
   - 列表卡片顶部始终提供 **`全部` / `AGY` / `Codex` / `DSH`** 切换按钮，随时跨 Harness 查看与续接。
3. **默认对本机全部 Botmux 机器人零配置生效**：
   - 插件直接读取 `~/.botmux/bots.json` 中每个机器人自身的 `larkAppId` / `larkAppSecret` / `larkDomain`，通过纯 Node 调用飞书 Open API 发送与 PATCH 卡片。
   - **无需安装或配置 `lark-cli`**，无需按机器人逐个传参，新增机器人自动生效。
4. **单轮一卡 + 原地更新（方案 A 交互体验）**：
   - 绑定后，在该飞书话题直接发普通消息（或在卡片内输入框发送），自动转发到目标 Harness。
   - 发送瞬间先发出 `🔵 处理中` 卡片并回显 `💬 你的提问`，执行期间原地 PATCH 耗时与阶段进度，完成后将**同一张卡片**原地 PATCH 为 `🟢 本轮回复`，并自动冻结上一张旧卡片，避免刷屏。
   - 话题内发起或续接的回复，严格回复在当前话题内（兼容群聊话题与单聊话题）。
5. **DSH Desktop live 续接**：
   - 安装 `@harness-bridge/dsh-sidecar` 到 DSH Desktop profile 后，Desktop 进程内会启动只监听 `127.0.0.1` 的本地侧桥。
   - 桌面端已经打开的 DSH 会话可在飞书直接续接，不需要先关闭桌面标签页；侧桥内部复用 Desktop 自己的 `sessionController`，不绕过 DSH 的单写者锁。
   - 与 AGY 的 push + Sidecar + Stop Hook 模式一致：bridge 发送 prompt 后轮询 turn 状态，侧桥在本轮结束时回调 `/internal/dsh-stop` 收尾，DSH turn 的生命周期不绑在 bridge 的 HTTP 连接上。
   - 未安装侧桥或 Desktop 未运行时，自动回落到 `dsh --profile sdk`，仍可续接未占用的历史会话。

---

## 以一名 Botmux 用户为例：3 分钟快速安装

### 前置条件

- 已安装并运行 **Botmux**（且 `~/.botmux/bots.json` 中至少配置了 1 个飞书机器人）。
- 本机具备 `node`（v18+）、`npm`、`python3`。
- 至少安装了一个目标 Harness：
  - 使用 **Antigravity**：已打开 Antigravity Desktop App；
  - 使用 **Codex**：`codex` 已在 `PATH` 中可用；
  - 使用 **DeepSeek Harness**：已安装并运行 DeepSeek Harness Desktop；如需 Desktop 未运行时的 SDK fallback，再确保 `dsh` 在 `PATH` 中可用。

> 不需要安装 `lark-cli`，也不需要重启已在运行的 Botmux daemon 或 Antigravity Desktop App。

### 步骤 1：克隆仓库

```bash
git clone <your-repo-url> harness-bridge
cd harness-bridge
```

### 步骤 2：一键安装（默认对全部机器人开启）

```bash
./scripts/install.sh
```

脚本会自动完成以下 6 件事（并自动迁移清理旧版 `agy-bridge`）：

1. 编译并校验 `plugins/harness-bridge`（`npm install && npm test`）。
2. 安装插件到 `~/.botmux/plugins/harness-bridge`，执行 `botmux plugin enable harness-bridge`（机器级默认启用，**所有运行中的 Bot 立即生效，无需重启 daemon**）并启动 Host Service（`127.0.0.1:9361`）。
3. 若本机安装了 Antigravity，自动安装并启用桌面 App Sidecar（`~/.gemini/config/sidecars/botmux-agy-bridge/`）与全局 `Stop` Hook（`~/.gemini/config/hooks.json`）。
4. 若本机已安装 DeepSeek Harness Desktop 且有 `desktop` profile，自动把 `sidecars/dsh` 安装为 DSH profile 插件（需要完全退出并重开一次 DSH Desktop 才会加载）。
5. 在 `~/.botmux/data/hooks.json` 中注册无过滤的 `prompt.submit` sync gate（按 `(larkAppId, chatId, anchor)` 精准隔离，未绑定话题直接毫秒级 `allow` 放行，不影响 Botmux 原生对话）。
6. 输出 Host Service、Antigravity Sidecar、DSH Desktop Sidecar 与各驱动的实时健康检查结果。

#### 可选安装参数

```bash
# 本地开发模式（使用软链接安装，改完代码只需 npm run build && botmux plugin service restart harness-bridge）
./scripts/install.sh --link

# 只希望某个指定机器人拦截已绑定话题的普通消息（默认对全部机器人开放）
./scripts/install.sh --bot cli_xxxxxxxxxxxxxxxx

# 机器上没装 Antigravity，仅使用 Codex / DeepSeek Harness
./scripts/install.sh --no-agy-sidecar

# 只安装 SDK fallback，不安装 DSH Desktop 侧桥
./scripts/install.sh --no-dsh-sidecar

# DSH 桌面端 profile 不是默认 desktop 时指定
./scripts/install.sh --dsh-profile desktop

# DSH Desktop CLI 不在默认位置时指定
DSH_DESKTOP_CLI="/path/to/runtime/cli/bin/dsh" ./scripts/install.sh
```

### 步骤 3：验证安装状态

运行安装脚本后，终端会打印健康检查，也可随时手动查看：

```bash
curl -s http://127.0.0.1:9361/health | python3 -m json.tool
```

预期输出中 `ok: true`，且 `drivers` 字段显示本机已安装的驱动状态（例如 `antigravity`、`codex`、`dsh` 各自的 `ok` 与版本/连接信息）。

---

## 飞书使用指南

### 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `/hb` 或 `/hb list` | 按当前 Bot 的 `cliId` 列出默认 Harness 最近 8 条会话 |
| `/hb list 5` | 列出默认 Harness 最近 5 条会话 |
| `/hb list all 10` | 聚合列出所有 Harness 最近 10 条会话 |
| `/hb list agy 5` | 指定查看 Antigravity 最近 5 条会话 |
| `/hb list codex 5` | 指定查看 Codex 最近 5 条会话 |
| `/hb list dsh 5` | 指定查看 DeepSeek Harness 最近 5 条会话 |
| `/hb list 5 关键词` | 按标题或工作目录过滤会话 |
| `/hb use 1` | 直接续接列表中的 `#1` 会话（也可直接点卡片上的 **续接** 按钮） |
| `/hb send <消息>` | 手动向当前已绑定会话发送一条消息 |
| `/hb status` | 查看当前话题绑定状态、当前 Bot 默认驱动与各驱动健康度 |
| `/hb detach` | 解除当前话题绑定，恢复为 Botmux 普通对话 |

> 建议：在飞书里为每个要续接的桌面/CLI 会话**单独开一个话题**（或对某条消息发起回复形成话题），在该话题下执行 `/hb list 5` 并点击 **续接**。这样多个本地会话可以并行挂在不同飞书话题里，互不干扰。

### 典型交互流程

1. 在飞书发 `/hb list 5`（群里需 `@你的机器人 /hb list 5`）。
2. 机器人自动识别自身 `cliId` 返回对应 Harness 的会话列表卡片；点击卡片顶部 **`全部` / `AGY` / `Codex` / `DSH`** 可原地切换视图。
3. 点击某条会话右侧的 **续接** 按钮 → 弹出绿色 **`✅ 已续接`** 卡片，附带折叠的最近历史消息回顾和快捷输入框。
4. 后续直接在该飞书话题里发普通消息（或在卡片内输入框提交）：
   - 卡片先进入 **`🔵 处理中`** 并回显 **`💬 你的提问`**；
   - 执行过程中原地刷新耗时与进度（Codex 实时展示步骤，Antigravity 由 Sidecar 唤醒桌面 App 实时运行）；
   - 完成后原地更新为 **`🟢 本轮回复`**（超长内容自动按代码块安全分段，不破坏 Markdown）；
   - 上一张旧卡片自动冻结，整个对话流清晰紧凑。
5. 用完后点击 **断开续接** 或发送 `/hb detach`，该话题即刻恢复原 Botmux 对话。

---

## 架构概览

```text
Feishu (任意 Bot / 群聊 / 话题 / 单聊)
   │  /hb 命令 & Card 2.0 按钮回调 & prompt.submit sync gate
   ▼
Botmux Daemon (全机默认启用 harness-bridge)
   │
   ▼
Harness Bridge Host Service (127.0.0.1:9361)
   ├── core/bots-config.js   读取 ~/.botmux/bots.json (cliId → 默认驱动 & App 凭证)
   ├── core/feishu-api.js    纯 Node 飞书 Open API (按 larkAppId 缓存 tenant_access_token)
   ├── core/store.js         持久化会话编号 #N 与 thread:<appId>:<chatId>:<anchor> 绑定
   ├── core/cards.js         Card 2.0 生成器 (顶部驱动切换 + 单轮一卡原地更新 + 历史冻结)
   └── drivers/
        ├── antigravity.js   Push 模式 → Antigravity Sidecar (:19471) + agentapi + Stop Hook
        ├── codex.js         Subprocess 模式 → ~/.codex/state_*.sqlite + codex exec resume --json
        └── dsh.js           DSH desktop sidecar（live）→ ~/.dsh/harness-bridge-sidecar.json；fallback → dsh --profile sdk
```

---

## 目录结构

```text
harness-bridge/
├── README.md
├── LICENSE
├── scripts/
│   ├── install.sh                    # 一键构建、迁移旧版、安装插件/Sidecar/Hooks 并健康检查
│   └── uninstall.sh                  # 一键清理插件、Sidecar 与全部 Hooks
├── sidecars/
│   ├── antigravity/                  # Antigravity Desktop App 官方 Sidecar (端口 19471)
│   │   ├── sidecar.json
│   │   └── server.mjs
│   └── dsh/                          # DeepSeek Harness Desktop 本地侧桥（DSH bundle）
│       ├── package.json
│       ├── cordis.patch.yml
│       ├── index.js
│       ├── locale/
│       └── docs/
└── plugins/
    └── harness-bridge/               # Botmux 插件主体 (@botmux-ai/plugin-harness-bridge)
        ├── package.json
        ├── scripts/
        │   ├── build.mjs             # esbuild 打包 service / cli / mcp / dashboard / hooks
        │   └── validate.mjs          # 插件 manifest、命令、卡片前缀与产物校验
        ├── skills/harness-bridge/
        │   └── SKILL.md
        └── src/
            ├── commands/index.json   # 统一 /hb 命令定义
            ├── card-actions/index.json
            ├── core/
            │   ├── bots-config.js
            │   ├── feishu-api.js
            │   ├── store.js
            │   ├── cards.js
            │   └── server.js
            ├── drivers/
            │   ├── registry.js       # 驱动注册表
            │   ├── antigravity.js
            │   ├── codex.js
            │   └── dsh.js
            ├── hooks/
            │   ├── prompt-gate.js    # Botmux prompt.submit sync gate
            │   └── agy-stop-hook.js  # Antigravity 全局 Stop Hook
            ├── service/index.js
            ├── cli/index.js
            ├── mcp/
            └── dashboard/index.js
```

---

## 扩展新的 Harness 驱动

如需接入第四个 Harness（例如 Claude Code、OpenCode 等），只需两步：

1. 在 `plugins/harness-bridge/src/drivers/` 新建 `<name>.js`，导出标准驱动对象：
   - `id`, `shortLabel`, `label`, `aliases`, `mode` (`'subprocess'` 或 `'push'`)
   - `health()`
   - `listSessions({ limit, query })`
   - `getSessionDetail(sessionId)`
   - `getRecentTurns(sessionId, maxTurns)`
   - `runTurn({ sessionId, prompt, cwd, onProgress })`（subprocess 模式）或 `dispatch({ sessionId, prompt, ... })`（push 模式）
2. 在 `plugins/harness-bridge/src/drivers/registry.js` 注册该驱动，并在 `src/core/bots-config.js` 的 `mapCliIdToDriver()` 增加 `cliId` 映射。

**无需新增任何飞书斜杠命令**，`/hb` 与卡片顶部筛选会自动支持。

---

## 常见问题排查

- **点卡片按钮没反应**：
  确认是用 `botmux plugin enable harness-bridge`（机器默认启用）而不是只针对单个 bot 启用，因为已在运行的 Botmux daemon 对 `card-actions` 会读取全局配置。重新执行 `./scripts/install.sh` 即可修复。
- **Antigravity 驱动显示 `ok: false`**：
  确认 Antigravity Desktop App 正在运行，并检查 `curl -s http://127.0.0.1:19471/health`。如果是首次安装 Sidecar 且仍未拉起，重启一次 Antigravity Desktop App 即可。
- **Codex / DeepSeek Harness 显示 `ok: false`**：
  检查 `which codex` / `which dsh` 是否在默认 `PATH`（`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`）中，或通过环境变量 `HARNESS_BRIDGE_CODEX_BIN` / `HARNESS_BRIDGE_DSH_BIN` 指定绝对路径。
- **DSH Desktop 侧桥（live 续接）**：
  安装 `@harness-bridge/dsh-sidecar` 后，列表里由 DSH Desktop 打开的会话会显示 `🟢 桌面已打开` / `🔵 桌面运行中`，可以直接续接。侧桥使用 DSH Desktop 自己的 `sessionController` 提交 prompt，并通过只监听 `127.0.0.1` 的本地 HTTP 接口把进度和回复返回给 bridge；端口和 token 写在 `~/.dsh/harness-bridge-sidecar.json`（`0600`）。首次安装或更新插件后需要**完全退出并重新打开一次 DSH Desktop**。如果 Desktop 未运行，bridge 会自动回落到 `dsh --profile sdk` 继续处理未占用的历史会话。
- **DSH 列表显示 `🔒 占用中`**：
  表示该会话被 DSH Desktop 之外的其他进程占用（例如另一个 DSH SDK 进程），或者侧桥尚未加载。先关闭占用该会话的进程；若占用者是 DSH Desktop，请确认侧桥已安装并重启 Desktop。不要用绕过 session lock 的方式抢占会话，DSH 会拒绝第二个写入者。
- **DSH 会话的模型/提供方无法识别**：
  驱动优先读取会话 projcache 中 `modelSelection.lastUsed` 的 provider/model/reasoningEffort；如使用自定义 provider 或需要覆盖默认值，可设置 `HARNESS_BRIDGE_DSH_PROVIDER`、`HARNESS_BRIDGE_DSH_MODEL`（以及可选的 `HARNESS_BRIDGE_DSH_REASONING_EFFORT`）。
- **查看 Host Service 日志**：
  ```bash
  botmux plugin service status harness-bridge
  tail -n 100 ~/.botmux/plugins/harness-bridge/service.log
  ```

---

## 卸载

```bash
./scripts/uninstall.sh
```

会清理 Botmux 插件、`prompt.submit` Hook、Antigravity Sidecar 与 Stop Hook，不影响你本机已有的 Antigravity / Codex / DeepSeek Harness 会话数据。
