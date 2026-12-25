# 数据源与采集

本地用量按 **工具** 采集，按 **模型计价键** 计价。工具标识决定读哪些文件、如何拆分 token、怎样去重；模型提供方不是工具标识，也不决定文件格式。例如 Grok Build 的显示名是 `Grok Build`，但配置、存储与查询都用 `cursor`。

一次采集依次经过 [数据根解析](../crates/dm-server/src/usage_paths.rs) → [文件发现与分类](../crates/dm-collect/src/source.rs) → [解析与增量判定](../crates/dm-collect/src/lib.rs) → [写入、冲突处理与对账](../crates/dm-store/src/delta.rs)。查询时才计算[费用](./pricing.md)。会话正文预览、账号额度查询与用量采集各有读取入口，不能用其中一个的结果判断另一个是否读完文件。

## 先定位一条记录

以正在运行的本地服务为准，将 `BASE` 设为实际的 `http://127.0.0.1:端口`。以下命令使用 POSIX shell；排查其他工具时替换 `tool`，不要把模型提供方填入该参数。

```sh
curl -fsS "$BASE/api/settings"
curl -fsS "$BASE/api/usage/meta"
curl -fsS -X POST "$BASE/api/usage/refresh"
curl -fsS "$BASE/api/usage/records?tool=codex&range=all&limit=10"
```

1. `GET /api/settings`：从 `sources[]` 查 `id`、`overrideEnv` 和 `roots`。`installed` 只表示这些根中至少有一个路径存在，不检查目录结构、内容或账号缓存。先确认 `readOnly`、`hiddenTools` 和设备可见性。
2. `GET /api/usage/meta`：`tools[].status` 中，`pending` 表示尚无扫描结果，`ready` 表示本轮成功（可为零条），`unavailable` 表示发现阶段找不到可用来源，`error` 需查看服务端的 `<工具 ID> usage scan failed`。`read-only` 表示接入只读旧库，不启动本地采集。
3. `POST /api/usage/refresh` 返回的 `queued` 只说明刷新命令是否入队。再次查看 `scannedAt` 与对应工具状态；`revision` 只在工作线程报告数据改变时递增。**刷新会重新枚举文件，不会无条件清除检查点**。
4. 从 `records` 的 `rows[]` 对照 `time`、`day`、`session`、`nativeId`、`model` 与四类 token。先用 `range=all` 排除日期边界，再按 `day`、`model` 或 `resolved` 缩小范围。明细中 `modelResolved` 是计价输入，`priceId` 是计价结果。接口约定见 [HTTP API](./api.md)。

## 根目录、扫描对象与优先级

注册表 `SOURCES` 和 [`Tool::ALL`](../crates/dm-core/src/lib.rs) 按下表顺序排列。设置 `DORAMONITOR_REWRITE_<代号>_HOME` 时，将 `<代号>` 替换成第二列，如 `DORAMONITOR_REWRITE_CLAUDE_HOME`。`config.json` 使用第一列的工具 ID 作为 `sources` 的键。下表目录均相对于**工具根**，不是 TokenPulse 数据目录。

| 工具 ID | 覆盖变量代号 | 原生环境变量 | 本机默认位置 | 发现的主文件 |
| --- | --- | --- | --- | --- |
| `codex` | `CODEX` | `CODEX_HOME` | `~/.codex` | `sessions/`、`archived_sessions/` 下的 `*.jsonl`、`*.jsonl.zst`、`*.jsonl.zstd` |
| `kimi-code` | `KIMI` | `KIMI_CODE_HOME` | `~/.kimi-code` | `sessions/` 下的 `wire.jsonl` 及符合会话路径约束的 `state.json` |
| `claude-code` | `CLAUDE` | `CLAUDE_CONFIG_DIR` | `~/.claude` | `projects/` 下的 `*.jsonl` |
| `dsh` | `DSH` | `DSH_HOME` | `~/.dsh` | `sessions/` 下的 `*.jsonl`、`*.jsonl.zstd`，不含 `.jsonl.zst` |
| `omp` | `OMP` | `PI_CODING_AGENT_DIR` | `~/.omp/agent` | `sessions/` 下的 `*.jsonl` |
| `zcode` | `ZCODE` | `ZCODE_HOME` | `~/.zcode` | `cli/db/db.sqlite` |
| `cursor` | `GROK` | `GROK_HOME` | `~/.grok` | `agent-host/sessions/<会话>/usage.json` 及单独配置的账号缓存 |
| `antigravity` | `ANTIGRAVITY` | 见下文 | 从 `~/.gemini` 和用户目录展开 | 每个会话根的 `conversation_summaries.db`、`conversations/*.db` 和指定的 `brain` 日志 |

### 解析顺序

- 服务端先找工具专用覆盖变量，再找 `config.json` 的 `sources[工具 ID]`。任一命中即构造单根 `Locations`，不再执行原生目录探测或自动追加 WSL 根。配置文件中的相对路径相对于配置文件所在目录，`~` 路径相对于用户目录。示例：`{"sources":{"codex":"~/work/codex-data"}}` 对应 `~/work/codex-data/sessions/`，不要把 `sessions` 本身填入配置。`cursor` 的账号缓存独立附加。
- 两者均未配置时进入 `native_locations`。通常先用原生变量，否则用默认值。递归扫描会跳过 `node_modules` 子目录，只处理普通文件；文件名匹配区分大小写。Codex 不要求文件名以 `rollout-` 开头。Grok 全目录枚举最多进入 `sessions` 下一级目录，文件事件分类针对 `<会话>/usage.json` 和同目录 `meta.json`。
- **omp**：首选 `PI_CODING_AGENT_DIR`，否则从用户目录拼接 `PI_CONFIG_DIR`（缺省 `.omp`）和 `agent`。首选下不存在 `sessions/` 时，依次检查 `$XDG_DATA_HOME/omp`、`~/.pi/agent` 下的 `sessions/`；后者仅在未显式指定 `PI_CODING_AGENT_DIR` 时参与。都不满足时仍返回首选路径。
- **Antigravity**：`ANTIGRAVITY_HOME`、`ANTIGRAVITY_CLI_HOME` 只要有值，就依次把已设置的路径直接作为会话根。都没有时，使用 `GEMINI_CLI_HOME`（缺省 `~/.gemini`）的 `antigravity`、`antigravity-cli` 子目录，并加入 `~/.orca/agy-sessions`。末级名为 `agy-sessions` 的目录按容器处理，每次发现时枚举其直接子目录作为会话根。指定专用覆盖变量或 `sources.antigravity` 时应指向会话根或该容器，而不是等待展开 `.gemini`。
- **Kettu 多开沙盒独立工具**：未显式覆盖工具根时，原生探测还会自动扫描 `~/.kettu/agents/<智能体>/`（启用 WSL 直采时同样扫描对应 WSL 用户目录下的 `.kettu/agents/`）下已存在的对应工具目录（Antigravity 扫描 `.gemini/antigravity` 与 `.gemini/antigravity-cli`，其余工具扫描各自默认目录），跳过符号链接。每个沙盒会被拆分为独立的工具键 `<基础工具ID>@kettu:<目录名>`（例如 `antigravity@kettu:antigravity~agent`、`kimi-code@kettu:kimi2`），在用量、趋势、会话、隐藏工具设置与多设备同步中独立统计和筛选；显示名称优先读取 Kettu `settings.json` 中对应智能体的自定义名称，否则对 `<工具前缀>~<后缀>` 显示 `<基础工具名> · <后缀>`，纯目录名则直接展示目录名。Antigravity 沙盒账号在官方额度采集与消耗归因中也会按沙盒独立保留并隔离。

### WSL 与设备归属

Windows 下，启用 `includeWsl` 后，服务端从注册表枚举发行版，排除 `docker-desktop*`、`rancher-desktop*`，按 `wslDistros` 选择（空列表表示不限），检查 `\\wsl.localhost\<发行版>\root` 和 `home` 下可读的用户目录。它不在发行版中执行探测命令。其他平台不产生 WSL 用户目录。应用设置与配置文件的关系见[配置说明](./configuration.md)。

- `skipSyncedDistros` 启用时，按安装 ID 或同步设备名匹配对端；只跳过该对端已覆盖的工具。附加根通常使用 WSL 用户目录下**已存在**的默认目录；omp 要求 `.omp/agent/sessions` 存在。未指定 `GROK_HOME` 时添加 `.grok` 候选；设置了 `GROK_HOME` 则走普通分支，仍可追加已存在的 WSL 默认目录。Antigravity 自动探测时按 WSL 用户目录展开三处候选。
- `GROK_INCLUDE_WSL`、`ANTIGRAVITY_INCLUDE_WSL` 参与相应原生分支判断，但不能单独创建 WSL 用户目录列表。先确认服务端确实启用了 WSL 并发现对应用户目录。
- 发现的 WSL 根带有 `wsl:<发行版>:<标识>`。标识优先读用户目录 `.tokenpulse/device-id`，兼容 `.doramonitor-rewrite`、`.doramonitor` 中的同名文件；没有合格标识时用规范化发行版名和目录散列的前 16 个十六进制字符。文件归属取最长匹配根，账号缓存不继承 WSL 标识。

## 记录口径与会话关联

[`Record`、`Tokens`、`RecordMetadata`](../crates/dm-core/src/lib.rs) 不保存提示词、回复正文或已算出的费用。Rust 中 `tokens` 和 `metadata` 是嵌套字段，序列化时两者展开到记录顶层；明细接口还展开 `Quote` 并附加 `totalTokens`。不要按 `rows[].metadata.firstTokenMs` 取值，应读 `rows[].firstTokenMs`。

| 字段 | 含义与核对方法 |
| --- | --- |
| `time`、`day` | 毫秒时间戳与本地日历日。`local_day` 按本地时区换算，越界时再试时间戳 0；缺时间的记录可能出现在本地纪元日。不要把日期分组时区套用到峰谷计价。 |
| `inputOther`、`output`、`inputCacheRead`、`inputCacheCreation` | 未缓存输入、输出、缓存读取、缓存写入。四项饱和相加得到总量。`cacheCreationShort`、`cacheCreationLong` 是写入的细分，不能再加到总量中。 |
| `requests`、`estimatedRequests` | 通常一条用量记录代表一次请求；Grok 可按调用次数合并，账号残余行不增加请求数。`sourceCostEstimated` 是来源给出的费用估算标记，与计价输出的 `costEstimated` 不同。 |
| `model`、`modelDisplay`、`modelResolved` | 分别是采集器记录的模型名、显示名与计价键。通用构造器将三者初始化为同一值，只有部分工具另行映射。用户 `modelAliases` 按 `model` 精确匹配，不改计价键。 |
| `workspaceKey`、`workspaceName` | 无有效路径时为 `__unknown__`、`未知工作区`。Windows 盘符路径统一为大写盘符和反斜杠，保留盘根；其他路径移除非根末尾的 `/`，默认名称取末段。这不是对项目目录执行文件系统解析。 |
| `session`、`nativeId`、`device` | 来源会话标识、来源记录标识和设备归属。可有 `session` 字符串但无可关联的会话目录项；`nativeId` 也不一定等于存储去重键。 |

通用 JSON 计数函数接受整数或可解析的整数字符串，缺失、无效或负数按零处理；各工具的时间、浮点计数及缓存拆分另见下文。`for_each_event` 先按标记筛选行，再反序列化 JSON，格式错误的行不产生事件；Codex 有独立的事件分派。整份 JSON 快照或 SQLite 读取错误并不遵循这条跳行规则。

**会话建索引与用量入库是两个判断。** `build_contribution` 用规范化源根路径的字节构造会话作用域，Kimi 另拼接零字节与原生工作区 ID，再与会话 ID 组成 `SessionKey`。数据库目录项按 ID 关联；日志头只关联 ID 一致且序号不早于 `first_linkable` 的记录。标题去除首尾空白和控制字符，最多取 512 个字符。`cursor` 不构造此类会话作用域。跨设备浏览、预览和 Kimi 归档、还原、删除等写操作见[会话管理](./sessions.md)。

### 首字延迟采样

- `latencyMs` 是一次请求的耗时，`firstTokenMs` 是首个输出相对请求起点的时差（TTFT），`durationMs` 是采集器提供的时长。`latencyApprox` 与 `ttftApprox` 分别说明对应值是否由日志推算。缺少首字证据不使用总耗时替代。
- `ttft_contribution` 只接纳 `requests == 1`、`estimatedRequests == 0` 且 `firstTokenMs` 在 **1–600,000 毫秒**（含端点）的记录，另计近似样本数。超界或缺失不影响 token 和费用。Codex、Claude Code、dsh 推算总耗时的范围是 **100–3,600,000 毫秒**，与首字聚合阈值不同。
- `speed_contribution` 要求输出 `≥ 100 Token` 且有效生成耗时 `≥ 250 ms`。优先用正的 `durationMs`；否则若 `0 < firstTokenMs < latencyMs`，用两者之差；再否则用正的 `latencyMs`。排除单条速度超过 `1,000 token/s` 的样本。合并时用有效输出总量除以有效时长总和，不对每条速率做算术平均。

## 各工具的解析规则

### 1. Codex（`codex`）

[解析入口 `codex::resume`](../crates/dm-collect/src/codex.rs)。普通日志按行续读，压缩文件按快照读取；两种来源都以顶层 `type` 分派。

- `session_meta` 从 `payload.thread_id` 或 `payload.id` 建立会话，提取 `cwd`、`title` 和时间；`archived_sessions/` 中的文件标记归档。遇到不同会话 ID 的文件头后撤销该文件的会话观察。`forked_from_id`、显式父线程或 `subagent` 的父线程字段提供亲缘关系，排除自身；来源按 `guardian`、`fork`、`routine`、`subagent`、`user` 的判定顺序归类。回放历史的 `history_base` 不是父会话证据。
- `turn_context` 更新模型、目录和推理等级，并按 `turn_id` 记录上下文。`thread_settings_applied`（含 `event_msg` 包装）可以更新最近模型。头部模型只在尚未获得模型时提供初值。推理等级依次尝试 `effort`、`reasoning_effort`、`collaboration_mode.settings.reasoning_effort`。
- 只有 `token_usage_record` 生成用量，不对累计计数做差。取 `payload.usage`：`inputOther = max(input_tokens − cached_input_tokens, 0)`，缓存读为 `cached_input_tokens`，写为 `cache_write_input_tokens`，输出为 `output_tokens`。**不再扣除写入**，也不按有效期拆分；总量为零则跳过。
- 模型依次取 `payload.model`、`payload.info.model`、对应轮次模型、最近模型、`unknown`。会话依次取 `payload.thread_id`、已识别的文件会话 ID、`payload.session_id`、剥离日志后缀的文件名。时间解析顶层 RFC 3339 `timestamp`。有 `response_id` 时以它去重，否则按路径和记录序号保留。
- 计时以轮次上下文、用户消息或工具结果作为边界，以推理、助手消息、工具调用等作为输出证据，在用量事件处结算。若输出后插入工具结果、时间倒序或边界不足，不生成该次估算。首字还需 `event_msg/item_completed` 中 `Reasoning` 或 `AgentMessage` 的有效 `started_at_ms`，取最早值，不能晚于首次输出完成时间；并非直接取第一条消息的落盘时间。

### 2. Kimi Code（`kimi-code`）

[解析入口 `kimi::resume`](../crates/dm-collect/src/kimi.rs)。典型路径为 `sessions/<工作区>/<会话>/wire.jsonl`，归档路径在 `sessions/` 后多一层 `.kcd-archive/`。

- 工作区应为 `wd_` 后接字母、数字、点、下划线或连字符，或 `wm_` 后接 UUID 形状的十六进制串。会话应匹配 `^session_[0-9a-fA-F-]{8,}$`。只有符合约束且直接位于该会话目录下的 `state.json` 会被发现。`wire.jsonl` 可在更深层；能取到路径中的工作区和会话段但名称不合规时，仍可能生成用量，不建立会话观察。
- `state.json` 是独立的 JSON 快照，只读 `title`、`workDir`、`cwd`、`createdAt`、`updatedAt` 等元数据，不产生用量。项目路径优先 `workDir`，其次 `cwd`；存在路径时，只有与 `workspaces.json` 中 `workspaces[工作区].root` 的键相同才沿用注册名称。无路径时使用注册信息。状态文件的非 I/O 反序列化错误按空元数据处理。
- `usage.record` 仅在 `usageScope` 缺失或等于 `turn` 时计入，直接读取 `usage.inputOther/output/inputCacheRead/inputCacheCreation`，另取可选 `inputCacheCreationShort/Long`。这里没有总量为零的过滤。`time` 为非负整数毫秒；非零时签名为**原始模型、时间及四类 token**，不含会话、等级或有效期分档；零时改用路径和序号。
- `profile.bind` 按 `agentId` 重置配置，`config.update` 只更新给出的项；`thinking: false` 清除等级，显式 `thinkingEffort: null` 或默认值也可清除。用量事件若带 `thinkingEffort`，直接使用该项归一化结果；否则先判断 `thinking: false`，再查 `reasoningEffort` / `effort`、该 agent 的等级，最后才用 `thinking: true` 推断 `thinking`。`context.append_loop_event` 内 `event.type == "tool.call"` 且有 `name` 时另计工具事件，优先外层时间，为零再取内层时间。
- `config.toml` 的轻量解析只识别 `[models."别名"]` 下双引号形式的 `model`、`display_name`。`KIMI_MODEL_NAME` 非空时定义 `__kimi_env_model__` 的显示名，计价键优先 `KIMI_MODEL_ID`，否则用该名称；未配置时保留此原始键，显示 `Env model`。其余未命中别名的名称用最后一个 `/` 后的片段作为计价键，并对该片段调用 `model_display`，不是统一调用 `model_pricing_key`。

### 3. Claude Code（`claude-code`）

[解析入口 `claude::resume`](../crates/dm-collect/src/claude.rs)。仅顶层 `assistant` 的非零 `message.usage` 生成用量。`message.stop_reason` 是跟踪计时的条件，不是记账条件。

- `input_tokens` 已是未缓存输入，不扣缓存；读 `cache_read_input_tokens`，输出 `output_tokens`。写入总量取 `cache_creation_input_tokens`，为零时才用分档之和。`cache_creation` 对象内优先读 `ephemeral_5m_input_tokens`、`ephemeral_1h_input_tokens`，相应字段缺失或为 `null` 时再读同前缀的 `write_tokens`。
- 模型取 `message.model`，项目取 `cwd` 或父目录名，会话取 `sessionId` 或文件主名。有 `message.id` 时签名为 `message.id`、竖线、`requestId`（缺失则为空串），否则按路径和序号。文件会话必须先由与文件主名一致的 `sessionId` 确立。其他会话复制来的行不能更新该文件的会话元数据，但仍可进入用量解析。标题来自 `custom-title`、`custom_title` 或 `queue-operation` 的 `set_title`。
- 按 `message.id` 维护窗口，包括没有用量的块。首次出现的 `apiBlockIndex` 必须为空或为 0 才能计时。起点取 `parentUuid` 链中首个非附件节点的时间和 `requestRef` 对应 `api-request.id` 时间中较晚者；附件链最多查 32 跳。终点为该窗口最晚的有效时间。首块首项为 `thinking` 且 `thinkingDurationMs` 有效时，才从该块时间减去思考时长推算首字。后续追加事件可通过 `TimingPatch` 修正已提交记录。
- 推理等级取事件或消息中的显式字段（含 `message.output_config.effort`），再看同一窗口，最后依据正的思考时长或 `thinking` 内容块标为 `thinking`。窗口、链节点和 API 请求缓存分别设有 256、2,048、512 的裁剪上限，不能依赖无限期回填。

### 4. dsh（`dsh`）

[解析入口 `dsh::resume`](../crates/dm-collect/src/dsh.rs)。`session` 头的 `id`、`cwd` 提供会话和项目，缺失时回退到文件父目录名和上一级目录名。`session/title` 更新标题，`user/message` 可更新会话时间。不同 ID 的会话头使文件失去可信的会话关联。

- 仅 `assistant/message` 且 `data.message` 为对象、四项总量非零时生成记录。`data.usage` 的 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` 分别直接对应四类 token。模型和提供方取 `data.message.source.model/provider`。推理等级先查 `source`，再查 `data`，各自先 `effort` 后 `reasoningEffort`。有 `data.message.id` 时按该 ID 去重。
- `step/start` 按 `data.turn` 和 `data.step` 的组合登记时间，两项均可缺失；只保留最多 256 个起点。有效助手用量取出并移除对应起点。总时差同时写入 `latencyMs` 和 `durationMs`；`data.stream[]` 中所有 `time`、`time0` 的最早值减去起点得到首字时差，允许 0，但 0 不参与首字平均。
- 注意两套时间转换：会话、助手事件及流式时间使用 `dsh_time`，正数小于 `10^12` 视为秒，其他正数按毫秒，支持数值字符串与 RFC 3339；`step/start` 使用通用 `timestamp`，整数按毫秒、字符串可为 RFC 3339。出现用量而无计时，应核对两端单位及步骤键。

### 5. Oh My Pi（`omp`）

[解析入口 `omp::resume`](../crates/dm-collect/src/omp.rs)。仅第一行可作为 `title` 标题槽；旧日志可直接以 `session` 头开始。没有看到 `session` 事件前不计用量。会话头提供 `id`、`cwd`，记录会话 ID 可回退到文件主名；冲突头撤销会话观察。

- `message` 只处理 `user`、`assistant`，用户消息只更新时间；助手消息以 `message` 为载体，`model_usage` 则以事件本身为载体。其他类型不在此汇总子代理用量。直接读取载体 `usage.input/output/cacheRead/cacheWrite`，跳过零总量。消息内整数 `timestamp` 非零时优先，否则用外层时间。
- 两种用量都用**外层** `id` 和 `timestamp` 以竖线拼接为签名，以识别分叉复制的记录。即使 ID 段为空，签名仍存在，只是 `nativeId` 为空；同时间且缺 ID 的行可能发生冲突。不要改用短 ID 单独去重。
- `thinking_level_change` 更新当前等级；单次按载体 `thinkingLevel`、`reasoningEffort`、`effort`、外层 `thinkingLevel` 查找，再回退当前等级。载体 `duration` 是毫秒，正且不超过 3,600,000 时四舍五入写入 `latencyMs` 与 `durationMs`，不由此推算首字。

**omp 记录的额度。** omp 没有自己的套餐，但会在 `agent.db` 的 `usage_history` 表中记录所用账号的额度。[`omp_quota::read_usage_history`](../crates/dm-collect/src/omp_quota.rs) 只读这张表：`account_id` 可能就是凭据本身，因此读取时立即算成 16 位摘要，原始值不离开该模块；没有账号或已用比例不是有限值的行被跳过；表结构与本版本识别的不一致时返回错误而不是猜测。窗口类型按标签文字判断，`limit_id` 不作依据，因为 omp 会把同一个 `limit_id` 用于不同窗口。同一账号同一类窗口有多条记录时取最后一条。

[`omp_history`](../crates/dm-server/src/quota/omp_history.rs) 把记录对应到提供方：`kimi-code` 的账号摘要对应 Kimi 凭据指纹，`openai-codex` 对应 ChatGPT 账号，`google-ai-<套餐>` 对应提供方 `google`（没有对应的命令行工具）。其他名称不做对应，相关记录不读取。合并规则见[页面功能](./features.md)，接口字段见 [HTTP API](./api.md)。

**dsh 与 omp 的模型映射**均通过 [`identity::apply`](../crates/dm-collect/src/identity.rs)：保留 `model`，提供方另存在 `modelProvider`；非空且非 `unknown` 的模型用 `model_display` 查显示名，仅当 `model_pricing_key` 命中才替换 `modelResolved`。例如 `qfmodel` 解析为 `qwen3.8-flash`，`gfmodel` 有计价映射但不要求有显示映射。`normalize_reasoning_effort` 将 `extra_high` 等归为 `xhigh`、`med` 归为 `medium`、`off` 归为 `none`，忽略 `auto`、`default`、`orchestrator`、`worker` 等非等级值。

### 6. ZCode（`zcode`）

[解析入口 `zcode::parse_db`](../crates/dm-collect/src/zcode.rs)。在同一只读事务中读取 `session` 目录及 `model_usage`，后者按 `session_id` 左连接 `session.id`，筛选 `started_at < 20000000000000` 并按其降序遍历。`1 ≤ started_at < 100000000000` 的整数按秒转毫秒，其余不转换。

- `input_tokens` 包含缓存。先把输入截到非负，再把读取 `cache_read_input_tokens` 限制到输入量以内，写入 `cache_creation_input_tokens` 限制到扣除读取后的剩余量，最后以余额作为 `inputOther`。正的 `output_tokens` 已含推理；仅在非正时改用非负 `reasoning_tokens`，不能把二者相加。总量为零时跳过。
- `nativeId = zcode:<rowid>`，去重键还包含数据库路径。不能改用结果序号，因为插入较新的记录会改变排序。同一 `rowid` 在不同库中互不覆盖。
- 用量行的项目只取 `session.directory`。会话目录排除 `time_deleted` 非空的行，工作区按 `directory`、`cwd`、`owner_project_path` 顺序选择，同时读取 `title`、`time_created`、`time_updated`、`time_archived`；这些可选列缺失时按 `NULL` 处理。目录中没有会话不等于删除相应历史用量。

**ZCode 记录的额度。** ZCode 桌面端每次向套餐账单接口（`…/zcode-plan/billing/balance`）请求后，会把完整的返回结果写进 `v2/logs/<日期>.log`。[`zcode_quota::read_latest_plan_balance`](../crates/dm-collect/src/zcode_quota.rs) 从今天和昨天的日志末尾向前找最新一条成功的返回：请求失败（`success` 不为真）或返回码非零的行跳过；`server_time` 超过 24 小时的不再使用。每个额度桶带总量、已用量、剩余量和单位（Token），所属套餐的名称与额度周期通过 `user_plan_id` 和 `entitlement_id` 从 `plans` 中查出。日志先读文件末尾 4 MiB，找不到再读整个文件。这张日志是 ZCode 的内部格式，没有文档；无法解析的行直接跳过。

[`zcode_plan`](../crates/dm-server/src/quota/zcode_plan.rs) 把一次返回变成本机 ZCode 账号（`zhipu:default`）的卡片：每个额度桶一个窗口，百分比等于已用量除以总量，同时带上数量；`one_time` 周期对应 `one_time` 窗口，到期时间写入 `resetsAt`，其他周期按名称对应 `monthly`、`weekly`、`session`，无法识别的周期不生成窗口。合并与显示规则见[页面功能](./features.md)，接口字段见 [HTTP API](./api.md)。TokenPulse 不调用需要 ZCode 登录令牌的接口。

### 7. Grok Build（`cursor`）

[本地快照与账号缓存解析](../crates/dm-collect/src/cursor.rs)是两条独立输入。`usage.json` 同目录的 `meta.json` 可缺省；存在但 JSON 无效会使解析失败。会话 ID 依次取用量文件、元数据中的 `sessionId` 和会话目录名。工作区取 `meta.workspacePaths[0]`。

- 遍历 `turns[]` 的对象项，有非空 `modelUsage` 对象就按模型分别生成记录，否则读轮次字段并回退到 `session.primaryModelId`。只有**整个轮次数组未产生任何记录**才尝试 `session` 汇总，不能将汇总与明细相加。时间优先 `endedAt`，再依次使用 `updatedAt`、`meta.updatedAtMs`、`meta.createdAtMs` 的首个正时间。
- `inputTokens` 含缓存，按 ZCode 的次序扣减 `cachedReadTokens` 与 `cacheCreationTokens`，输出取非负 `outputTokens`。只保留非零总量。调用数依次取模型级 `modelCalls`、轮次或汇总的 `modelCalls`、`turnCount` 中首个非零值，至少为 1。轮次键依次取 `turnId`、`turnNumber`、从 1 开始的序号；签名为 `grok:<会话>:<轮次键>:<模型>`，汇总为 `grok:<会话>:session`，分模型的汇总再附 `:<模型>`。
- 账号缓存路径依次取 `TOKENPULSE_CURSOR_CACHE`、`DORAMONITOR_REWRITE_CURSOR_CACHE`、配置项 `cursorCache`、数据目录的 `cursor-usage.json`。要求 `cells` 为数组、`available` 为 `true` 且 `fetchedAt` 是有效 RFC 3339 字符串。只保留正 `tokens` 且 `day` 可解析为本地日期的单元，按本地午夜归日。采集器只读缓存，不拉取账号数据。
- `cursor_account_cells` 保存原始总量。`reconcile_one_cursor_day` 删除受影响日期的旧残余行，按当天小写模型名统计 `requests > 0` 的实测总量，从每个单元分别扣除。仅为正余额生成 `session = "cursor"`、`requests = 0`、`sourceCostEstimated = true` 的行。余额 `n` 的未缓存输入为 `floor(n/10) + (n % 10 > 5 ? 1 : 0)`，其余全为缓存读取。例如 105 个余额拆成 10 和 95，不增加输出或写入。实测来源移除后会据原始单元重新核算。

### 8. Antigravity（`antigravity`）

[解析入口 `antigravity::parse`](../crates/dm-collect/src/antigravity.rs)。会话存在、会话属性和用量来自不同对象：

| 来源 | 读取与归属 |
| --- | --- |
| `brain/<会话>/.system_generated/logs/transcript.jsonl` | 常规发现按该固定路径检查文件存在，取目录名登记会话，采集器不打开正文，不生成用量。 |
| `conversation_summaries.db` | 表 `conversation_summaries` 以 `conversation_id` 建目录；`workspace_uris` 只取 JSON 数组第一项，接受本地 `file://` 路径（可含 `localhost`），解码有效百分号转义并处理 Windows 盘符。可选列还包括 `title`、`last_modified_time`。 |
| `conversations/<会话>.db` | 文件主名提供会话 ID；`gen_metadata` 提供模型和计时索引，`steps.metadata` 才产生用量。记录本身以未知工作区构造，另通过会话键关联目录。 |

解码二进制字段时，以下编号均相对于所在消息，不是 SQL 列号：

1. 取 `gen_metadata.data` 的字段 1 为 `chat`，用 `chat.4` 中的消息 ID（7）及模型枚举（1）建索引。模型信息来自响应名 `chat.19` 和显示名 `chat.21`。先按消息 ID 查，再按枚举查；同一枚举保留先建立的映射。`model_name` 处理 `Orchestrator(...)`、`Worker(...)` 和等级后缀，分离展示名、计价键与推理等级。
2. 取 `steps.metadata` 的字段 9 为用量。字段 1 是模型枚举，2、3、4、5 分别是未缓存输入、输出、写入、读取；时间取 `metadata.1.1` 的秒数乘 1,000。无消息 ID 且无模型映射，或总量为零时跳过。消息 ID 非空时作为签名；否则组合 `anon:`、枚举、时间及输入、输出、写入、读取四项，不填 `nativeId`。
3. 仅当 `step_type == 15` 且该步骤的 `idx` 可读为整数时，用 **`metadata.20.3`** 引用 `gen_metadata.idx`，不是直接用步骤序号连接。`chat.11`、`chat.12` 分别是首字与流式时长，按秒和纳秒折算毫秒；两者齐全才相加为总耗时。旧表缺少索引或步骤类型列时可降级读取用量而没有计时。

## 增量采集：读取边界与重扫范围

### 先区分读取器

[`transcript.rs`](../crates/dm-collect/src/transcript.rs) 的 `Log::parse` 决定**哪一段字节允许交给解析器**；`read_log_line` 决定**其中一行能否作为事件解析**。它们不是同一个限制。

| 格式与入口 | 使用者 | 提交边界 |
| --- | --- | --- |
| `Jsonl` | Codex、Kimi `wire.jsonl`、Claude Code、dsh、omp 的非压缩日志 | 在游标至本次打开时的文件末尾之间反向查找最后一个 LF。只解析到该 LF（含），即使尾部已是合法 JSON 也要等换行；超长尾部例外见下文。 |
| `ZstdFrames` | dsh `*.jsonl.zstd` | 游标是**压缩字节偏移**。在完整帧边界检查解压后的逻辑行，可能合并多帧再提交。 |
| `ZstdSnapshot` | Codex `*.jsonl.zst`、`*.jsonl.zstd` | 每次需要解析时从头流式解压，不生成续读游标。解码正常结束时，不带 LF 的最后一行也可交给事件解析器。不能套用 dsh 的残帧暂缓规则。 |
| `JsonSnapshot` | Kimi `state.json` | 整个 JSON 对象一次反序列化，无行游标，不要求 LF。 |
| `PreparedParser::Snapshot` | ZCode、Grok 本地及账号文件、Antigravity | 调用专用文件解析器，不经 `read_log_line`。快照变化后重新解析，再比较解析结果。 |

**16 MiB 是单行字节上限，不是文件上限。** `read_log_line` 最多先读 `16 × 1024 × 1024 + 1` 字节，按读取到的字节长度判断，已读到的 LF 也计入，CRLF 占两字节。恰好 16 MiB 可交给解析器；超过时若尚未读到 LF，继续跳到 LF 或输入结束，然后清空行缓冲。函数仍报告本轮读到了数据，外层循环继续处理邻行，不把长行的后半段误当独立 JSON。压缩日志按解压后字节判断。此上限不适用于整份 JSON、SQLite 或会话预览。

- **普通 JSONL 的未闭合尾行**：尾部不超过上限时，游标停在上一条完整行之后；没有新 LF 就不前移。尾部一旦超过上限，游标直接前移到本次文件末尾，并保存 `discard_tail = true`。下次追加仍无 LF 时继续丢弃；出现 LF 时先跳过它及之前的后缀，再恢复正常读取。恰好 16 MiB 的无 LF 尾部会先等待，补上 LF 后成为超限行。
- **dsh 的帧组**：`parse_frames` 逐帧解码。如果完整帧结束时，末次 LF 后尚有 1 到 16 MiB（含）的字节，暂不提交整组，连组内前面的完整行也一起等待。只有帧末恰好在行边界，或已确定尾行超限，才可推进压缩游标；后者同样设置 `discard_tail`。帧组解压总量超过上限会从上一个提交偏移重新流式解压该组，**不会丢弃组内所有短行**。读取帧内容时发生 `UnexpectedEof` 停在上次提交点，其他解码错误向上传递。
- **独立读取器**：[会话预览](../crates/dm-server/src/session_preview.rs) 的 `read_jsonl_messages` 对单文件读取流限制 8 MiB（压缩文件在解压后限流），再用 `read_line`，最多收集 4,000 条消息，单条文本按 6,000 字符截取，分页 `limit` 限 1–300。它不使用采集游标。[Codex 额度日志扫描](../crates/dm-server/src/quota/collect.rs) 只在 `sessions` 中查普通 `.jsonl`，最多检查按修改时间倒序的 10 个候选，各取末尾 256 KiB 逆序找 `rate_limits`。两者均不能说明用量日志的续读位置。

### 检查点与变更判定

1. **工具级配置。** `restore_checkpoint` 先核对 `PARSER_VERSION`（当前为 13）。不兼容的检查点不复用；服务端等待可成功发现数据源后再重建。`compute_config_hash` 纳入解析版本、有序根和账号路径、设备标识、当前本地 UTC 偏移、规范化作用域及预处理身份。Kimi 按 `config.toml` 和 `workspaces.json` 的文件戳缓存解析后的映射；改动触发重新发现，只有解析身份等配置内容改变才触发工具级 `reset`，不是保存一次文件就必然重建。
2. **候选文件。** `scan_paths_delta` 只处理可定位的脏路径；缺少初始配置、命中需重新发现的目录或配置、配置标识改变时退回 `scan_delta`。完整枚举会核对实际路径集合，不以文件数相同推断无删除。完全没有可用根或候选来源时返回 `SourceUnavailable`，目录枚举失败也不会把未读到的文件当成删除；可成功枚举的空目录则可能清除旧贡献。定点扫描确认文件不存在时也可直接发出 `Remove`。
3. **文件戳与依赖。** 比较根优先级、纳秒修改时间、文件大小和依赖戳。SQLite 主库跟踪同名 `-wal`，`-shm` 通知也可映射到主库，但不进入依赖戳；Antigravity 的 `conversation_summaries.db` 还会跟踪 `brain/*/.system_generated/swarm/members.json` 的文件戳（跳过软链），用于同步 Swarm 成员与从属关系变更；Grok `usage.json` 跟踪 `meta.json`。主文件或依赖修改距今不足 2 秒、或无法计算已过时间时，不能仅靠相同文件戳跳过，**不是禁止提交两秒内的文件**。Windows 使用目录枚举元数据时，还会按 32 个分片轮换核实文件元数据。
4. **游标校验。** 待读文件才按需解码检查点中的 `cursor_blob`；解码失败则该文件从头解析。仅 `Jsonl` 和 `ZstdFrames` 支持续读。要求依赖未变、游标存在、偏移不超过旧大小、文件身份相同（可取得的创建时间，Unix 另含设备号和 inode），且游标之前的首部、中部和末部各至多 1 KiB 的抽样指纹匹配。文件增长才走 `can_resume`；大小相同且校验通过走 `matches_unchanged`，可只更新文件戳。缩短、身份或指纹不符则从头解析。**抽样不是全文校验**：同大小改写或增长时改写未采样区域都可能漏检，单改 mtime 不保证重放。
5. **解析与提交。** 续读恢复 `ParserState`、会话和已有记录数；原会话消失、ID 或首个可关联序号改变时放弃增量，从头解析。读取后再取文件戳，不一致产生 `usage log changed during scan`。完整发现路径对此最多尝试 3 次，多文件批次仍不稳定时可暂缓该文件；定点扫描不走这层重试。没有内容变化时可无动作或 `TouchStamp`，其余按情况 `Append`、`Replace`、`Remove`。`Writer::apply_delta` 成功后才调用 `Collector::commit` 推进内存检查点。

[SQLite 读取器](../crates/dm-collect/src/sqlite.rs) 设置 5 秒忙等待。WAL 不存在或为空时先尝试 `immutable=1` 只读 URI；需要时再常规只读打开。仅特定打开、锁、只读或 I/O 类错误才触发将主库及存在的 `-wal`、`-shm` 复制到临时目录，在副本上以可读写方式查询。缺表、SQL 不兼容等错误不靠复制修复。不要为解决锁错误而删除源库的 WAL。

### 去重与候选恢复

`usage_key` 按工具内的签名生成记录键。Codex 响应、Kimi 组合签名及其他原生签名分属不同键类型；没有签名时一般使用路径和文件内记录序号，ZCode 使用库路径与 `nativeId`。序号按解析出来的记录计数，不是物理行号。一次文件贡献中同签名保留先出现的记录。不能仅凭相同模型、相同秒或相同会话判定重复。

不同文件竞争相同工具和记录键时，存储层优先选择根优先级数值较小的文件。Codex、Kimi、dsh、omp 同优先级再取更早的修改时间，最后按路径字节序；其他工具同优先级直接比路径。`record_conflicts` 记录竞争来源。已有贡献被移除或替换且需要恢复候选时，写入结果返回 `rescan_paths`，工作线程调用 `force_rescan_paths_delta` 对这些文件强制重读。这不是用户刷新接口的通用行为。

### 监听与轮询

[监听器](../crates/dm-server/src/watcher.rs) 以日志目录为根，Kimi 另监听工具根，ZCode 监听 `cli/db`，Grok 另监听账号缓存的父目录，Antigravity 监听各配置根。[工作线程](../crates/dm-server/src/usage.rs) 启动时执行一次完整发现，之后按以下途径调度：

- Windows 原生通知以 300 毫秒静默期合并，同批最长等待 1 秒；每 5 秒检查监听根状态，收到失效通知时也会重新检查。路径批次与整工具扫描并存时后者优先。
- 不支持原生监听的平台或 WSL UNC 根会把对应**工具**加入 10 秒轮询。另有覆盖全部工具的 `scanIntervalSec` 周期扫描，默认 300 秒，限在 15–3,600 秒；这不是 WSL 专用轮询间隔。

## 排障与开发验证

| 症状 | 优先检查 | 处置 |
| --- | --- | --- |
| `installed: true` 却无用量 | 根是否多填一层，是否只有元数据；`status`、扩展名、事件类型、隐藏工具和设备范围 | 按表修正工具根，配置加载后核对 `sources[].roots`；确认真实用量事件存在，再刷新并查看明细。 |
| 只有最后一条或最后一批迟迟不出现 | 格式是普通 JSONL、dsh 帧流还是 Codex 压缩快照；末尾 LF、完整帧及超长尾部状态 | 让写入端完成换行和压缩帧；对已超限行修正写入端的事件大小，不能靠下一次追加恢复该行。 |
| 改写旧日志后刷新仍是旧值 | 文件戳、旧游标抽样范围、检查点版本，是否只是重新枚举 | 用独立测试根和全新的采集器对照从头解析结果。对任意中段改写不能依赖追加检测；修改解析语义时明确安排检查点失效，不手改生产库偏移。 |
| 会话有记录但无法预览，或明细存在却不进会话 | 区分 `session` 文本和作用域关联；核对头部冲突、`first_linkable`、Kimi 路径、Antigravity 的独立正文文件 | 先核对目录观察及日志来源，再按[会话管理](./sessions.md)检查预览路径、限额和脱敏，不补造关联 ID。 |
| 缓存总量或费用异常 | 输入是否已包含缓存；写入总量与有效期分档是否重复；账号行是否已扣除实测量 | 先复算一条记录四项之和，再对照 `priceId`、`sourceCostEstimated`、`costEstimated`。不要用总费用倒推原始 token。 |
| 扫描报错后仍能看到旧数据 | 读权限、原生数据库及 WAL 可读性、快照 JSON 完整性、扫描期间写入 | 按服务端错误修复来源，等写入稳定后再刷新。检查点在增量成功写入后推进，旧数据不是本轮读取成功的证明。 |

修改采集器时，先用脱敏的最小文件确定输入事件和预期四项计数，再沿 `Source::discover`、`classify_dirty_path`、`prepare`、工具解析器、`usage_key`、`build_contribution` 与 `Writer::apply_delta` 逐层检查。新增格式应同时覆盖全目录发现、文件通知、依赖变化、续读或快照选择；更改序列化状态、去重键或历史解析结果时，评估 `PARSER_VERSION` 和既存数据重建。以下是可在仓库根目录按改动选择的定向回归用例：

```sh
cargo test -p dm-collect skips_oversized_lines_across_appends_without_losing_valid_neighbors
cargo test -p dm-collect growth_after_a_rewrite_is_not_an_append
cargo test -p dm-collect dsh_resume_waits_for_a_complete_frame_and_line_after_restart
cargo test -p dm-collect claude_incremental_append_emits_timing_patches_for_committed_records
cargo test -p dm-store delta_conflict_deletion_returns_runner_up_for_rescan
cargo test -p dm-store delta_reconciles_cursor_days_and_rebounds_on_remove
```
