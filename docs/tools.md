# 数据源与采集（Tools）

DoraMonitor 支持 11 个 AI 编码工具。本文逐一说明各工具采集器的数据目录、扫描文件、
解析事件、token 归一化口径、去重规则与特殊行为。模型厂商（provider）与 AI 工具
（tool）是不同概念：同一厂商模型可以出现在多个客户端中。

## 通用约定（所有工具采集器共享）

- 记录形状（`tools/base.js` 的 `emptyRecord`）：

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
    credits: null,        // 仅 QoderCN CLI / peer 同步记录非零
    project: null, session: null, sessionHint: null,
  }
  ```

- **只读元数据**：绝不解析消息正文、工具参数全文、日志全文或任何凭据。
- **全零 token 记录一律丢弃**（zcode / codex / claude-code / dsh / qoder-cn 显式；
  qoder-cn-cli 额外要求 credits 也为 0）——error/cancelled 且无 token 的行不算请求。
- 记录按 `time` 降序输出；`meta.errors` 截断为 20 条。
- 递归遍历时跳过 `blobs/`、`tasks/`、`node_modules/` 目录。
- **按文件增量缓存**（kimi-code / codex / dsh）：解析结果按 (路径 + mtimeMs +
  size) 缓存，重扫只重读变化的文件；跨文件去重与配额挑选在低成本的后处理中执行。
  `meta.filesReread` 表示本次实际重读的文件数。`collect.invalidate()`（设置
  变更、会话移动）会清空这些缓存以保证费用重算。
- home 展开：支持 `~`、`~/`、`~\` 与 Windows `%VAR%` 环境变量。
- SQLite 只读：优先 `node:sqlite`（**Node 22.13+** 的 `DatabaseSync`，`readOnly: true`），
  否则回退 `sqlite3` CLI（`-readonly -json`，参数绑定，30s 超时）；两者皆无则报
  "No SQLite backend"。
- 缓存命中计费比例、费用计算统一由 `pricing.js` 完成（见[计价体系](./pricing.md)）。

## provider 总表

| id | 显示名 | 主色 | 数据根（env 优先） | 可用性判定 | 数据形态 | 计费量 |
| --- | --- | --- | --- | --- | --- | --- |
| `kimi-code` | Kimi Code | `#22c55e` | `KIMI_CODE_HOME` → `~/.kimi-code` | `sessions/` 存在 | JSONL 事件流 | Token |
| `zcode` | ZCode | `#3b82f6` | `ZCODE_HOME` → `~/.zcode` | `cli/db/db.sqlite` 存在 | SQLite | Token |
| `qoder-cn` | QoderCN | `#f59e0b` | `QODER_CN_CONFIG_HOME` → `%APPDATA%\QoderCN`（mac: `~/Library/Application Support/QoderCN`；linux: `~/.config/QoderCN`） | `SharedClientCache/cache/db/local.db` 存在 | SQLite | Token |
| `qoder-cn-cli` | QoderCN CLI | `#eab308` | `QODER_CLI_HOME` → `~/.qoder-cn` | `projects/` 存在 | JSONL | **Credits**（`creditsOnly: true`） |
| `codex` | Codex | `#10a37f` | `CODEX_HOME` → `~/.codex` | `sessions/` 存在 | JSONL（可 zstd 压缩） | Token |
| `claude-code` | Claude Code | `#d97757` | `CLAUDE_CONFIG_DIR` → `~/.claude` | `projects/` 存在 | JSONL | Token |
| `dsh` | dsh | `#4D6BFE` | `DSH_HOME` → `~/.dsh` | `sessions/` 存在 | JSONL（多帧 zstd） | Token |
| `gemini` | Gemini CLI | `#4285f4` | `GEMINI_CLI_HOME` → `~/.gemini` | `settings.json` 启用 telemetry 且配置 outfile | OpenTelemetry NDJSON | Token |
| `omp` | Oh My Pi | `#d946ef` | `PI_CODING_AGENT_DIR` → `~/.omp/agent`（回退 `~/.pi/agent`） | `sessions/` 存在（XDG 迁移时 `$XDG_DATA_HOME/omp/sessions`） | JSONL | Token |
| `cursor` | Cursor | `#6b7280` | `CURSOR_HOME` → `%APPDATA%\Cursor` | `User/globalStorage/state.vscdb` 与 `Local State` 存在 | 账号接口（每日 × 模型总量） | Token（仅总量） |
| `antigravity` | Antigravity | `#4285f4` | `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` → `~/.gemini`（聚合 App、CLI 与全部 WSL 发行版） | 任一数据根的 `conversations/` 存在 | SQLite（每会话一个 .db，protobuf 负载） | Token |

---

## 1. Kimi Code（tools/kimi-code.js）

**扫描**：`<home>/sessions/` 树下所有名为 `wire.jsonl` 的文件（精确匹配文件名），
路径形如 `sessions/<workspace>/session_<id>/agents/<agent>/wire.jsonl`。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `type === "usage.record"` | 唯一计费来源。**仅统计 `usageScope === "turn"`**（wire 里同时存在 session 级汇总，直接跳过防双算）。字段：`usage.inputOther / output / inputCacheRead / inputCacheCreation` |
| `context.append_loop_event` + `event.type === "tool.call"` | 产生 `kind:"event"` 记录（不参与请求数/费用），`modelDisplay = 事件名`（WebSearch、FetchURL…）。时间缺失时回退**文件 mtime** |

**fork 会话去重**（这是本 provider 最重要的正确性设计）：

- Kimi Code fork 会话时逐字节复制父 `wire.jsonl`，实测带来约 15% 记录 / 26% token
  的重复。
- usage.record 没有唯一 id，因此按**值元组签名**去重：
  `[model, time, inputOther, output, inputCacheRead, inputCacheCreation].join("\u0000")`。
- **无时间戳的记录绝不参与去重**（无法与真实重复区分，宁可保守）。
- 去重计数输出在 `meta.duplicatesSkipped`。

**模型身份**（两层）：

1. `model-map.js`：解析 `config.toml` 的 `default_model` 与 `[models."alias"]`
   （`provider / model / display_name`），以及环境变量
   `KIMI_MODEL_NAME / KIMI_MODEL_PROVIDER / KIMI_MODEL_ID`（注入为
   `__kimi_env_model__` 别名）。**解析前剥离疑似密钥行**（`api_key`、`token`、
   `secret`、`password`、`authorization` 及任何 `*KEY|TOKEN|SECRET|PASSWORD`）。
2. 裸 id（如 `kimi-for-coding`）再经 `model-identity.js` 取显示名
   （→ "K2.8 Preview"）与计价键（→ `kimi-k2.7-code`）。

**会话归属**：从文件路径提取 `{workspace, session, agent}`。

**增量探测文件集**：`sessions/` 下所有 `wire.jsonl` 的 stat 戳。

---

## 2. ZCode（tools/zcode.js）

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

## 3. QoderCN（IDE 版，tools/qoder-cn.js）

**数据源**：`<home>/SharedClientCache/cache/db/local.db` 表 `chat_message`：

```sql
SELECT ... FROM chat_message
WHERE role='assistant' AND token_info IS NOT NULL AND trim(token_info) NOT IN ('','{}')
ORDER BY gmt_create, rowid
```

- 先用 `sqlite_master` + `pragma_table_info('chat_session')` 探测 `project_name`
  列是否存在（旧版本无此列则退回无项目 JOIN 的 SQL）。

**归一化要点**：

- `token_info` JSON：`prompt_tokens` **已包含** `cached_tokens`（OpenAI 口径）→
  `inputOther = max(0, prompt - cached)`、`inputCacheRead = cached`、
  `output = completion_tokens`。
- 模型：`model_info.model_key` → `model-identity.js` 解析显示名与计价键
  （如 `dfmodel` → "DeepSeek-V4.1-Flash" / `deepseek-flash`）。
- 时间 `toMs`：数字 / 文本 / 秒精度三重防御。
- project：`project_name`；值为 `"."` 时置 null。

---

## 4. QoderCN CLI（tools/qoder-cn-cli.js）

**`creditsOnly: true`**：该 CLI 各版本记录的 token 字段至今全为 0，真实计费量是
`usage.credits`。UI 会显示"仅 credits 计费"提示，此工具不参与费用估算。

**扫描**：`projects/<encoded-cwd>/<uuid>.jsonl`，**只遍历两层**（目录 → 文件），
非全递归。

**解析**：`type === "assistant"` 行的 `message.usage.{input_tokens, output_tokens,
cache_read_input_tokens, cache_creation_input_tokens, credits}`（Claude 风格）。

- `total <= 0 且 credits <= 0` 才跳过（保留"零 token 但有 credits"的行）。
- **不去重**（CLI 文件间无复制问题）。
- **不调用 costForUsage**：`costCny` 保持 0，成本语义由 credits 承担。
- project：目录名中的 `-` 还原为 `/`（模糊提示，注释明确说明）。

---

## 5. Codex（tools/codex.js）

**扫描**：`<home>/sessions/**` **加** `<home>/archived_sessions/**`，递归找后缀
`.jsonl.zst` / `.jsonl.zstd` / `.jsonl` 的 rollout 文件。

**解压**：`.zst/.zstd` 先用 `zlib.zstdDecompressSync`，失败回退纯 JS 的
`fzstd.Decompress`（多帧兼容）。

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

**主动轮询**（`src/codex-quota.js`）：rollout 只在 Codex CLI 运行时产生，在其他
客户端（omp、IDE 插件等）消耗同一账号额度时快照会变旧。`/api/quota?tool=codex`
会（60s 节流）用 `~/.codex/auth.json` 的 OAuth token 请求
`GET https://chatgpt.com/backend-api/wham/usage`（401 时用 refresh_token 换新并
回写 auth.json），成功快照持久化到 `~/.doramonitor/codex-quota.json`；scan 把
rollout 快照与轮询快照按 `fetchedAt` 取新合并，失败静默回退。

**额度测算样本**：与卡片只取最新快照不同，解析器还把每个 `rate_limits` 的双窗口快照
按原始时间写入 `quotaSamples`。Web 服务首次启动时一次性回补全部 rollout 历史，后续快照
和主动轮询结果保存到 `~/.doramonitor/quota-estimator/samples.jsonl`，供等效 Token 容量测算。

**会话/项目**：`payload.session_id || payload.thread_id || 文件名`；project =
turn 的 `cwd`。

---

## 6. Claude Code（tools/claude-code.js）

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

## 7. dsh / DeepSeek Harness（tools/dsh.js）

**扫描**：`<home>/sessions/` 下 `.jsonl.zstd` 与 `.jsonl`。

**解压**：`.zstd` 是**多帧拼接**，用纯 JS 的 `fzstd.Decompress` 流式解码；
fzstd 加载失败时记入 `meta.errors` 并跳过 .zstd 文件，**不抛异常**（明文
`.jsonl` 仍可读）。

**解析的事件**：

| 事件 | 处理 |
| --- | --- |
| `type === "session"`（首行会话头） | 取 `obj.id` 与 `obj.cwd` 作为 session / project；缺失回退目录名 |
| `type === "assistant/message"` | `data.usage.{inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens}`；DeepSeek 口径 **inputTokens 不含缓存**，`inputOther` 原样 |

**去重**：`message.id`。

**模型身份**：`message.source.model` 为原始路由码（如 `dfmodel`），
`message.source.provider`（如 `qodercn`）经 `resolveModelIdentity(raw, {provider})`
解析；`modelResolved = identity.pricingKey || raw`。dsh 是唯一写 `modelProvider`
字段的 provider。

**无配额**（provider-snapshots 无配额数据）。

---

## 8. Oh My Pi / omp（tools/omp.js）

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
omp 自记的 `usage.cost` 是美元，不采用——费用统一经由 `pricing.js` 人民币表计算。

**去重**：`/fork` 会把全部历史（entry id 与 timestamp 原样）复制进新文件，
按 `id|timestamp` 全局去重（entry id 是短 hex，单用 id 可能跨会话碰撞）。
全零 usage 占位条目在进入去重前跳过。

**无配额**。

---

## 9. Gemini CLI（tools/gemini.js）

**前提**：在 `~/.gemini/settings.json` 中启用 telemetry，并配置本地 `outfile`。
采集器只读取该 OpenTelemetry NDJSON 文件；没有文件导出时工具显示不可用。

- `gemini_cli.token.usage`：按 `(model, type)` 读取累计计数，相邻数据点做差得到本次用量；
  计数下降视为新 CLI 进程并重新起算。`input` 归普通输入，`output/thought` 归输出，
  `cache` 归缓存读取，`tool` 归普通输入。
- `gemini_cli.tool.call.count`：同样按累计差值生成工具事件，不计请求 Token。
- 数据没有项目维度，会话统一为 `gemini-cli`；时间戳来自导出点，短会话可能落在最后一次导出时间。
- 文件最多读取前 32 MiB，应在 Gemini 侧轮换。遥测 outfile 同时纳入 `sourceFiles()` 的文件戳探测，
  文件增长会触发增量采集，不会长期停留在首次快照。

**无配额**。

---

## 10. Cursor（tools/cursor.js）

Cursor **不在本地记录任何 Token**：`~/.cursor/ai-tracking/ai-code-tracking.db` 只有编辑元数据，
agent transcript 也没有 usage 字段。唯一来源是账号接口：

```
POST https://cursor.com/api/dashboard/v2/query-daily-usage
Body: { startTime, endTime, scope: "user", groupBy: ["model"], topN: 20 }
```

**认证链**（`src/cursor-usage.js`，仅 Windows）：

1. `%APPDATA%\Cursor\User\globalStorage\state.vscdb` 的 `ItemTable` 中
   `cursorAuth/accessToken` = `cursor-safe-storage:v1:<base64>`。
   该库在 Cursor 运行时被锁，采集器先连同 `-wal`/`-shm` 复制到临时目录再只读打开。
2. base64 载荷布局：3 字节头 `v10` | 12 字节 GCM nonce | 密文 | 末 16 字节 GCM tag。
3. AES-256-GCM 密钥来自 `%APPDATA%\Cursor\Local State` 的 `os_crypt.encrypted_key`
   （base64 → 去掉 5 字节 `DPAPI` 前缀 → DPAPI CurrentUser 解封；Node 无 DPAPI 绑定，
   用 PowerShell `ProtectedData::Unprotect`）。
4. 解出 JWT 后取 `sub` 去掉 `grok|` 前缀作为 userId，请求头
   `Cookie: WorkosCursorSessionToken=<userId>::<jwt>`。

**口径与限制**：

- 只按**天 × 模型**记总量（API 无输入/输出/缓存拆分）。看板按**假定 90% 缓存命中**拆分：
  `inputCacheRead = round(tokens × 0.9)`，`inputOther = 其余`，再按刊例价计 CNY 费用并标「估算」；
  **从不**把 API 的 `contractedCost`（USD）当作 `costCny`。前端 `noteKey` /「假定 90%」标注会说明这一点。
  逐请求明细、工作区/会话维度仍不适用。
- 接口拒绝超过 31 天的区间，所以只保留最近 31 天；更早历史无法补采。
- 数据是**账号级**的：同一 Cursor 账号的多台设备采集到相同数据，开启多设备同步会重复计数。
- `requests` 记为 0：接口不提供请求数，绝不臆造。

**同步/异步桥接**：`collect()` 是同步的，网络请求不能阻塞它。`scan()` 只读
`~/.doramonitor/cursor-usage.json` 缓存（15 分钟 TTL）并唤醒后台刷新，下一次采集生效；
服务启动时会预热一次。该工具声明 `alwaysScan: true`——凭据库一直在变，没有可信的文件戳，
由适配器自己控制新鲜度（失败后 60 秒内不重试）。

---

## 11. Antigravity（tools/antigravity.js，id `antigravity`）

Google Antigravity（App / IDE / CLI 合并为**一个**工具）。

**扫描的数据根**（聚合全部，对齐 BrimDeck 的单 `ProviderId.Antigravity` 设计）：

- `~/.gemini/antigravity/conversations`（Windows App / IDE / hub）
- `~/.gemini/antigravity-cli/conversations`（Windows CLI，`agy`）
- `\\wsl.localhost\<发行版>\<home>\.gemini\antigravity(-cli)\conversations`
  （每一个 WSL 发行版的 root 与 `/home` 下所有用户；发行版列表读注册表，
  不启动任何发行版）

每个会话一个 SQLite。直接读库覆盖 CLI 会话、客户端关闭时也能工作、不依赖
运行中 App 已加载哪些会话。字段号来自语言服务器内嵌的 protobuf 描述符
（该方案最早由 [BrimDeck](https://github.com/MoFeng2223/BrimDeck) 的
AntigravityUsage 公开）：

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
- node:sqlite 读 BLOB 时以 `CAST(x AS BLOB)` 强制返回字节，避免按文本解码后
  无法还原 protobuf。
- **WSL 对端自动去重**：若 Windows 已启用同步且某 WSL 发行版自身的 DoraMonitor 对端（`remote-cache/<设备名>.json`）已上报 `antigravity` 用量，Windows 采集器会自动跳过该 WSL 发行版的 `\\wsl.localhost` 扫描，避免「合并」视图双算或把 WSL 用量归到「本机」；设置 `ANTIGRAVITY_INCLUDE_WSL=1` 可强制保留。
- **增量探测**：`sourceFiles()` 同时探测 `conversations/*.db`、活动中的 `*-wal` 与 `conversation_summaries.db`（含 `-wal`），确保运行中会话的新增量即时失效重扫。
- **工作区与模型归并**：`workspaces.js` 统一规范化 Windows 盘符路径（`d:/proj` → `D:\proj`），使 Antigravity 解码出的 `file://` URI 与其他工具的 cwd 工作区自动合并；模型统计按基础模型归并，不分思考或编排档位（`(XHigh)` / `(High)` / `(Medium)` / `(Low)` / `(Thinking)` / `(Orchestrator)` 统一并入同一基础模型）。
- **本机 hub 配额（BrimDeck 同构）**：`antigravity-quota.js` 读取
  `~/.gemini/antigravity/daemon/hub_*.json`，对仍存活的 language server / `agy --hub`
  进程在 `127.0.0.1` 上调用 Connect-RPC `GetUserStatus` /
  `RetrieveUserQuotaSummary`（CSRF：`x-codeium-csrf-token`）。**不**跑 `agy -p`，
  **不**复用 Antigravity OAuth 打远端内部接口。
  - `quota-tool.js` 注册 `antigravity`（`quotaProvider: antigravity`，`estimation: true`）。
  - UI 展示全部 bucket（Gemini / Claude / Argon …）；仅 **Gemini 5h → session**、
    **Gemini weekly → weekly** 写入采样并参与等效额度估算（用量只计
    `tool=antigravity` 的 Gemini 系模型）。
  - Antigravity / IDE 未运行时返回 `hub_not_running` / `hub_not_found`，首页与额度页提示打开应用。

**两个环境变量**：`ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` 可把采集钉在
某一（两）个显式目录（测试与排查用）；不设时自动聚合上述全部根。

---

## 12. QoderCN 路由码 / 通用模型身份（model-identity.js）

多个工具记录的是**内部路由码**而非真实模型 id。`model-identity.js` 是唯一映射点：

- `QODER_DISPLAY_NAMES`（QoderCN 路由码）：`dfmodel`→DeepSeek-V4.1-Flash、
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

## 13. 增量缓存与探测（collect.js / tools/index.js）

每个工具采集器声明自己的"源文件集"用于 stat 探测：

| provider | 探测文件 |
| --- | --- |
| kimi-code | `sessions/` 下所有精确名 `wire.jsonl` |
| qoder-cn-cli | `projects/` 递归 `*.jsonl` |
| zcode | `cli/db/db.sqlite` 单文件 |
| qoder-cn | `SharedClientCache/cache/db/local.db` 单文件 |
| codex | `sessions/` + `archived_sessions/` 下 rollout 后缀文件 |
| claude-code | `projects/` 递归 `*.jsonl` |
| dsh | `sessions/` 下 `.jsonl.zstd` + `.jsonl` |
| gemini | telemetry 配置的实际 `outfile` |
| omp | `sessionsRoot(home)` 下递归 `*.jsonl` |
| antigravity | 所有非覆盖跳过的根的 `conversations/*.db`、活动 `*-wal` 与 `conversation_summaries.db`（含 `-wal`） |
| cursor | 无（`alwaysScan: true`，新鲜度由 `cursor-usage.js` 的缓存 TTL 决定） |

文件戳 = 路径 + mtimeMs + size；数量、路径、存在性任一变化即触发该 provider
重扫，其余 provider 完全跳过。声明 `alwaysScan` 的工具每个采集 tick 都会进入
`scan()`（仍受 15 秒采集 TTL 约束），适用于没有可信文件戳的数据源。
