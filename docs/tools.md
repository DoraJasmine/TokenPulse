# 数据源与采集（Tools）

TokenPulse 支持 8 个 AI 编码工具（采集器实现位于 `crates/dm-collect`）。本文逐一说明各工具采集器的数据目录、扫描文件、
解析事件、token 归一化口径、去重规则与特殊行为。模型厂商（provider）与 AI 工具
（tool）是不同概念：同一厂商模型可以出现在多个客户端中。

## 通用约定（所有工具采集器共享）

- 记录形状（`dm-core` 的统一 `UsageRecord` 语义）：

  ```js
  {
    tool,                 // provider id，如 "kimi-code"
    time: 0,              // epoch 毫秒；0 表示未知
    model: "unknown",
    modelDisplay: "unknown",
    modelResolved: null,  // 计价用 id（如 "qwen3.8-flash"）
    modelProvider: null,  // 仅 dsh 写入
    inputOther: 0,        // 普通输入（不含缓存）
    output: 0,
    inputCacheRead: 0,    // 缓存读取
    inputCacheCreation: 0,// 缓存写入总量
    inputCacheCreationShort: null, // 可选：短档写入（Kimi/Claude 5min、OpenAI 30m）
    inputCacheCreationLong: null,  // 可选：长档写入（Kimi/Claude 1h、OpenAI 12h）
    costCny: 0,           // 内部 CNY 账本
    costEstimated: false,
    priceId: null,
    credits: null,        // 通常为 null；peer 同步或历史 credits 行可能非零
    project: null, session: null, sessionHint: null,
  }
  ```

- **只读元数据**：绝不解析消息正文、工具参数全文、日志全文或任何凭据。
- **全零 token 记录一律丢弃**（zcode / codex / claude-code / dsh 等显式跳过；
  credits 非零但 token 全零的行由对应工具或 peer 同步保留）——error/cancelled 且无 token 的行不算请求。
- 记录按 `time` 降序输出；`meta.errors` 截断为 20 条。
- 递归遍历时跳过 `blobs/`、`tasks/`、`node_modules/` 目录。
- **按文件增量检查点**（`dm-collect` + `dm-store` `source_files`）：解析进度按 `(路径 + mtimeMs + size)` 持久化到 SQLite，增量重扫只重读变化的文件；配置/价目变更时仅失效 `UsageCache` 内存查询缓存，无需清空数据库。
- home 展开：支持 `~`、`~/`、`~\` 与 Windows `%VAR%` 环境变量。
- SQLite 只读：内置 Rust `rusqlite`（bundled SQLite，只读打开；锁库时先复制临时副本再只读查询）。
- 缓存命中计费比例、费用计算统一由 `crates/dm-core` 定价引擎在查询阶段完成（见[计价体系](./pricing.md)）。

### 首字延迟采样

首字延迟（TTFT）从发出请求计时，到收到首个有效输出 Token 为止。逐笔记录用 `firstTokenMs` 表示毫秒数，用 `ttftApprox` 标记根据日志事件估算的值。请求总耗时和输出速度不能替代首字延迟。

只有记录对应一次实际请求（`requests == 1` 且 `estimated_requests == 0`），且首字延迟在 1 到 600,000 毫秒之间（含两端）时，才计入平均 TTFT。实际请求的首字时间可以来自日志估算。缺少首字时间、非正值或超过 10 分钟的记录仍可贡献其他用量。

每个有效样本为 [V12 日汇总](./architecture.md#平均-ttft-预聚合)贡献一次计数和对应的毫秒数，估算样本另计一次估算计数。洞察页悬停「平均 TTFT」单元格可查看该工具或模型的有效样本数。

## provider 总表

| id | 显示名 | 主色 | 数据根（env 优先） | 可用性判定 | 数据形态 | 计费量 |
| --- | --- | --- | --- | --- | --- | --- |
| `kimi-code` | Kimi Code | `#00A0E9` | `KIMI_CODE_HOME` → `~/.kimi-code` | `sessions/` 存在 | JSONL 事件流 | Token |
| `zcode` | ZCode | `#3B82F6` | `ZCODE_HOME` → `~/.zcode` | `cli/db/db.sqlite` 存在 | SQLite | Token |
| `codex` | Codex | `#10A37F` | `CODEX_HOME` → `~/.codex` | `sessions/` 存在 | JSONL（可 zstd 压缩） | Token |
| `claude-code` | Claude Code | `#D97757` | `CLAUDE_CONFIG_DIR` → `~/.claude` | `projects/` 存在 | JSONL | Token |
| `dsh` | dsh | `#4D6BFE` | `DSH_HOME` → `~/.dsh` | `sessions/` 存在 | JSONL（多帧 zstd） | Token |
| `omp` | Oh My Pi | `#D946EF` | `PI_CODING_AGENT_DIR` → `~/.omp/agent`（回退 `~/.pi/agent`） | `sessions/` 存在（XDG 迁移时 `$XDG_DATA_HOME/omp/sessions`） | JSONL | Token |
| `cursor` | Grok Build | `#E8710A` | `CURSOR_HOME` / `GROK_HOME` → `%APPDATA%\Cursor` 与 `~/.grok` | 桌面凭据库/本地 `~/.grok/auth.json` 或 `~/.grok/agent-host/sessions/*/usage.json` 存在 | 账号接口（每日×模型残余）+ 本地 CLI `usage.json`（逐轮精确拆分） | Token |
| `antigravity` | Antigravity | `#1A73E8` | `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` → `~/.gemini`（聚合 App、CLI 与全部 WSL 发行版） | 任一数据根的 `conversations/` 存在 | SQLite（每会话一个 .db，protobuf 负载） | Token |

---

## 1. Kimi Code（`kimi-code`）

**扫描**：`<home>/sessions/` 树下所有名为 `wire.jsonl` 的文件（精确匹配文件名），
路径形如 `sessions/<workspace>/session_<id>/agents/<agent>/wire.jsonl`。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `profile.bind` | 替换当前 `agentId` 的配置。未指定 `thinkingEffort` 时清除原等级。 |
| `config.update` | 仅更新明确给出的字段。只改 `modelAlias` 会保留原等级。关闭思考或将等级设为 `null`、空串、`default`、`auto`、`none`、`off` 时清除原等级。 |
| `usage.record` | 唯一计费来源。仅统计 `usageScope` 为 `turn` 或缺失的记录，跳过 `session` 汇总。读取 `usage.inputOther / output / inputCacheRead / inputCacheCreation`。 |
| `context.append_loop_event` + `event.type === "tool.call"` | 产生 `kind:"event"` 记录（不参与请求数/费用），`modelDisplay = 事件名`（WebSearch、FetchURL…）。时间缺失时回退**文件 mtime** |

**思考等级**按每个 `wire.jsonl` 中的 `agentId` 独立追踪。缺少 ID 的事件只共享该文件内的默认配置。请求自身的 `thinkingEffort` 优先，显式 `thinking=false` 时不继承配置。没有可用等级且请求明确标记 `thinking=true` 时显示 `thinking`。单次请求的覆盖不影响后续请求。

配置随文件游标保存，即使只追加配置事件，重启后也能恢复最新等级。解析版本升至 10 后，各工具首次成功扫描时会从可用的原始日志重建历史记录。思考等级不参与去重或计费。

**fork 会话去重**（这是本 provider 最重要的正确性设计）：

- Kimi Code fork 会话时逐字节复制父 `wire.jsonl`，实测带来约 15% 记录 / 26% token
  的重复。
- usage.record 没有唯一 id，因此按**值元组签名**去重：
  `[model, time, inputOther, output, inputCacheRead, inputCacheCreation].join("\u0000")`。
- **无时间戳的记录绝不参与去重**（无法与真实重复区分，宁可保守）。
- 去重计数输出在 `meta.duplicatesSkipped`。

**模型身份**（两层）：

1. `crates/dm-collect/src/kimi.rs`：解析 `config.toml` 的 `default_model` 与 `[models."alias"]`
   （`provider / model / display_name`），以及环境变量
   `KIMI_MODEL_NAME / KIMI_MODEL_PROVIDER / KIMI_MODEL_ID`（注入为
   `__kimi_env_model__` 别名）。**解析前剥离疑似密钥行**（`api_key`、`token`、
   `secret`、`password`、`authorization` 及任何 `*KEY|TOKEN|SECRET|PASSWORD`）。
2. 裸 id（如 `kimi-for-coding`）再经 `crates/dm-core` 模型身份解析模块取显示名
   与计价键（→ `kimi-k2.7-code`）。

**会话归属**：从文件路径提取 `{workspace, session, agent}`。

**增量探测文件集**：`sessions/` 下所有 `wire.jsonl` 的 stat 戳。

---

## 2. ZCode（`zcode`）

**数据源**：`<home>/cli/db/db.sqlite` 表 `model_usage`，SQL：

```sql
SELECT m.model_id, m.session_id, ..., s.directory AS session_directory
FROM model_usage m
LEFT JOIN session s ON s.id = m.session_id
WHERE m.started_at < 20000000000000 ORDER BY m.started_at DESC
```

**工作区归属**：`model_usage` 本身没有工作区列，但 `session.directory` 记录了
每个会话的真实工作目录——LEFT JOIN 后 ZCode 用量 100% 可归属到工作区
（`workspace_id` 列当前全空，不使用；无 session 行的孤儿记录归入"未知工作区"）。

**归一化要点**：

- 时间：`started_at` 为 ms epoch；`0 < v < 100000000000` 视为秒并 ×1000。
- **`input_tokens` 是总输入**（OpenAI 口径，含缓存）。拆分：
  `cacheRead = min(cache_read, totalInput)`；
  `cacheCreate = min(cache_creation, totalInput - cacheRead)`；
  `inputOther = max(0, total - cacheRead - cacheCreate)`。
  这样缓存命中率反映真实情况（GLM 计划下 ~97% 而非错误的 ~48%）。
- 输出：`output_tokens > 0` 用之，否则回退 `reasoning_tokens`（reasoning 已含在
  output 内）。
- session = `session_id`；model = `model_id`。

---

## 3. Codex（`codex`）

**扫描**：`<home>/sessions/**` **加** `<home>/archived_sessions/**`，递归找后缀
`.jsonl.zst` / `.jsonl.zstd` / `.jsonl` 的 rollout 文件。

**解压**：内置原生 `zstd` 多帧流式解压（无需外部工具或 Node 回退）。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `token_usage_record` | 唯一计费来源：`payload.usage.{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens}`。OpenAI 口径 input 含缓存 → `inputOther = max(0, input_tokens - cached_input_tokens)` |
| `turn_token_usage` / `thread_token_usage` | **从不统计**（它们是累计值，会双算） |
| `turn_context` | 提供 `payload.turn_id → {model, cwd}`；token_usage_record 本身无 model 字段，回退文件内 `lastModel/lastCwd` |
| `event_msg` + `payload.rate_limits` | 云配额快照：文件内取最新，跨文件取 `ts >= best.ts`；输出为 `scan()` 返回值上的 `quota` 字段 |

**去重**：`payload.response_id` 集合——同一线程归档后会同时出现在 `sessions/`
与 `archived_sessions/`。**全零占位行在去重之前丢弃**，防止占位行先占用
response_id、使同 id 的真实记录被误去重（这是 data-accuracy 测试专门回归的已知问题）。

**配额窗口**（`quotaWindows`）：`primary` → `{kind:"session", label:"5-hour"}`，
`secondary` → `{kind:"weekly", label:"Weekly"}`；`used_percent` 必须为有限数否则
跳过；clamp 0–100；`resets_at` 为 epoch **秒**（>1e11 的值按毫秒防御）。
无数据 → `{available:false, reason:"no_data", windows:[]}`。

**主动轮询**：rollout 只在 Codex CLI 运行时产生，在其他
客户端（omp、IDE 插件等）消耗同一账号额度时快照会变旧。`/api/quota?tool=codex`
会（60s 节流）用 `~/.codex/auth.json` 的 OAuth token 请求
`GET https://chatgpt.com/backend-api/wham/usage`（401 时用 refresh_token 换新并
回写 auth.json），成功快照持久化到 `~/.tokenpulse/quota-estimator/`；合并
rollout 快照与轮询快照按 `fetchedAt` 取新，失败静默回退。

**额度测算样本**：与卡片只取最新快照不同，解析器还把每个 `rate_limits` 的双窗口快照
按原始时间写入 `quotaSamples` 并持久化到 `~/.tokenpulse/quota-estimator/`，供等效 Token 容量测算。

**会话/项目**：`payload.session_id || payload.thread_id || 文件名`；project =
turn 的 `cwd`。

---

## 4. Claude Code（`claude-code`）

**扫描**：`<home>/projects/` 递归 `*.jsonl`；只解析 `type === "assistant"` 行的
`message.usage`。

**归一化要点**：

- Anthropic 口径 **`input_tokens` 不含缓存**，`inputOther` 原样；`cacheRead =
  cache_read_input_tokens`；`cacheCreate = cache_creation_input_tokens`，并解析
  `usage.cache_creation` 下的 `ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`
  （兼容 `ephemeral_*_write_tokens`）分档计费，若总量为 0 则回退两档之和。
- **去重**：key = `` `${message.id}|${obj.requestId || ""}` `` —— `claude
  --resume/--continue` 会把旧回合复制进新 transcript 文件。无 `message.id` 的行
  不去重直接计数。
- time = `Date.parse(obj.timestamp)`；project = `obj.cwd`（缺失回退编码目录名
  如 `D--proj`）；session = `obj.sessionId`（缺失回退文件名去 `.jsonl`）。
- **不提供额度**：Claude Max/Pro 的限额对本地文件不可见（设计使然）。

---

## 5. dsh / DeepSeek Harness（`dsh`）

**扫描**：`<home>/sessions/` 下 `.jsonl.zstd` 与 `.jsonl`。

**解压**：`.zstd` 为**多帧拼接**，内置原生 `zstd` 解码器逐帧解码，单文件损坏仅记录诊断并跳过，**不抛异常**（明文 `.jsonl` 仍可读）。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `type === "session"`（首行会话头） | 取 `obj.id` 与 `obj.cwd` 作为 session / project；缺失回退目录名 |
| `type === "assistant/message"` | `data.usage.{inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens}`；DeepSeek 口径 **inputTokens 不含缓存**，`inputOther` 原样 |

**去重**：`message.id`。

**模型身份**：`message.source.model` 为原始路由码（如 `dfmodel`），
`message.source.provider`（如 `qodercn`）经 `crates/dm-core` 模型身份映射解析；
`modelResolved = identity.pricing_key` 或原始值。dsh 是唯一写 `modelProvider`
字段的 provider。

**无配额**（provider-snapshots 无配额数据）。

---

## 6. Oh My Pi / omp（`omp`）

**扫描**：`sessionsRoot` 树下所有 `.jsonl`（递归，含 subagent 子会话——它们写在父会话同名
artifact 目录里，即 `<bucket>/<会话文件名去 .jsonl>/<child>.jsonl`）。
home 按实际 sessions 位置选择：新 `~/.omp/agent` 只有配置而没有 sessions 时，会继续回退到
旧 `~/.pi/agent/sessions`，避免迁移期间隐藏历史用量。

**文件格式**（上游 `@oh-my-pi/pi-coding-agent` src/session）：首行是 256 字节定宽
title 槽（`{type:"title",...,pad}`，合法 JSON 但非 header）；其后为
`{type:"session",version:3,id,timestamp,cwd}` 头 + 逐行 entry。
无 session 头的 `.jsonl`（artifact 杂物）整体跳过。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `type === "session"` | 取 `id` / `cwd` 作为 session / project |
| `type === "message"` 且 `message.role === "assistant"` | `message.usage.{input, output, cacheRead, cacheWrite}`；模型/厂商取 `message.model/provider`；时间取 `message.timestamp`（epoch ms） |
| `type === "model_usage"` | 会话外模型调用（如标题生成）的 `usage`，同样计费 |
| `toolResult`（含 task 子代理聚合 `details.usage`） | **跳过**——子代理会话有自己的 .jsonl，计入会双算 |

pi 口径 `input` **不含**缓存（`totalTokens` 为四项之和），`inputOther` 原样。
omp 自记的 `usage.cost` 是美元，不采用——费用统一经由 `dm-core` 人民币表计算。

**去重**：`/fork` 会把全部历史（entry id 与 timestamp 原样）复制进新文件，
按 `id|timestamp` 全局去重（entry id 是短 hex，单用 id 可能跨会话碰撞）。
全零 usage 占位条目在进入去重前跳过。

**无配额**。

---

## 7. Grok Build / Cursor（`cursor`）

Cursor 已统一更名为 **Grok Build**，采集器保留工具 ID `cursor` 以兼容既有数据库、同步摘要与显隐设置，并同时整合**两条数据源**：

1. **本地 CLI 逐轮用量**：
   Grok Build 2.0 CLI（`grok` / `agent-host`）在
   `~/.grok/agent-host/sessions/<sessionId>/usage.json`（Windows 上也会在未启用对应 WSL
   同步对端时扫描 `\\wsl.localhost\...\.grok\agent-host\sessions`）保存逐轮精确用量。
   采集器结合同目录 `meta.json` 解析：
   - `inputTokens`（OpenAI 口径含缓存）拆分：`inputCacheRead`、`inputCacheCreation`、`inputOther`；
   - `outputTokens`（已含 `reasoningTokens`）；
   - `modelCalls`（真实 `requests`）与 `workspacePaths[0]`（工作区归属），无须假定缓存命中。

2. **账号级云端汇总接口（桌面端与独立 Linux/macOS）**：
   桌面端（`build-desktop` / `Cursor.exe`）本地不落盘 token，需请求：

   ```
   POST https://cursor.com/api/dashboard/v2/query-daily-usage
   Body: { startTime, endTime, scope: "user", groupBy: ["model"] }
   ```

   **凭据链**：
   - **Windows**：从 `%APPDATA%\Cursor\User\globalStorage\state.vscdb` 的 `ItemTable` 读取
     `cursorAuth/accessToken`（`cursor-safe-storage:v1:<base64>`），并借 PowerShell
     `ProtectedData::Unprotect` 解封 `%APPDATA%\Cursor\Local State` 中的密钥后 AES-256-GCM 解密；
     若桌面库缺失则回退至 `~/.grok/auth.json`（`cursor::session`）。
   - **非 WSL Linux / macOS**：直接读取 `~/.grok/auth.json` 中的 `cursor::session`。
   - **WSL（默认跳过云端）**：同一机器上的 Windows 已拉取账号总量，WSL 默认只采本地 `usage.json`
     以避免合并视图双算（设 `CURSOR_ALLOW_WSL_CLOUD=1` 可强制启用）。

**防双算与口径规则**：

- **云端残余对账**：对于每个 `(day, model)`，先扣除本机扫到的本地 `usage.json` Token 以及多设备同步对端已上报的实测 CLI Token（`req > 0`），仅将**残余部分**生成云端估算行（`requests = 0`、假定 90% 缓存命中、标记 `cacheAssumed` 与「估算」）。
- **纯 CLI 行不做假定**：仅来自 `usage.json` 的记录与统计组保留真实请求数与真实缓存命中率，不再强行标「假定 90%」。
- 历史上限仍受 `cursor.com` 31 天窗口限制；两台均跑云端接口的桌面设备开启同步时仍会重复计数。

**缓存策略**：结合本地 `~/.tokenpulse/` 下的 Cursor 缓存（可用 `TOKENPULSE_CURSOR_CACHE` 覆盖，兼容 `DORAMONITOR_REWRITE_CURSOR_CACHE`）与本地 `usage.json` 增量扫描，后台节流刷新云端缓存。

---

## 8. Antigravity（`antigravity`）

Google Antigravity（App / IDE / CLI 合并为**一个**工具）。

**扫描的数据根**（统一聚合为单个 `antigravity` 工具）：

- `~/.gemini/antigravity/conversations`（Windows App / IDE / hub）
- `~/.gemini/antigravity-cli/conversations`（Windows CLI，`agy`）
- `~/.orca/agy-sessions/<hash>/conversations`（运行期动态发现新建子目录）
- `\\wsl.localhost\<发行版>\<home>\.gemini\antigravity(-cli)\conversations`
  （每一个 WSL 发行版的 root 与 `/home` 下所有用户；发行版列表读注册表，
  不启动任何发行版）

每个会话一个 SQLite。直接读库覆盖 CLI 会话、客户端关闭时也能工作、不依赖
运行中 App 已加载哪些会话。字段号来自语言服务器内嵌的 protobuf 描述符：

- `steps.metadata`（CortexStepMetadata）：field 1 = created_at（Timestamp 子消息）、
  field 9 = model_usage（ModelUsageStats）。
- `gen_metadata.data`：外层 field 1 = ChatModelMetadata；其中 field 4 = usage、
  field 19 = response_model、field 21 = model_display_name（模型菜单显示名）。
- `ModelUsageStats`：field 1 = model 枚举、2 = input、3 = output（含思考）、
  4 = cache write、5 = cache read、7 = message id。

**归一化要点**：

- `input`（field 2）**不含** cache read（field 5）——同一条请求里缓存读取可以
  超过输入本身，Anthropic 口径，`inputOther` 原样。
- **模型身份**（两层，这是该数据源优于 transcript.jsonl 的关键）：
  1. `gen_metadata` 按 message id 给出权威模型名：display name 给人看
     （如 `Gemini 4 Hydrogen (High)` → 采集时自动剥离 `(XHigh)` / `(High)` /
     `(Medium)` / `(Low)` / `(Thinking)` / `(Orchestrator)` 等思考与角色后缀，
     统一合并为 `Gemini 4 Hydrogen`），response_model 给计价用（`gemini-4-hydrogen`）——
     **覆盖所有会话**，包括 2026-11 前 transcript 完全不带 model 字段的旧会话。
  2. 无自己 generation 记录的步骤（压缩检查点）按 usage 携带的 model 枚举，
     映射到该枚举在同一会话里的 generation 名称。
- **编排（Orchestrator）会话**：response_model 只是角色
  （`gemini-pro-orchestrator` / `gemini-flash-worker-agy`），display name 才说
  实际跑了哪个模型并计价（`Gemini 4 Hydrogen (Orchestrator)` → 模型名
  `Gemini 4 Hydrogen`、计价键 `gemini-4-hydrogen`；`Orchestrator (Carbon)` /
  `(Argon)` → 剥离编排包装后为 `Carbon` / `Argon`，计价键 `carbon` / `argon`，
  价目表对裸家族名有对应行）。
- **去重**：message id。Antigravity 每次 generation 只写一条 ModelUsageStats，
  检查点不会重复同一 id——跨扫描、**跨数据根**都稳定（同一会话在 App 与 CLI
  两侧续跑时，同一 message id 不会双算）；全零 usage 的检查点步在去重前丢弃。
- **锁定的库**：仍在运行的会话持有写锁，直接 open 报 `database is locked`
  （WSL 的会话几乎全处于该状态——它们的 agy 一直在跑）。此时像 Cursor 适配器
  一样，把 db + `-wal` + `-shm` 复制到临时目录后只读打开**副本**，绝不写原文件。
- 会话/工作区：各数据根下 `conversation_summaries.db`（只读）的
  `conversation_summaries` 表按 `conversation_id` 取 `workspace_uris` 第一项，
  file URI 解码（`file:///d%3A/x` → `d:/x`）作为 project；缺库/空表时 project
  为 null，不影响采集。
- 读 BLOB 时以字节数组形式提取并解码 protobuf。
- **WSL 对端自动去重**：若 Windows 已启用同步且某 WSL 发行版自身的 TokenPulse 对端（`remote-cache/<设备名>.json`）已上报 `antigravity` 用量，Windows 采集器会自动跳过该 WSL 发行版的 `\\wsl.localhost` 扫描，避免「合并」视图双算或把 WSL 用量归到「本机」；设置 `ANTIGRAVITY_INCLUDE_WSL=1` 可强制保留。
- **增量探测**：同时监听/探测 `conversations/*.db`、活动中的 `*-wal` 与 `conversation_summaries.db`（含 `-wal`），确保运行中会话的新增量即时失效重扫。
- **工作区与模型归并**：统一规范化 Windows 盘符路径（`d:/proj` → `D:\proj`），使 Antigravity 解码出的 `file://` URI 与其他工具的 cwd 工作区自动合并；模型统计按基础模型归并，不分思考或编排档位（`(XHigh)` / `(High)` / `(Medium)` / `(Low)` / `(Thinking)` / `(Orchestrator)` 统一并入同一基础模型）。
- **本机 hub 配额**：读取
  `~/.gemini/antigravity/daemon/hub_*.json`，对仍存活的 language server / `agy --hub`
  进程在 `127.0.0.1` 上调用 Connect-RPC `GetUserStatus` /
  `RetrieveUserQuotaSummary`（CSRF：`x-codeium-csrf-token`）。默认**不**调用外部命令行，仅在用户显式开启实验性开关 `enableAgyCliQuota` 且没有可用的本地守护进程额度时，以 15 分钟冷却与串行互斥方式兜底调用 `agy usage --json`。
  - WSL 内带 `.host` 伴随文件的 IDE `ls_*.json` 属于宿主会话，跳过该探测及来源不明的旧 `hub-rpc` 缓存。WSL 独立 CLI 登录需要在该节点启用上述兜底开关；采集器优先从 `agy` 本地身份/日志解析经过验证的账号标识并按 24 小时 TTL 只读探测订阅等级（`planType`），未提供可验证身份时按安装实例隔离采样和摘要，绝不误并不同官方账户。历史 `samples.jsonl` 保持非破坏性只读过滤。
  - 额度模块注册 `antigravity`（`quotaProvider: antigravity`，`estimation: true`）。
  - UI 展示全部 bucket（Gemini / Claude / Argon …）；仅 **Gemini 5h → session**、
    **Gemini weekly → weekly** 写入采样并参与等效额度估算（用量只计
    `tool=antigravity` 的 Gemini 系模型）。
  - Antigravity / IDE 未运行时返回 `hub_not_running` / `hub_not_found`，首页与额度页提示打开应用。

**两个环境变量**：`ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` 可把采集钉在
某一（两）个显式目录（测试与排查用）；不设时自动聚合上述全部根。

---

## 9. 通用模型身份（`crates/dm-core`）

多个工具（尤其 dsh）记录的是**内部路由码**而非真实模型 id。`crates/dm-core` 中的模型身份映射是唯一映射点：

- `QODER_DISPLAY_NAMES`（上游路由码，dsh 等复用）：`dfmodel`→DeepSeek-V4.1-Flash、
  `dmodel`→DeepSeek-V4-Pro、`qfmodel`→Qwen3.8-Flash、`qmodel`→Qwen3.7-Plus、
  `qmodel_latest`→Qwen3.7-Max、`qmodel_preview`/`q35model_preview`→Qwen3.8-Max-Preview、
  `q35model`→Qwen3.5-Plus、`q36fmodel`→Qwen3.6-Flash、`gmodel`→GLM-5、
  `gm51model`→GLM-5.2、`kmodel`→Kimi-K2.7-Code、`mmodel`→MiniMax-M3；
  路由档位 `auto/efficient/lite/performance/ultimate` 只命名不定价。
- `EXTRA_DISPLAY_NAMES`：`hy3/hy3-x`→Hy3、`hy4-preview`→Hy4 Preview、
  `deepseek-flash` 等、以及 Kimi Code 计划 id `kimi-for-coding`→"K2.8 Preview"、
  `kimi-for-coding-highspeed`→"K2.7 Code Highspeed"。
- `PRICING_KEYS`：路由码 → 计费 id（如 `qfmodel`→`qwen3.8-flash`、
  `kimi-for-coding`→`kimi-k2.7-code`）。**每个有显示名的模型码必须有计价键**
  （否则会回退到 Kimi K2.6 回退价——这是测试强制守护的回归）。
- 解析规则：大小写不敏感；`provider:code`、`vendor/code` 取尾段；
  **未映射码原样透传**（`known: false`），绝不消失或抛错。

## 10. 增量采集与文件监听（`dm-collect` + `dm-server/src/watcher.rs`）

每个工具采集器声明自己的"源文件集"用于 stat 探测：

| provider | 探测文件 |
| --- | --- |
| kimi-code | `sessions/` 下所有精确名 `wire.jsonl` |
| zcode | `cli/db/db.sqlite` 单文件 |
| codex | `sessions/` + `archived_sessions/` 下 rollout 后缀文件 |
| claude-code | `projects/` 递归 `*.jsonl` |
| dsh | `sessions/` 下 `.jsonl.zstd` + `.jsonl` |
| omp | `sessionsRoot(home)` 下递归 `*.jsonl` |
| antigravity | 所有非覆盖跳过的根的 `conversations/*.db`、活动 `*-wal` 与 `conversation_summaries.db`（含 `-wal`） |
| cursor | 本地 `usage.json` + 云端缓存按 TTL 节流刷新 |

文件戳 = 路径 + mtimeMs + size；数量、路径、存在性任一变化即触发该工具增量重扫，其余工具跳过。日常由 `notify` 原生文件系统事件（`watcher.rs`）防抖触发增量入库；对不支持原生监听的路径（如 SQLite/WSL UNC）每 30 秒轮询，同时按 `scanIntervalSec`（默认 300 秒，可在设置中调整）执行周期性兜底校验。
