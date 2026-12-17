# 数据源与采集（Tools）

TokenPulse 支持 8 个 AI 编码工具，采集器实现位于 `crates/dm-collect`。注册表为 `crates/dm-collect/src/source.rs` 的 `SOURCES`
（与 `dm-core` 的 `Tool::ALL` 一一对应），按 Codex、Kimi Code、Claude Code、dsh、omp、ZCode、Grok Build（工具 ID `cursor`）、
Antigravity 的显示顺序排列。本文说明数据根解析、扫描文件、解析事件、token 归一化口径、首字延迟采样、去重规则、会话元数据与
增量机制。模型厂商（provider）与 AI 工具（tool）是不同概念：同一厂商模型可以出现在多个客户端中。

## 通用约定（所有工具采集器共享）

- **采集器不存储费用**。`dm-collect` 产出 `dm-core::Record`（`crates/dm-core/src/lib.rs`），费用在查询阶段由
  `dm-core::Pricer` 计算（见[计价体系](./pricing.md)）。记录形状：

  ```js
  {
    tool,                 // Tool 枚举："codex" | "kimi-code" | "claude-code" | "dsh" | "omp" | "zcode" | "cursor" | "antigravity"
    time,                 // epoch 毫秒；0 表示未知
    day,                  // 本地日历日 "YYYY-MM-DD"
    model,                // 原始模型字符串
    modelDisplay,         // 显示名（价目目录 displays 或用户 modelAliases）
    modelResolved,        // 计价键，如 "qwen3.8-flash"
    workspaceKey, workspaceName,   // 缺失时为 "__unknown__" / "未知工作区"
    session,              // 会话 id，可为空
    nativeId,             // 原生记录 id，用于去重，可为空
    inputOther, output, inputCacheRead, inputCacheCreation,   // Tokens（四项互斥）
    cacheCreationShort, cacheCreationLong,                    // 可选：按 TTL 分档的缓存写入
    requests: 1,
    metadata: {
      device,             // WSL 设备作用域 id，如 "wsl:<distro>:<id>"；本机为空
      modelProvider,      // dsh / omp 写入
      reasoningEffort,    // 规范化后的思考等级
      latencyMs, firstTokenMs, durationMs,
      latencyApprox, ttftApprox,
      credits, estimatedRequests,
      sourceCostEstimated, // 仅 Cursor 账号缓存行为 true
    },
  }
  ```

- **只读元数据**：采集器不解析消息正文、工具参数、提示词或任何凭据。Kimi 的 `config.toml` 只读取
  `[models."alias"]` 下的 `model` 与 `display_name` 两个键。会话正文仅在用户打开会话预览时由
  `crates/dm-server/src/session_preview.rs` 按需只读提取（见「会话预览与 Kimi 会话操作」）。
- **全零 usage 在去重之前丢弃**：Codex、Claude Code、dsh、omp、ZCode、Antigravity、Grok Build 的解析器在
  token 四项之和为 0 时直接跳过。Kimi 的 `usage.record` 不做该过滤，按值签名入库。
- **工作区键规范化**（`Workspace::from_path`）：Windows 盘符路径统一为大写盘符加反斜杠
  （`d:/proj` → `D:\proj`），其余路径去除尾部 `/`；显示名取路径最后一段。
- **数据根解析顺序**（`crates/dm-server/src/usage_paths.rs` 的 `Settings::locations_with_scopes` 与
  `native_locations`）：`DORAMONITOR_REWRITE_<工具>_HOME` 环境变量 → `config.json` 的 `sources[<工具>]` →
  该工具的原生环境变量（下文「legacy env」）→ 默认目录。路径支持 `~` 前缀展开。
- **SQLite 只读**（`crates/dm-collect/src/sqlite.rs` 的 `read_db`）：无 `-wal` 或 `-wal` 为空的库直接以
  `immutable=1` URI 只读打开；否则先尝试只读打开，遇到打开或锁错误时把库连同 `-wal`、`-shm` 复制到临时目录，
  对副本以读写模式打开查询，绝不写原文件。
- **增量与解析状态**：每个源文件在 `source_files` 中保存轻量检查点（文件 mtime、size、依赖文件戳、解析游标与
  序列化后的解析器状态）。检查点载荷由 `crates/dm-collect/src/codec.rs` 编码：JSON 不小于 160 字节且 zstd 压缩后更小时
  使用魔数 `DMC1` 的 zstd 封装，否则使用魔数 `DMC0` 的原始 JSON。`PARSER_VERSION`（`lib.rs`，当前 11）变化时
  该工具全部文件重新解析。

### 首字延迟采样

首字延迟（TTFT）表示从请求发出到收到首个有效输出 Token 的毫秒数，写在记录的 `metadata.firstTokenMs`；
`metadata.ttftApprox` 为 true 表示该值由日志事件估算。只有 Claude Code、Codex、dsh、Antigravity 四个采集器提供首字时间，
omp 只提供总时长，Kimi Code、ZCode、Grok Build 不提供时间信息。各采集器的取值方式见对应小节。

计入平均 TTFT 的样本条件（`dm_core::ttft_contribution`，`crates/dm-core/src/lib.rs`）：记录对应一次实际请求
（`requests == 1` 且 `estimatedRequests == 0`），且首字延迟在 1 到 600,000 毫秒之间（含两端，
`MAX_PLAUSIBLE_TTFT_MS`）。缺少首字时间或超出范围的记录仍计入 token 与费用，只是不参与 TTFT 平均。

每个有效样本为日汇总（见[架构](./architecture.md)的「平均 TTFT 预聚合」）贡献一次计数与对应毫秒数，估算样本另计入
`ttft_approx_count`。查询接口输出 `avgTtftMs`、`avgTtftApprox` 与 `ttftSampleCount`（`crates/dm-server/src/usage_query.rs`），
`avgTtftApprox` 仅在全部样本都是估算值时为 true。

输出速度同样由采集器时间信息推导：`dm_core::speed_contribution` 优先使用 `durationMs`，否则使用
`latencyMs − firstTokenMs`（二者均为正且前者更大时），再否则使用 `latencyMs`；折算速度超过 10,000 token/s 的记录
视为中继突发，不计入平均。

## provider 总表

| id | 显示名 | 主色 | 默认目录 | legacy env | WSL 附加根 | 数据形态 |
| --- | --- | --- | --- | --- | --- | --- |
| `codex` | Codex | `#10A37F` | `~/.codex` | `CODEX_HOME` | `<home>/.codex` | JSONL rollout（可 zstd 压缩） |
| `kimi-code` | Kimi Code | `#00A0E9` | `~/.kimi-code` | `KIMI_CODE_HOME` | `<home>/.kimi-code` | JSONL 事件流 |
| `claude-code` | Claude Code | `#D97757` | `~/.claude` | `CLAUDE_CONFIG_DIR` | `<home>/.claude` | JSONL |
| `dsh` | dsh | `#4D6BFE` | `~/.dsh` | `DSH_HOME` | `<home>/.dsh` | JSONL（可多帧 zstd） |
| `omp` | Oh My Pi | `#D946EF` | `~/.omp/agent` | `PI_CODING_AGENT_DIR` | `<home>/.omp/agent` | JSONL |
| `zcode` | ZCode | `#3B82F6` | `~/.zcode` | `ZCODE_HOME` | `<home>/.zcode` | SQLite |
| `cursor` | Grok Build | `#E8710A` | `~/.grok` | `GROK_HOME` | `<home>/.grok` | 本地 `usage.json` + 账号缓存 |
| `antigravity` | Antigravity | `#1A73E8` | `~/.gemini` | `GEMINI_CLI_HOME` | 见第 8 节 | SQLite（每会话一个） |

主色定义见[设计配色](./design-colors.md)。「WSL 附加根」中的 `<home>` 为 `\\wsl.localhost\<发行版>\<用户目录>`。

**WSL 发现**（Windows 专属，`usage_paths.rs`）：

- `registered_wsl_distro_names` 执行 `reg.exe query HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss /s /v DistributionName`
  读取已注册发行版，排除 `docker-desktop*` 与 `rancher-desktop*`；不启动任何发行版。
- `readable_distro_homes` 取每个发行版的 `root` 与 `/home` 下所有可读子目录作为用户目录。
- 仅当 `includeWsl` 为真（`config.json` 的 `includeWsl`，或环境变量 `TOKENPULSE_INCLUDE_WSL` /
  `DORAMONITOR_REWRITE_INCLUDE_WSL` 取 `1`/`true`/`yes`/`on`）时，除 Antigravity 与 Grok Build 外的工具才会追加
  `<home>/<默认目录>`，且要求该目录存在。若某发行版内的 TokenPulse 对端已上报该工具的用量，则跳过该发行版的本地扫描，
  避免重复计数。Antigravity 与 Grok Build 的 WSL 规则见各自小节。
- 来自 WSL 根的记录带有 `metadata.device = "wsl:<发行版>:<设备id>"`；设备 id 优先取该用户目录下
  `.tokenpulse/device-id`（兼容 `.doramonitor-rewrite/`、`.doramonitor/` 下的同名文件），否则由发行版名与用户目录哈希生成。
- `watcher.rs` 的 `is_wsl_unc_path` 识别 `\\wsl$\` 与 `\\wsl.localhost\` 前缀，这类路径不支持原生文件监听，改为轮询。

**可用性判定**（`Source::discover` 返回 `SourceUnavailable` 时该工具保留上次入库快照）：

| 布局 | 工具 | 判定依据 |
| --- | --- | --- |
| Transcript | codex / kimi-code / claude-code / dsh / omp | 任一扫描目录存在（可为空目录） |
| UsageDb | zcode | `cli/db/db.sqlite` 存在 |
| Conversations | antigravity | 任一会话根下存在 `conversation_summaries.db`、`brain/<id>/.system_generated/logs/transcript.jsonl` 或 `conversations/*.db` |
| Grok | cursor | `agent-host/sessions/**/usage.json`（深度 2）或账号缓存文件存在 |

递归遍历时只跳过 `node_modules` 目录。

---

## 1. Kimi Code（`kimi-code`）

**扫描**：`<home>/sessions/` 下文件名精确为 `wire.jsonl` 或 `state.json` 的文件（不递归进入 `node_modules`）。
路径形如 `sessions/<workspace>/session_<id>/wire.jsonl` 或 `.../agents/<agent>/wire.jsonl`；归档会话位于
`sessions/.kcd-archive/<workspace>/session_<id>/`，解析器据此标记 `archived`。工作区目录名需匹配
`wd_<name>` 或 `wm_<uuid>`，会话目录名需匹配 `session_<8 位以上十六进制或连字符>`，否则不生成会话元数据。

**会话元数据**：同目录 `state.json` 提供 `title`、`workDir` / `cwd`、`createdAt`、`updatedAt`；
`workspaces.json` 的 `workspaces[<id>]` 提供 `root` 与 `name`，仅当 `root` 与记录工作区键一致时用 `name` 作为显示名。

**解析的事件**（`crates/dm-collect/src/kimi.rs`）：

| 事件 | 处理 |
| --- | --- |
| `profile.bind` | 以默认配置替换该 `agentId` 的条目，再应用事件中的思考字段 |
| `config.update` | 仅更新事件给出的字段；只改 `modelAlias` 时保留原等级。`thinking: false`，或 `thinkingEffort` 为 `null`、空串、`default`、`auto`、`none`、`off`、`disabled` 时清除等级 |
| `usage.record` | 唯一计费来源。仅统计 `usageScope` 为 `turn` 或缺失的记录。读取 `usage.inputOther / output / inputCacheRead / inputCacheCreation`，以及可选的 `inputCacheCreationShort` / `inputCacheCreationLong` |
| `context.append_loop_event` 且 `event.type === "tool.call"` | 产生工具事件（`ToolEvent`，仅记录日与事件名，不参与请求数与费用）。时间取事件 `time`，缺失时取 `event.time` |

**思考等级**按 `agentId` 独立追踪。请求自身的 `thinkingEffort` 优先；其次 `reasoningEffort` / `effort`；再次该 agent 的配置等级；
都没有且请求标记 `thinking: true` 时记为 `thinking`。等级经 `dm_core::normalize_reasoning_effort` 规范化为小写。

**模型身份**：

1. `config.toml` 的 `[models."<alias>"]` 表读取 `model` 与 `display_name`；命中别名时 `modelResolved` 取 `model`，
   `modelDisplay` 取 `display_name`。环境变量 `KIMI_MODEL_NAME`（非空时）注入为别名 `__kimi_env_model__`，
   其 `model` 取 `KIMI_MODEL_ID`（缺失时取 `KIMI_MODEL_NAME`），显示名取 `KIMI_MODEL_NAME`。
2. 未命中别名的模型取 `/` 后的裸段，显示名由价目目录的 `displays` 解析（`dm_core::model_display`）。
   别名解析与 `workspaces.json` 的内容计入解析器身份，二者变更会触发该工具全量重扫。

**去重**：Kimi Code fork 会话会逐字节复制父 `wire.jsonl`，而 `usage.record` 没有唯一 id，因此
`time` 非零的记录按值元组签名去重：`[time, inputOther, output, inputCacheRead, inputCacheCreation, model]`
（`lib.rs` 的 `Signature::Kimi`，键命名空间前缀为 1）。`time` 为 0 的记录不参与去重，按文件内序号入库。

**增量**：JSONL 游标续读（见第 10 节）；按 mtime 顺序处理文件。

---

## 2. ZCode（`zcode`）

**数据源**：`<home>/cli/db/db.sqlite` 表 `model_usage`（`crates/dm-collect/src/zcode.rs`），SQL：

```sql
SELECT m.rowid, CAST(m.model_id AS TEXT), CAST(m.session_id AS TEXT),
       CAST(m.input_tokens AS INTEGER), CAST(m.output_tokens AS INTEGER),
       CAST(m.reasoning_tokens AS INTEGER), CAST(m.cache_creation_input_tokens AS INTEGER),
       CAST(m.cache_read_input_tokens AS INTEGER), CAST(m.started_at AS INTEGER),
       CAST(s.directory AS TEXT)            -- session 表无 directory 列时为 NULL
FROM model_usage m
LEFT JOIN session s ON s.id = m.session_id
WHERE m.started_at < 20000000000000
ORDER BY m.started_at DESC
```

**会话目录**：另从 `session` 表读取 `time_deleted IS NULL` 的行（`directory`、`cwd`、`owner_project_path`、`title`、
`time_created`、`time_updated`、`time_archived` 为可选列），生成会话目录（`catalog`），工作区依次取 `directory`、`cwd`、
`owner_project_path` 中第一个非空值。

**归一化要点**：

- 时间：`started_at` 小于 1e11 视为秒并乘 1000（`epoch_ms`）。
- `input_tokens` 是总输入（含缓存）。`cacheRead = clamp(cache_read, 0, input)`；
  `cacheCreate = clamp(cache_creation, 0, input − cacheRead)`；`inputOther = input − cacheRead − cacheCreate`。
- 输出：`output_tokens > 0` 时用之，否则用 `reasoning_tokens`。
- session = `session_id`；project = `session.directory`；无 `session` 行的记录归入未知工作区。

**去重**：`rowid` 仅在本库内唯一，账本键为「库路径 + rowid」（键命名空间前缀 2），`nativeId` 记为 `zcode:<rowid>`。
`db.sqlite` 的检查点依赖 `-wal` 文件的戳，`-wal` 变化即重新解析。

---

## 3. Codex（`codex`）

**扫描**：`<home>/sessions/**` 与 `<home>/archived_sessions/**` 下后缀为 `.jsonl`、`.jsonl.zst`、`.jsonl.zstd` 的 rollout 文件。

**解压**：`zstd::stream::read::Decoder` 流式解码（`Format::ZstdSnapshot`），每次变更从头重放该文件，不保存续读游标。

**会话元数据**：`session_meta` 头提供会话 id（`payload.thread_id`，缺失时 `payload.id`）、`cwd`、`title`、创建与更新时间；
位于 `archived_sessions` 下的文件标记 `archived`。同一文件出现不同 id 的头时放弃该文件的会话元数据。
血缘字段 `parent_thread_id` / `forked_from_id` / `source` / `thread_source` 解析为 `SessionRelation`
（`sessionOrigin` 取 `guardian`、`fork`、`routine`、`subagent` 之一，否则 `user`），仅用于描述，不汇总用量。

**解析的事件**（`crates/dm-collect/src/codex.rs`）：

| 事件 | 处理 |
| --- | --- |
| `session_meta` | 会话头，见上 |
| `turn_context` | 提供 `payload.turn_id → {model, cwd, effort}`；模型取 `payload.model` 或 `payload.info.model` |
| `thread_settings_applied` | 更新文件内最新模型 |
| `token_usage_record` | 唯一计费来源：`payload.usage.{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens}`。OpenAI 口径 input 含缓存，`inputOther = max(0, input_tokens − cached_input_tokens)`；`cache_write_input_tokens` 写入 `inputCacheCreation`，不区分 TTL |
| 时间事件 | `response_item`（用户消息、reasoning / assistant 消息 / `*_call`、`*_output`）、`event_msg` 的 `user_message`、`item_completed`（`Reasoning` / `AgentMessage`）、`task_started` / `turn_started`、`task_complete` / `turn_complete` / `turn_aborted`，仅用于计时，不产生记录 |

记录模型依次取 `payload.model`、对应 turn 的模型、文件内最新模型；工作区取 turn 的 `cwd`，缺失时沿用文件内最新 `cwd`。
session 依次取 `payload.thread_id`、文件会话 id、`payload.session_id`，最后回退文件名去后缀。

**TTFT**：请求起点取该 turn 内最近的用户消息或工具输出时间；首个输出取 reasoning、assistant 消息、工具调用或
`item_completed` 中最早的时间（`item_completed` 优先用其 `started_at_ms`）；终点为 `token_usage_record` 的时间戳。
`latencyMs = 终点 − 起点`，须在 100 毫秒到 1 小时之间；`firstTokenMs = 首个输出 − 起点`，须在 1 到 `latencyMs` 之间。
存在耗时即标记 `latencyApprox`，存在首字时间即标记 `ttftApprox`。若期间有工具结果介入则不计时。

**去重**：`payload.response_id`（`Signature::Codex`，键命名空间前缀 0）。同一线程归档后会同时出现在 `sessions/` 与
`archived_sessions/`，全零占位行在去重之前丢弃。无 `response_id` 的记录按文件内序号入库。

**配额**：Codex 的额度快照不在采集器中处理，由 `crates/dm-server/src/quota/collect.rs` 读取 rollout 中的 `rate_limits`
（`primary_window` → `session` 窗口「5-hour」，`secondary_window` → `weekly` 窗口「Weekly」，`used_percent` 限幅 0–100），
并在启用 OAuth 时用 `<home>/auth.json` 的 `tokens.access_token` 请求
`https://chatgpt.com/backend-api/wham/usage`（`FETCH_CACHE_TTL` 60 秒），结果缓存到数据目录的 `codex-quota.json`。

---

## 4. Claude Code（`claude-code`）

**扫描**：`<home>/projects/` 递归 `*.jsonl`；只解析 `type === "assistant"` 行的 `message.usage`。

**归一化要点**：

- Anthropic 口径 `input_tokens` 不含缓存，`inputOther` 原样；`inputCacheRead = cache_read_input_tokens`；
  `inputCacheCreation = cache_creation_input_tokens`。
- `usage.cache_creation` 为对象时读取 `ephemeral_5m_input_tokens` / `ephemeral_5m_write_tokens` 与
  `ephemeral_1h_input_tokens` / `ephemeral_1h_write_tokens`，分别写入 `cacheCreationShort` / `cacheCreationLong`；
  `cache_creation_input_tokens` 为 0 时以两档之和作为写入总量。
- time = `timestamp` 的 RFC 3339 解析；project = 事件 `cwd`（缺失时为编码目录名）；session = 事件 `sessionId`
  （缺失时为文件名去 `.jsonl`）。
- 思考等级依次取事件的 `effort`、`thinkingEffort`、`reasoningEffort`，`message.effort`，`message.output_config.effort`，
  同一 `message.id` 之前观察到的等级；都没有但存在 thinking 内容块或 `thinkingDurationMs > 0` 时记为 `thinking`。

**TTFT**（`crates/dm-collect/src/claude.rs` 的 `Window::timing`）：仅对 `apiBlockIndex` 为 0 或缺失的首个块建立时间窗口。
请求起点取以下两者的较大值：沿 `parentUuid` 链回溯到第一个非 `attachment` 节点的时间；`requestRef` 对应
`api-request` 事件的时间。终点为同一 `message.id` 最后一个 assistant 块的时间。`latencyMs` 须在 100 毫秒到 1 小时之间；
当首块 `content[0].type === "thinking"` 且带 `thinkingDurationMs` 时，
`firstTokenMs = 首块时间 − thinkingDurationMs − 起点`。窗口时间变化时，对本次扫描已入库的记录直接更新，对先前已提交的记录
发出 `TimingPatch`（`latencyMs`、`firstTokenMs` 及其 approx 标记）原地更新。

**会话元数据**：会话 id 为文件名主干；标题取 `custom-title` / `custom_title` 事件的 `title`，或 `queue-operation`
且 `operation === "set_title"` 的事件。`sessionId` 与文件名不一致的行属于 fork 复制内容，不用于会话元数据。

**去重**：`message.id` 与 `requestId` 以 `|` 拼接（`Signature::Native`，键命名空间前缀 4）；无 `message.id` 的行不去重。
`claude --resume/--continue` 会把旧回合复制进新 transcript，该键可避免重复计数。

**不提供额度**：Claude 订阅限额对本地文件不可见。

---

## 5. dsh / DeepSeek Harness（`dsh`）

**扫描**：`<home>/sessions/` 下 `.jsonl` 与 `.jsonl.zstd`。

**解压**：`.zstd` 为多帧拼接，按帧解码并保存帧游标（`Format::ZstdFrames`），后续扫描只解码新增帧。

**解析的事件**（`crates/dm-collect/src/dsh.rs`）：

| 事件 | 处理 |
| --- | --- |
| `type === "session"` | 取 `id` 与 `cwd` 作为会话与工作区；`createdAt` / `time` 为创建时间。同一文件出现不同 id 的头时放弃会话元数据 |
| `type === "session/title"` | 会话标题 |
| `type === "user/message"` | 仅更新会话 `updatedAt` |
| `type === "step/start"` | 记录 `(turn, step)` 对应的开始时间，用于计时 |
| `type === "assistant/message"` | 唯一计费来源：`data.usage.{inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens}`。DeepSeek 口径 `inputTokens` 不含缓存，`inputOther` 原样 |

时间 `time` 为数值时小于 1e12 视为秒，否则为字符串 RFC 3339。session 与 project 缺失时回退会话目录名与其上级目录名。

**TTFT**：`latencyMs = 消息时间 − 同 (turn, step) 的 step/start 时间`，须在 100 毫秒到 1 小时之间，同时写入 `durationMs`；
`firstTokenMs = data.stream[]` 中 `time` / `time0` 的最小值减去开始时间，须在 0 到 `latencyMs` 之间。

**思考等级**依次取 `message.source.effort`、`message.source.reasoningEffort`、`data.effort`、`data.reasoningEffort`。

**去重**：`message.id`（`Signature::Native`）。

**模型身份**：`message.source.model` 为原始路由码（如 `dfmodel`），经 `identity::apply`
（`crates/dm-collect/src/identity.rs`）处理：显示名取价目目录 `displays`，计价键取 `pricingKeys`；
`message.source.provider`（如 `qodercn`）写入 `metadata.modelProvider`。未映射的码原样保留。

**无配额**。

---

## 6. Oh My Pi / omp（`omp`）

**数据根**（`usage_paths.rs` 的 `omp_home`）：显式指定 `PI_CODING_AGENT_DIR` 时只用该目录下的 `agent`；
否则依次尝试 `($PI_CONFIG_DIR 或 ~/.omp)/agent`、`$XDG_DATA_HOME/omp`、`~/.pi/agent`，取第一个含 `sessions/` 子目录者，
都不存在时回退第一个。

**扫描**：`<home>/sessions/` 下递归 `*.jsonl`，含 subagent 子会话（位于 `<bucket>/<会话文件名去 .jsonl>/<child>.jsonl`）。

**文件格式**（`crates/dm-collect/src/omp.rs`）：首行可以是 `type: "title"` 的标题行（提供会话标题），随后是
`type: "session"` 头（`id`、`timestamp`、`cwd`）；旧文件可直接以 session 头开始。没有 session 头的文件整体跳过。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `type === "session"` | 会话 id 与工作区；同一文件出现不同 id 的头时放弃会话元数据 |
| `type === "thinking_level_change"` | 记录当前思考等级（`thinkingLevel` 或 `level`） |
| `type === "message"` 且 `message.role === "assistant"` | `message.usage.{input, output, cacheRead, cacheWrite}`；模型与厂商取 `message.model` / `message.provider`；时间取 `message.timestamp`，缺失时取外层 `timestamp` |
| `type === "model_usage"` | 会话外模型调用（如标题生成）的 `usage`，同样计费；模型、厂商取事件自身字段 |
| 其余（含 `toolResult` 聚合的子代理 usage） | 跳过——子代理会话有自己的 `.jsonl` |

pi 口径 `input` 不含缓存，`inputOther` 原样。`message.duration` 为正且不超过 1 小时时写入 `latencyMs` 与 `durationMs`；
omp 不提供首字时间。omp 自记的 `usage.cost` 不采用。

**思考等级**依次取消息的 `thinkingLevel`、`reasoningEffort`、`effort`，事件的 `thinkingLevel`，最后回退当前等级。

**去重**：`entry id` 与外层 `timestamp` 以 `|` 拼接（`Signature::Native`）。`/fork` 会把全部历史条目原样复制进新文件，
entry id 为短 hex，单独使用可能跨会话碰撞。

**无配额**。

---

## 7. Grok Build / Cursor（`cursor`）

Grok Build 的桌面客户端前身为 Cursor，采集器保留工具 ID `cursor`，以兼容既有数据库、同步摘要与显隐设置。

**数据根**（`native_locations`）：未设置 `GROK_HOME` 时使用 `~/.grok`；`includeWsl` 或 `GROK_INCLUDE_WSL` 为真时追加各 WSL
发行版的 `<home>/.grok`（已由对端上报的发行版跳过）。设置 `GROK_HOME` 后只用该目录，不再追加 WSL 根。

**账号缓存文件**：`cursor-usage.json`，位于数据目录；可由 `TOKENPULSE_CURSOR_CACHE`、`DORAMONITOR_REWRITE_CURSOR_CACHE`
或 `config.json` 的 `cursorCache` 覆盖。

**本地逐轮用量**（`crates/dm-collect/src/cursor.rs` 的 `parse`）：扫描 `agent-host/sessions/<sessionId>/usage.json`
（深度 2），结合同目录 `meta.json`：

- 逐轮读取 `turns[]`，每轮按 `modelUsage[<model>]` 的 `inputTokens`、`cachedReadTokens`、`cacheCreationTokens`、
  `outputTokens` 生成记录；`inputTokens` 含缓存，拆分方式与 ZCode 相同。没有 `modelUsage` 时按轮级字段生成一条记录，
  模型取 `primaryModelId`。
- `requests` 依次取 `modelCalls`（模型级、轮级）或 `turnCount` 中第一个非零值，最小为 1。
- 时间取轮的 `endedAt`；工作区取 `meta.workspacePaths[0]`；会话 id 取 `sessionId` 或目录名。
- 没有 `turns` 时回退为 `session` 汇总生成一条记录。
- 去重键 `grok:<sessionId>:<turnId|turnNumber|序号>:<model>`（无轮时为 `grok:<sessionId>:session[:<model>]`）。

**账号级汇总**（`parse_cache`）：账号缓存 `cursor-usage.json` 的 `cells[]` 每项含 `day`、`model`、`tokens`。
采集器为每个 cell 生成一条会话为 `cursor`、`requests = 0`、`sourceCostEstimated = true` 的行，token 按
`dm_core::cursor_assumed_split` 拆分为 10% 输入与 90% 缓存读取。这些行先写入 `cursor_account_cells` 表保存原始总量。

**残余对账**（`crates/dm-store/src/delta.rs` 的 `reconcile_one_cursor_day`）：每个受影响的日期，先删除该日已有的账号行，
再按模型（不区分大小写）汇总当日 `requests > 0` 的实测 token，从 cell 原始总量中扣除；仅当残余为正时才重新生成账号行。
因此本机或同步对端已实测的部分不会被重复计入，只有残余部分以估算形式保留。

**缓存刷新**：账号缓存的拉取与刷新由 `dm-server` 负责，采集器只读取缓存文件。

---

## 8. Antigravity（`antigravity`）

Google Antigravity 的 App、IDE 与 CLI 合并为一个工具。

**数据根**（`native_locations`）：设置 `ANTIGRAVITY_HOME` 或 `ANTIGRAVITY_CLI_HOME` 时只使用这些显式目录；否则每个 Gemini 根
（本机为 `GEMINI_CLI_HOME` 或 `~/.gemini`）展开为三处：

- `<gemini>/antigravity`（App / IDE）
- `<gemini>/antigravity-cli`（CLI，`agy`）
- `<用户目录>/.orca/agy-sessions`（Orca 托管的会话根；其每个子目录视为一个会话根，运行期动态发现新子目录）

未设置显式目录且 `includeWsl` 或 `ANTIGRAVITY_INCLUDE_WSL` 为真时，对各 WSL 发行版的 `<home>/.gemini` 做同样展开；
某发行版的 TokenPulse 对端已上报 `antigravity` 用量时跳过该发行版。来自 WSL 根的记录带有对应的设备作用域。

**扫描**：每个会话根下

- `conversations/*.db`：每会话一个 SQLite；
- `conversation_summaries.db`：会话目录；
- `brain/<id>/.system_generated/logs/transcript.jsonl`：仅用于证明会话存在，不打开解析。

`.db` 文件的检查点依赖其 `-wal` 文件的戳。

**会话用量**（`crates/dm-collect/src/antigravity.rs` 的 `parse_conversation`）：

- `steps.metadata`（CortexStepMetadata）：field 1 = created_at（Timestamp，取秒数乘 1000），field 9 = usage（ModelUsageStats），
  field 20 引用 generation 计时（见下）。`idx` 列存在时一并读取。
- `gen_metadata.data`：外层 field 1 = ChatModelMetadata；其中 field 4 = usage、field 11 = 首字耗时、field 12 = 流式输出时长
  （均为 Duration，换算为毫秒）、field 19 = response_model、field 21 = model_display_name。
- `ModelUsageStats`：field 1 = model 枚举、2 = input、3 = output、4 = cache write、5 = cache read、7 = message id。

**归一化要点**：

- `input`（field 2）不含缓存读取（field 5），`inputOther` 原样；`inputCacheCreation` 取 field 4，不区分 TTL。
- **模型身份**：按 message id 从 `gen_metadata` 取权威模型名。显示名剥离结尾的 `(XHigh)` / `(High)` / `(Medium)` /
  `(Low)` / `(Thinking)` / `(Orchestrator)` / `(Worker)` 等后缀；形如 `Orchestrator (<模型>)` 的包装名取括号内模型。
  计价键优先取括号内或外层中匹配已知模型家族前缀（`gemini`、`claude`、`gpt`、`o1/3/4`、`deepseek`、`qwen`、`kimi`、
  `glm`、`minimax`、`hy3/4`）的名称并转为小写连字符形式；否则取去掉思考档位后缀的 response_model；再否则为显示名的
  slug。被剥离的后缀写入 `reasoningEffort`。
- 没有 generation 记录的步骤（无 message id）按 usage 的 model 枚举映射到同一会话中该枚举的 generation 名称。
- **TTFT**：仅 `step_type = 15` 且带 `idx` 的步骤，从 `gen_metadata.idx` 对应的记录取 field 11 作为 `firstTokenMs`
  （非估算），field 12 作为 `durationMs`，二者之和作为 `latencyMs`。
- **去重**：message id（`Signature::Native`）。无 message id 的步骤按
  `anon:<model枚举>:<time>:<四项 token>` 作为身份。

**会话目录**（`parse_summaries`）：`conversation_summaries.db` 的 `conversation_summaries` 表按 `conversation_id` 取
`workspace_uris`（JSON 数组，取第一项，须为 `file://` URI，百分号解码；`/d:/x` 形式去掉前导斜杠）、`title` 与
`last_modified_time`。会话记录本身的工作区为未知，由存储层通过会话目录关联。

**锁定的库**：按「SQLite 只读」的通用规则处理，运行中的会话数据库通过临时副本读取。

---

## 9. 模型身份映射（`crates/dm-core`）

显示名与计价键统一定义在价目目录 `crates/dm-core/data/prices.json` 的 `displays` 与 `pricingKeys` 两张映射中，
由 `dm_core::model_display` 与 `dm_core::model_pricing_key` 查询（`crates/dm-core/src/pricing.rs`）：

- 查询键先转小写，再分别以 `/` 或 `:` 后的裸段和完整键查找。`model_pricing_key` 还会逐级剥离
  `sn-` / `sd-` / `sv-` 前缀、`-<3 到 4 位数字>k` 上下文后缀与 `-<4 位数字>` 日期后缀后重试。
- **未映射的码原样保留**（显示名回退原字符串，计价键为空），不会消失或抛错；计价时再由价目模式匹配。

当前映射：

| 路由码 | 显示名 | 计价键 |
| --- | --- | --- |
| `dfmodel`、`deepseek-flash`、`deepseek-v4.1-flash(-1017)` | DeepSeek-V4.1-Flash | `dfmodel` → `deepseek-flash` |
| `dmodel` | DeepSeek-V4-Pro | `deepseek-v4-pro` |
| `qfmodel` | Qwen3.8-Flash | `qwen3.8-flash` |
| `qmodel`、`dashscope_qmodel` | Qwen3.7-Plus | `qwen3.7-plus` |
| `qmodel_latest`、`dashscope_qwen_max_latest` | Qwen3.7-Max / Qwen3-Max | `qwen3.7-max` / `qwen3-max` |
| `qmodel_preview`、`q35model_preview` | Qwen3.8-Max-Preview | `qwen3.8-max-preview` |
| `q35model` | Qwen3.5-Plus | `qwen3.5-plus` |
| `q36fmodel` | Qwen3.6-Flash | `qwen3.6-flash` |
| `dashscope_qwen3_coder` | Qwen3-Coder-Plus | `qwen3-coder-plus` |
| `gmodel` | GLM-5 | `glm-5` |
| `gm51model` | GLM-5.2 | `glm-5.2` |
| `gfmodel` | （无显示名） | `glm-5.3-flash` |
| `kmodel` | Kimi-K2.7-Code | `kimi-k2.7-code` |
| `mmodel` | MiniMax-M3 | `minimax-m3` |
| `kimi-for-coding` | K2.8 Preview | `kimi-k2.7-code` |
| `kimi-for-coding-highspeed` | K2.7 Code Highspeed | `kimi-k2.7-code-highspeed` |
| `hy3`、`hy3-x` | Hy3 | — |
| `hy4-preview` | Hy4 Preview | — |
| `gpt-6.1-sol` | GPT-6.1 Sol | — |
| `auto` / `efficient` / `lite` / `performance` / `ultimate` | Auto / Efficient / Lite / Performance / Ultimate | — |

此外，`pricing.json` 中用户定义的 `modelAliases`（`PriceSettings::model_aliases`）按原始模型名精确匹配（区分大小写），
可在查询时覆盖显示名，不改变存储的模型名。

## 会话预览与 Kimi 会话操作

- **会话预览**（`crates/dm-server/src/session_preview.rs`）：用户打开会话时按需只读提取消息，结果不写入 SQLite。
  单次最多读取 8 MiB，每条消息最多 6,000 字符，总计最多 4,000 条，每页 `limit` 限 1–300 条并支持向前翻页。
  支持的工具与来源：Codex、Claude Code、Kimi Code、dsh、omp 的 `.jsonl` / `.jsonl.zst` / `.jsonl.zstd` transcript，
  ZCode 的 SQLite，Antigravity 的 transcript。检测到 PEM 私钥、已知厂商 token 或凭据赋值的文本会被替换为
  `[redacted: possible secret content]`。预览同时给出恢复命令（如 `codex resume <id>`、`claude --resume <id>`、
  `kimi --session <id>`、`dsh --resume <id>`、`omp --session <id>`、`zcode --session <id>`）。
- **Kimi 会话写操作**（`crates/dm-server/src/kimi_sessions.rs`）：归档、取消归档、删除会话与删除工作区，
  全部限定在 `<home>/sessions/` 内，拒绝符号链接与会话根之外的目标，并在操作后触发用量刷新。归档目录为
  `sessions/.kcd-archive/<workspace>/<session>`。
- **Kimi `config.toml` 编辑**（`crates/dm-server/src/kimi_config.rs`）：以保留格式的方式编辑 `[providers.*]`、
  `[models.*]`、`default_model` 与 `[secondary_model]`，写回前备份；`api_key` 与 `env` 的值不通过接口返回。
  另缓存 `https://models.dev/api.json` 的模型目录（`models-dev-catalog.json`）供目录价查询。

## 10. 增量采集与文件监听（`dm-collect` + `dm-server/src/watcher.rs`）

### 文件戳与增量判定

每个源文件的检查点由 `FileStamp`（mtime 与 size）、依赖文件戳、解析游标与解析器状态组成。依赖文件按布局而定：

| 工具 / 文件 | 依赖文件 |
| --- | --- |
| zcode `db.sqlite`、antigravity `*.db` | 同名 `-wal` |
| cursor `usage.json` | 同目录 `meta.json` |
| kimi-code（工具级） | `<home>/config.toml`、`<home>/workspaces.json` |

mtime 距今不足 2 秒（`RACY_WINDOW`）的文件视为仍在写入，不提交为稳定状态。解析器按格式续读：

| 格式 | 工具 | 续读方式 |
| --- | --- | --- |
| `Jsonl` | claude-code、omp、kimi-code | 从游标偏移继续读取新增的完整行；校验文件身份（创建时间、Unix 下含设备号与 inode）与首、中、尾 1 KiB 采样指纹，不一致则从头重放 |
| `ZstdFrames` | dsh | 从帧游标继续解码新增帧 |
| `ZstdSnapshot` | codex | 文件变更即整文件重放 |
| 快照 | zcode、cursor、antigravity | 文件或依赖变化即整文件重放，输出整体替换 |

单行超过 16 MiB 时不解析该行，并将其后的未闭合尾部推迟到下次扫描。codex、kimi-code、dsh、omp 的文件按 mtime 顺序处理。
内容未变化但戳变化的文件只更新检查点（`FileAction::TouchStamp`）；新增内容以 `Append` 提交，重放结果以 `Replace` 提交，
消失的文件以 `Remove` 删除。Kimi 的 `config.toml` 或 `workspaces.json` 变更触发该工具全量重扫。

### 监听与轮询

每个工具的监听根（`Source::watch_roots`）：

| 工具 | 监听根 |
| --- | --- |
| codex | `sessions/`、`archived_sessions/` |
| kimi-code | `sessions/` 与工具根（监听 `config.toml`、`workspaces.json`） |
| claude-code | `projects/` |
| dsh | `sessions/` |
| omp | `sessions/` |
| zcode | `cli/db/` |
| cursor | `agent-host/sessions/` 与账号缓存文件所在目录 |
| antigravity | 各会话根（关注 `brain/`、`conversations/` 与 `conversation_summaries.db`） |

原生文件系统事件经 300 毫秒静默期（`DEBOUNCE_QUIET`）防抖后归并为文件级或全量重扫；不支持原生监听的平台与
WSL UNC 路径由周期扫描兜底，周期为 `scanIntervalSec`（默认 300 秒，限幅 15–3600 秒）。
