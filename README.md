# harness-bridge

一个统一的 [Botmux](https://deepcoldy.github.io/botmux/plugins.html) 插件仓库：通过**唯一命令 `/hb`**，在飞书任意单聊、群聊或话题中直接浏览、一键续接并无缝多轮对话你本机运行的 AI Harness 会话。

目前已内置三大 Harness 驱动，支持按 **Bot 当前绑定的 `cliId` 自动选择默认 Harness**，也可在卡片顶部随时一键跨 Harness 切换：

| Harness | 缩写 | 支持的会话来源 | 执行模式 | 本机依赖 |
| :--- | :--- | :--- | :--- | :--- |
| **Antigravity** | `agy` | Antigravity Desktop App 实况会话 | Push（官方 Sidecar `:19471` + `agentapi` + Stop Hook） | Antigravity Desktop App |
| **Codex** | `codex` | **Codex CLI + Codex Desktop App + VS Code 扩展**（共用 `~/.codex/state_*.sqlite`） | 桌面已打开线程直走 `codex queue` + rollout 监听；空闲线程走 `codex exec resume --json`（自动透传原线程 `model` / `reasoning_effort`） | 本机已安装 `codex` CLI |
| **DeepSeek Harness** | `dsh` | **DSH Desktop 已打开会话 + 历史会话** | Desktop 侧桥（live 会话）+ `dsh --profile sdk` JSON-RPC fallback | DeepSeek Harness Desktop（推荐）或带 `sdk` profile 的 `dsh` CLI |
| **其他 / 未识别 `cliId`** | `all` | 聚合全部已就绪的 Harness | — | — |

---

## 效果演示

告别飞书 ↔ 本地 Harness 之间的上下文搬运：在电脑上起的活会话，在飞书里直接 `/hb` 一键续接，离开工位也能继续对话收结果，回电脑后消息与回复完整留在原会话里。

| ① `/hb` 一键列出本机活跃会话 | ② 点击「续接」进入双向实时桥接 |
| :---: | :---: |
| ![① /hb 列出本机活跃会话](docs/images/demo-1-list.png) | ![② 进入双向实时桥接](docs/images/demo-2-attach.png) |
| 飞书发 `/hb`，自动按当前 Bot 匹配对应 Harness 并支持顶部一键切换 `全部 / AGY / Codex / DSH`。 | 续接后带出上一条历史回复，直接在本话题或卡片输入框发消息即可直通本机原会话。 |

| ③ 飞书端直收结果卡并继续追问 | ④ 桌面端原会话实时同步落盘 |
| :---: | :---: |
| ![③ 飞书端直收结果卡并续聊](docs/images/demo-3-reply.png) | ![④ 桌面端实时同步落入原会话](docs/images/demo-4-desktop-sync.png) |
| 每轮生成独立问答卡（含模型与耗时），旧卡自动冻结不刷屏，离开工位也能直接续聊。 | 回到电脑打开桌面端，飞书发出的消息（红框 `[飞书]`）与完整回复全部保留在原会话中，双端不断流。 |

---

## 核心特性

1. **统一单一命令 `/hb`**：无论接入多少种 Harness，飞书端永远只需要记住 `/hb`。
2. **按 Bot 自动匹配默认 Harness**：
   - `cliId: antigravity` / `agy` 的 Bot → `/hb` 默认列 Antigravity 会话；
   - `cliId: codex` / `codex-app` / `codex*` 的 Bot → `/hb` 默认列 Codex（CLI + Desktop App）会话；
   - `cliId: dsh` / `deepseek` / `deepseek-harness` 的 Bot → `/hb` 默认列 DeepSeek Harness 会话；
   - 列表卡片顶部始终带 **`全部` / `AGY` / `Codex` / `DSH`** 切换按钮，可原地切换视图。
3. **本机所有 Botmux 机器人零配置生效**：
   - Host Service 直接读取 `~/.botmux/bots.json` 中每个机器人自身的 `larkAppId` / `larkAppSecret` / `larkDomain`，纯 Node 调用飞书 Open API 发送与 PATCH 卡片。
   - **无需安装或配置 `lark-cli`**，无需按机器人逐个配置，新增 Bot 自动可用。
4. **单轮一卡 + 执行过程实时可见（不刷屏）**：
   - 绑定后，在该飞书话题直接发普通消息（或使用卡片内输入框），自动转发给目标 Harness。
   - 发送瞬间弹出 `🔵 处理中` 卡片并回显 `💬 你的提问`；执行中按 `2.5s` 节流原地 PATCH 耗时、**最近 8 步工具调用 `🔧` / 思考 `💭` 轨迹**与最新阶段输出；完成后**同一张卡片**原地切换为 `🟢 本轮回复`（按代码块安全分段，不破坏 Markdown），并自动冻结上一张旧卡。
   - 续接一个**本机正在运行中**的会话时（AGY / Codex / DSH 全支持），会自动在下方弹出并持续刷新 `🔵 处理中` 实时过程卡，跑完后原地转成最终回复卡。
   - 同一绑定的卡片 PATCH 严格串行化，防止轮询中间态覆盖终态回复。
5. **多轮历史回复分页查看**：
   - 已续接卡片与每轮回复卡片自带 **「📜 历史多轮」** 按钮，也支持直接发送 `/hb history [页码]`。
   - 按时间倒序分页展示最近多轮提问与回复（每页 3 轮折叠面板，内置单卡体积安全截断，支持翻页与一键返回续接卡）。
6. **桌面端 live 续接与单写者锁保护**：
   - **Antigravity**：通过桌面端 Sidecar + Stop Hook 直接驱动正在运行的 App 对话，并解析 `transcript.jsonl` 中的工具调用与思考步骤。
   - **Codex**：通过 `thread-writer-locks/*.lock` 非阻塞 `flock` + rollout 尾部事件准确区分 `🔵 桌面运行中` / `🟢 桌面已打开` / `🟢 空闲`；**桌面端已打开的会话自动走官方 `codex queue` 队列直连续聊**（无需关闭 Codex Desktop App），未占用会话自动走 `codex exec resume --json`。
   - **DeepSeek Harness**：安装 `@harness-bridge/dsh-sidecar` 后，DSH Desktop 里已打开的会话显示为 `🟢 桌面已打开` / `🔵 桌面运行中`，可在飞书直接续聊并回传执行步骤；Desktop 未运行时自动回落到 `dsh --profile sdk` 续接未占用的历史会话。

---

## 使用方案（从安装到日常工作流）

### 一、前置条件

1. 已安装并运行 **Botmux**（`~/.botmux/bots.json` 中至少配置了 1 个飞书机器人）。
2. 本机已安装 `node`（v20+）、`npm`、`python3`、`sqlite3`（macOS 已内置）。
3. 至少具备以下目标 Harness 之一：
   - **Antigravity**：打开 Antigravity Desktop App；
   - **Codex**：确保 `codex` CLI 在 `PATH` 中可用（即使你平时主要用 Codex Desktop App，也需有 `codex` CLI 可执行文件供后台 `codex exec resume` 调用）；
   - **DeepSeek Harness**：安装并运行 DeepSeek Harness Desktop（如需在 Desktop 关闭时也能续接，再确保 `dsh` CLI 在 `PATH` 中可用）。

> 无需安装 `lark-cli`，也无需重启正在运行的 Botmux daemon。

### 二、一键安装

#### 1. 克隆仓库

```bash
git clone https://github.com/Yalo-coco/harness-bridge.git
cd harness-bridge
```

#### 2. 执行安装脚本

```bash
# 默认一键安装（对本机全部 Botmux 机器人开启，自动探测并安装 AGY / DSH 侧桥）
./scripts/install.sh
```

脚本会自动完成以下 6 步（并自动清理迁移旧版 `agy-bridge`）：
1. 安装依赖、打包并校验 `plugins/harness-bridge`（`npm test`）。
2. 安装插件到 `~/.botmux/plugins/harness-bridge`，执行机器级 `botmux plugin enable harness-bridge` 并拉起 Host Service（`127.0.0.1:9361`）。
3. 检测到 Antigravity 时，自动安装桌面端 Sidecar（`~/.gemini/config/sidecars/botmux-agy-bridge/`）与全局 Stop Hook（`~/.gemini/config/hooks.json`）。
4. 检测到 DeepSeek Harness Desktop 且存在 `desktop` profile 时，自动安装 `sidecars/dsh` 插件（**首次安装或更新后需完全退出并重开一次 DSH Desktop 才会生效**）。
5. 在 `~/.botmux/data/hooks.json` 注册 `prompt.submit` sync gate（按 `(larkAppId, chatId, anchor)` 精确匹配，未绑定话题毫秒级 `allow` 放行，不影响 Botmux 原生对话）。
6. 执行实时健康检查并打印各驱动状态。

#### 3. 按需选择安装参数

```bash
# 本地开发模式（软链接安装，改完源码只需 npm run build && botmux plugin service restart harness-bridge）
./scripts/install.sh --link

# 仅对指定飞书机器人启用消息拦截（默认对全部机器人启用）
./scripts/install.sh --bot cli_xxxxxxxxxxxxxxxx

# 没装 Antigravity，只用 Codex / DSH
./scripts/install.sh --no-agy-sidecar

# 不装 DSH Desktop 侧桥（仅用 SDK fallback）
./scripts/install.sh --no-dsh-sidecar

# 指定 DSH Desktop profile 名称（默认 desktop）
./scripts/install.sh --dsh-profile desktop

# DSH Desktop 内置 CLI 不在默认路径时手动指定
DSH_DESKTOP_CLI="/path/to/runtime/cli/bin/dsh" ./scripts/install.sh
```

#### 4. 验证安装结果

```bash
curl -s http://127.0.0.1:9361/health | python3 -m json.tool
```

预期返回 `ok: true`，并在 `drivers` 中看到本机各驱动为 `ok: true` 及对应版本/侧桥状态。

---

### 三、飞书端日常使用方案

#### 推荐工作流：一会话一话题

为了互不干扰、同时跟进多个本地任务，推荐在飞书里按如下方式使用：

1. **打开一个独立飞书话题**（在单聊或群聊里新发一条消息并在其下开话题，或在群里 `@你的机器人 /hb 5`）。
2. **列出并选择本地会话**：
   - 发 `/hb` 或 `/hb 5`：自动按当前机器人类型列出最近会话；
   - 可点击卡片顶部 **`全部` / `AGY` / `Codex` / `DSH`** 按钮原地切换，或使用翻页与关键词筛选（如 `/hb list codex 8 api`）。
3. **一键续接**：
   - 点击目标会话右侧的 **续接** 按钮（或发送 `/hb use <编号>`）；
   - 卡片立即变为绿色 **`✅ 已续接`**，附带折叠的最近一条历史回复与快捷输入框。
4. **无缝多轮对话与实时过程观测**：
   - 绑定后，**直接在该飞书话题里发普通消息**（或在最新卡片的输入框提交）即可转发给本机 Harness；
   - 执行过程中卡片原地更新耗时、工具调用/推理步骤与阶段输出；完成后原地变为 **`🟢 本轮回复`**，旧卡片自动冻结；
   - 随时点击卡片上的 **「📜 历史多轮」**（或发 `/hb history`）即可分页翻看历史多轮问答。
5. **用完切回原机器人**：
   - 点击卡片上的 **断开续接** 按钮，或发送 `/hb detach`，该话题即刻恢复 Botmux 原生对话。

#### 常用命令速查

| 命令 | 说明 |
| :--- | :--- |
| `/hb` 或 `/hb list` | 按当前 Bot 的 `cliId` 列出默认 Harness 最近 8 条会话 |
| `/hb 5` 或 `/hb list 5` | 列出默认 Harness 最近 5 条会话 |
| `/hb list all 10` | 聚合列出所有 Harness 最近 10 条会话 |
| `/hb list agy 5` | 指定查看 Antigravity 最近 5 条会话 |
| `/hb list codex 5` | 指定查看 Codex（CLI + Desktop App）最近 5 条会话 |
| `/hb list dsh 5` | 指定查看 DeepSeek Harness 最近 5 条会话 |
| `/hb list 5 关键词` | 按标题、工作目录或会话 ID 过滤会话 |
| `/hb use 1` | 按列表编号 `#1` 直接续接（也可填会话 ID 前缀） |
| `/hb history [页码]` | 分页查看当前已续接会话的历史多轮问答（默认第 1 页、每页 3 轮） |
| `/hb send <内容>` | 显式向已绑定会话发送内容（适合发 `/` 开头文本） |
| `/hb status` | 查看全部驱动在线状态与当前话题绑定信息 |
| `/hb detach` | 断开当前话题绑定，恢复原 Bot 对话 |
| `/hb help` | 查看指令帮助 |

#### 各 Harness 使用注意事项

- **Antigravity (`agy`)**：
  - 需保持 Antigravity Desktop App 运行；首次安装 Sidecar 后若 `/health` 显示离线，重启一次 Antigravity Desktop App 即可。
- **Codex (`codex`)**：
  - **CLI 与 Desktop App 创建的会话都支持列出与续接**，并自动沿用原线程的 `model` 与 `reasoning_effort`；
  - 若线程正被 Codex Desktop App / TUI 打开，会准确显示为 `🟢 桌面已打开` / `🔵 桌面运行中`，飞书发送消息自动经官方 `codex queue` 写入桌面端队列并监听 rollout 实时回传步骤与回复，无需关闭桌面端；空闲线程则自动走 `codex exec resume --json`。
- **DeepSeek Harness (`dsh`)**：
  - 安装 `sidecars/dsh` 并重启 DSH Desktop 后，桌面端已打开的会话标记为 `🟢 桌面已打开` / `🔵 桌面运行中`，可直接续接；
  - 标记为 `🔒 占用中` 表示会话被其他外部进程占用（或侧桥未加载），需先关闭占用进程或重启 DSH Desktop；
  - Desktop 未运行时自动走 `dsh --profile sdk` 续接未占用的历史会话。

---

### 四、环境变量配置（可选）

| 环境变量 | 作用 | 默认值 |
| :--- | :--- | :--- |
| `PORT` / `BOTMUX_PLUGIN_HARNESS_BRIDGE_PORT` | Host Service 监听端口（仅绑定 `127.0.0.1`） | `9361` |
| `AGY_BRIDGE_SIDECAR_URL` | Antigravity Sidecar 地址 | `http://127.0.0.1:19471` |
| `HARNESS_BRIDGE_CODEX_BIN` | 指定 `codex` 可执行文件绝对路径 | 自动探测 `PATH` |
| `HARNESS_BRIDGE_DSH_BIN` | 指定 `dsh` 可执行文件绝对路径 | 自动探测 `PATH` |
| `HARNESS_BRIDGE_DSH_PROFILE` | DSH SDK fallback 使用的 profile | `sdk` |
| `HARNESS_BRIDGE_DSH_PROVIDER` / `HARNESS_BRIDGE_DSH_MODEL` / `HARNESS_BRIDGE_DSH_REASONING_EFFORT` | 覆盖 DSH 会话默认的模型路由配置 | 读取会话 `projcache` |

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
   ├── core/cards.js         Card 2.0 生成器 (顶部驱动切换 + 单轮一卡原地更新 + 历史多轮分页 + 旧卡冻结)
   ├── core/progress.js      统一执行过程格式化器 (最近 8 步工具/思考轨迹 + 最新输出截断)
   └── drivers/
        ├── antigravity.js   Push 模式 → Antigravity Sidecar (:19471) + agentapi + Stop Hook + transcript 过程/历史解析
        ├── codex.js         队列/子进程双模 → ~/.codex/state_*.sqlite + flock 锁检测 + codex queue / exec resume + rollout 解析
        └── dsh.js           DSH Desktop 侧桥 (live + 步骤上报) → ~/.dsh/harness-bridge-sidecar.json；fallback → dsh --profile sdk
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
            │   ├── progress.js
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

如需接入新的 Harness（例如 Claude Code、OpenCode 等），只需两步：

1. 在 `plugins/harness-bridge/src/drivers/` 新建 `<name>.js`，导出标准驱动对象：
   - 基础元信息：`id`, `shortLabel`, `displayName`, `aliases`, `mode`（`'subprocess'` 或 `'push'`）
   - 查询接口：`health()`, `listSessions({ query })`, `getSession(sessionId)`, `getLastReply(sessionId)`, `getRecentTurns(sessionId, { page, pageSize })`, `getLiveActivity(sessionId)`
   - 执行接口：`runTurn(sessionId, promptText, { workspace, onProgress, onComplete, onError, ... })`（subprocess 模式）或 `sendMessage(sessionId, content, { title })`（push 模式）
2. 在 `plugins/harness-bridge/src/drivers/registry.js` 注册该驱动，并在 `plugins/harness-bridge/src/core/bots-config.js` 的 `resolveDefaultDriverForBot()` 映射表增加对应 `cliId`。

**无需新增任何飞书斜杠命令**，`/hb` 与卡片顶部切换会自动生效。

---

## 本地开发、更新与排查

### 拉取更新 / 本地改完重新生效

```bash
# 非开发模式（copy 安装）：拉取代码后重跑安装脚本即可
git pull
./scripts/install.sh

# 开发模式（--link 安装）：改完 src 后重新构建并重启 Host Service
cd plugins/harness-bridge
npm test
botmux plugin service restart harness-bridge
```

### 常见问题排查

- **点卡片按钮没反应**：
  确认使用的是机器级 `botmux plugin enable harness-bridge`（而非仅针对单个 bot 启用），重新执行 `./scripts/install.sh` 即可修复。
- **Antigravity 显示 `ok: false`**：
  确认 Antigravity Desktop App 正在运行并检查 `curl -s http://127.0.0.1:19471/health`；首次安装 Sidecar 后重启一次 Antigravity Desktop App。
- **Codex / DSH 显示 `ok: false`**：
  检查 `which codex` / `which dsh` 是否在默认 `PATH`（`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`），或通过 `HARNESS_BRIDGE_CODEX_BIN` / `HARNESS_BRIDGE_DSH_BIN` 指定绝对路径。
- **DSH 列表显示 `🔒 占用中`**：
  表示该会话被 DSH Desktop 之外的其他进程占用，或 DSH 侧桥尚未加载；关闭占用进程，或安装侧桥后**完全退出并重开一次 DSH Desktop**。
- **查看 Host Service 运行状态与日志**：
  ```bash
  botmux plugin service status harness-bridge
  tail -n 100 ~/.botmux/plugin-supervisor/logs/harness-bridge-out.log
  tail -n 100 ~/.botmux/plugin-supervisor/logs/harness-bridge-err.log
  ```

---

## 卸载

```bash
./scripts/uninstall.sh
```

会清理 Botmux 插件、`prompt.submit` Hook、Antigravity Sidecar/Stop Hook 与 DSH Desktop 侧桥，**不会删除**本机已有的 Antigravity / Codex / DeepSeek Harness 会话数据。
