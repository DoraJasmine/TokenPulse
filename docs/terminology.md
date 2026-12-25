# TokenPulse 术语与字段口径

本文按数据流区分采集记录、用量汇总、官方额度和同步摘要。代码、配置和接口中的标识符保留原拼写；中文说明应同时写清数值的单位、范围和缺值含义。页面入口及筛选联动见[页面功能与指标计算](./features.md)。

## 1. 来源与身份

| 术语 | 标识符 | 含义和使用边界 |
|---|---|---|
| 工具 | `tool` | 产生日志的应用，亦是用量的分类维度。[Tool::ALL](../crates/dm-core/src/lib.rs) 包含 `codex`、`kimi-code`、`claude-code`、`dsh`、`omp`、`zcode`、`cursor`、`antigravity`。扩展适配器有自己的支持列表。 |
| 工具调用事件 | `ToolEvent`、`toolEvents` | 日志内记录的函数或工具调用。一次模型请求可包含多次调用，不能把调用次数当成请求数。 |
| 额度提供方 | `provider` | 官方额度所属的账号体系，如 `openai`、`kimi`、`antigravity`。例如 Codex 是工具，OpenAI 是其额度提供方。 |
| 模型提供方 | `modelProvider` | 采集源给出的可选模型上游信息，不是工具 ID，也不是额度账号或价格键。 |
| 记录模型、显示名、计价身份 | `model`、`modelDisplay`、`modelResolved` | 在请求记录中分别表示记录的模型名、界面名称和归一化后的计价模型。**汇总行 `models[].model` 使用计价身份分组**，不保证等于每条记录的 `model`。`modelAliases` 只改变显示。 |
| 工作区 | `workspaceKey`、`workspaceName` | 前者用于分组和筛选，后者用于显示，可设别名。本机 `Workspace::from_path` 规范化路径，缺失时键为 `__unknown__`。对端摘要可能仅有受保护的标识，不应把任意键当作本机可写路径。 |
| 会话及来源作用域 | `sessionId`、`session`、`sessionScope` | 会话 ID 与来源作用域共同帮助区分同名会话。用量过滤的 `session` 匹配 `session_id` 或 `session`；`sessionScope` 是十六进制编码的来源标识，不是账号或设备名。会话详情地址使用 `scope`。 |
| 用量事件范围 | `usageScope` | [Kimi Code 采集器](../crates/dm-collect/src/kimi.rs)处理 `usage.record` 时接受缺省或 `turn`，不把 `session` 累计值再作为一轮相加。与 `sessionScope` 无关。 |

用量查询的 `model` 可匹配原始模型或计价身份；`resolved` 只限计价身份。需要重现模型行时，先查[本地过滤和分组](../crates/dm-store/src/lib.rs)的 `Filter`、`Usage`，再对照[汇总输出](../crates/dm-server/src/usage_query.rs)的 `summary_payload`，不要用显示别名代替筛选键。

## 2. 用量、费用与计时

### 2.1 账本、记录和聚合桶

- **用量账本**是数据目录中的 `usage.sqlite3`。`usage_records` 存储采集器规范化的用量记录；`usage_daily_rollups` 是本机查询使用的按日预聚合数据。用量记录不包含问答正文或固定成交价。官方额度使用独立的 `quota.sqlite3`。
- **用量记录**（`Record`）是计量单元，不承诺一行只代表一次原始调用。`requests` 是该记录贡献的请求数，`estimatedRequests` 表示其中的估算请求数。请求日志的 `total` 计可分页记录，汇总的 `totals.requests` 累加请求数。
- **按日聚合桶**（简称日桶）按日期和其他维度合并计量。日桶没有足以重建每次调用的时间和会话信息。趋势的小时桶、对端摘要的日桶和额度窗口不是同一概念。
- **时间**：用量 `time` 及过滤参数 `from`、`to` 使用 Unix 毫秒；`day` 是 `YYYY-MM-DD` 日历日期。用量 `[from, to)` 不含结束毫秒，日期 `start`、`end` 包含结束日。额度区间的结束条件不同，见下文。

### 2.2 Token 四分项

| 工程术语 | 页面常用名 | 记录字段 | 计价字段 |
|---|---|---|---|
| 普通输入 | 新增输入 | `inputOther` | `input` |
| 缓存读取 | 缓存读取 | `inputCacheRead` | `cacheHit` |
| 缓存创建 | 缓存写入 | `inputCacheCreation` | `cacheWrite`、`cacheWriteLong` |
| 模型输出 | 输出 | `output` | `output` |

输入合计为前三项之和，`totalTokens` 再加模型输出。`cacheCreationShort`、`cacheCreationLong` 是缓存创建量的细分，不是额外 Token。`cacheHitRate` 是缓存读取量除以输入合计，返回比例而非百分数；输入合计不大于零时返回 `0`。组成条的每个分项则除以**总 Token**。

例如普通输入 200、缓存读取 600、缓存创建 200、输出 250：输入合计 1,000，总量 1,250，命中率为 60%，缓存读取占总量的 48%。跨记录计算命中率应先分别求和，不平均各行命中率。

### 2.3 价格、估算与节省

| 术语 | 计算或判断 |
|---|---|
| 估算费用 `costCny` | 查询时按每百万 Token 的有效单价分项计算，以人民币元汇总。USD 单价按 `fxRate` 折算为 CNY；USD 显示金额再由 CNY 除以汇率。币种切换不是修改计价身份。 |
| 计价规则 `priceId` | 命中的价目规则标识。匹配自定义项后可为 `custom:<模型匹配项>`；未命中目录且没有完整自定义价格时为空字符串并累计 `unpricedRequests`（界面显示「未定价」）；不等同于 `modelResolved`。 |
| 估算标记 `sourceCostEstimated`、`costEstimated` | 前者来自采集源，后者是报价结果。目录估算、推断匹配、无法确定分时时段等均可能导致估算。自定义普通输入、输出、缓存读取单价都有效时可清除报价初始估算标志，但不能消除来源估算和未分类双档写入造成的估算。 |
| 缓存写入分档 | 未分类量为 `max(缓存创建 − 短档 − 长档, 0)`，按两档单价的算术平均价计费；缺长档价时使用短档价，缺短档价时使用普通输入价。存在长档价且未分类量大于零才由此项触发估算。 |
| 缓存节省 `cacheSavedCny` | 逐记录计算 `inputCacheRead × max(普通输入单价 − 缓存读取单价, 0) / 1,000,000`，再求和。不是扣除缓存写入成本后的净收益。 |
| 点数 `credits` | 记录携带的独立计量值。`credits > 0` 时该记录 `costCny` 和 `cacheSavedCny` 都为零，不把点数按汇率换算。与额度快照的 `creditsBalance`、重置卡 `resetCredits` 分开。 |

[计价代码](../crates/dm-core/src/pricing.rs)中 `classify` 先检查全输入量是否**超过**长上下文阈值，再处理支持分时价的条目。分时按 UTC+8 判断：周一至周五且不在目录 `holidays` 中，09:00–12:00、14:00–18:00 为峰时，结束时刻不含在内。无有效时间时采用峰时并标记估算。单价覆盖与示例见[计价体系](./pricing.md)。

### 2.4 首字延迟与生成速度

`latencyMs` 表示请求延迟，`firstTokenMs` 表示首个输出 Token 的等待时间（TTFT），`durationMs` 为来源给出的生成时长。三者不能互相替代。

| 汇总字段 | 样本条件与公式 |
|---|---|
| `avgTtftMs`、`ttftSampleCount` | 仅纳入 `requests == 1`、`estimatedRequests == 0` 且 `1 ≤ firstTokenMs ≤ 600000` 的记录。有效毫秒之和除以有效样本数，四舍五入到整数毫秒。 |
| `avgTtftApprox` | 有有效样本且**全部**带 `ttftApprox` 时为真；真值显示 `~`。混合样本为假，不代表每条都精确。 |
| `avgSpeed` | 优先用正 `durationMs`；否则在 `0 < firstTokenMs < latencyMs` 时用差值，再否则用正 `latencyMs`。仅纳入输出 `≥ 100 Token`、有效生成耗时 `≥ 250 ms` 且单条速度 `≤ 1,000 tok/s` 的记录。结果为 `1000 × 合格输出 Token 之和 / 合格生成毫秒之和`，接口保留一位小数。 |

两种指标独立选样。例：两条记录分别在 1 秒生成 100 Token、3 秒生成 60 Token，整体速度是 `160 / 4 = 40 tok/s`，不是 `(100 + 20) / 2`。没有有效 TTFT 样本时，完整汇总不写入上述三个 TTFT 字段；没有有效速度时不写入 `avgSpeed`。界面用 `—` 表示不可用，不能在聚合前把缺失时长补零。

修改筛选规则时应同看 [dm-core 的贡献函数](../crates/dm-core/src/lib.rs)（`ttft_contribution`、`effective_generation_ms`、`speed_contribution`）、[dm-store 的 SQL 及 Totals](../crates/dm-store/src/lib.rs)、[汇总序列化](../crates/dm-server/src/usage_query.rs)的 `totals_value` 和[前端格式化](../frontend/src/lib/format.ts)。只改展示层不会改变入选样本。

## 3. 官方额度与观测质量

**额度快照**（`ProviderQuota`）描述来源最近一次已知状态。`available`、`reason`、`fetchedAt` 和 `windows` 分别说明可用性、原因、观测时刻和窗口。**额度样本**（`QuotaSample`）记录一次窗口观测，时间为 `sampledAt`。`usedPercent` 以 0 至 100 的百分数表示，不是 `cacheHitRate` 那样的比例；剩余为 100 减已用。`resetsAt` 缺失不表示已重置。

**账号键 `accountKey` 不是一律经过验证的用户 ID**。[身份解析](../crates/dm-server/src/quota/identity.rs)与[样本索引](../crates/dm-server/src/quota/index.rs)将已验证主体 `Verified` 和凭据指纹 `Credential` 按提供方及相应标识归组；命名账号 `Named`、设备内身份 `DeviceLocal` 则保留设备维度。旧的 `default` 不能直接跨设备认作同一人。页面卡片归并和后端样本分组是两个步骤。

### 区间消耗

[consumption.rs](../crates/dm-server/src/quota/consumption.rs) 解析查询窗口，[estimator.rs](../crates/dm-server/src/quota/estimator.rs) 计算每个账号和窗口的观测增量。`day` 优先；显式 `from`、`to` **包含结束毫秒**，单日终点是下一当地零时减 1 毫秒。仅传 `from` 时结束于当前时刻。`all` 和 `90d` 均回看 90 × 24 小时，不表示整个用量账本。

- `sampleCount` 是参与计算的点数；`inRangeSampleCount` 只计窗口内的点。同一重置周期内，必要时可采用起点前最多 6 小时的最近样本、终点后最多 30 分钟的首个样本。`observedStart`、`observedEnd` 因此可能在请求区间外。
- `deltaPercent` 是累计的**百分点**。同一周期内计算非负净增量；若相邻已用值回落超过 1 个百分点，保留回落前已确认的高值，避免恢复时重复累计。跨重置则结算前段，新段从零计。例：20% → 90% → 重置后 40%，累计为 110 个百分点，不是 20 个百分点。
- 重置判定不等于数值下降。前值不超过 0.05% 时忽略空闲滚动；即使 `resetsAt` 未变，若相对前值或当前周期高点出现带外断崖回满（`drop ≥ 15% && curr ≤ 1%`、`drop ≥ 30% && curr ≤ 10%` 或 `drop ≥ 50% && curr ≤ 20%`），也会切分新周期（支持多步回落至 0%）。两个可解析的重置时刻相差不超过 2 分钟视为同一周期。两端都缺时刻时，下降至少 20 个百分点且降至不高于 10% 才按大幅回落判定。对于可识别的 5 小时、7 天或月度窗口，前值大于 0.05% 且至少一端缺重置时刻时，采样间隔达到整个周期也会分段。

| `status` | `deltaPercent` | `sampleCoverage` 与含义 |
|---|---|---|
| `no_samples` | `null` | `none`，无可用观测 |
| `insufficient` | `null` | `partial`，只有一个点，不能求增量 |
| `available` | 可为 `0` | 至少两个点且未跨重置；有观测缺口时仍为 `partial`，否则为 `full` |
| `reset` | 分段累计值 | `partial`，`crossedReset=true`；重置不等于离线 |

`hasOfflineGap` 表示观测覆盖不足，不是网络故障诊断。在至少两个观测点的计算中，周窗口的首尾空档或相邻间隔超过 6 小时、其他窗口超过 2 小时，或区间超过 1 小时且观测跨度不到一半，均可触发。跨当前时刻的区间评估缺口时只看到现在。

`attributionStatus` 与样本状态独立。`attributed` 表示按设备、工具、模型及窗口规则汇总了关联用量，不是上游逐请求扣费凭证；`no_attribution` 时 `usageTokens`、`usageCostCny` 为 `null`，不等于零。不能跨多个额度窗口直接累加这些关联值。

## 4. 设备、同步与工程用语

| 术语 | 统一写法与边界 |
|---|---|
| 本机、对端、远端 | 本机是当前服务所在设备；同步另一方称「对端」；SSH 主机和部署位置称「远端」。用量设备选择器使用 `local`、`wsl:…`、`peer:…`，不把会话地址的 `peerDevice` 当作通用选择器。 |
| 设备名称与安装标识 | 设置中的 `deviceName` 对应摘要的 `device`；安装身份 `deviceId` 来自数据目录的 `device-id`。改名不等于生成新身份。 |
| 摘要与明细 | [同步摘要](../crates/dm-server/src/sync/summary.rs)的 `days` 存日桶，`requests` 在这里是可选的明细数组，`requestsDays` 标识发布了明细的日期。与用量汇总中的数值字段 `requests` 同名不同义。 |
| 水位线 | 摘要中的 `usageWaterMark` 保持该大小写，发布用量时取生成时间，不是最后一次模型调用时间。桥接的水位线则按 `remote_sync` 的 `app_type` 取 `MAX(created_at)`，二者不能互换。 |
| 对端缓存 | [缓存模块](../crates/dm-server/src/sync/cache.rs)在数据目录的 `remote-cache/` 下使用 `peers-v7.json` 和 `remote-peers-v7.json`。有缓存不等于对端在线。 |
| 回退与回滚 | 首选数据不可用而改用备用来源称「回退」；撤销已执行的变更、恢复旧版本称「回滚」。 |
| 健康探测 | 本机 `/api/health` 检查服务响应；MCP 探测验证配置对应的协议握手。两者都不证明数据完整或上游凭据有效。 |
| 凭据与脱敏 | 凭据包括密钥、令牌和登录信息。脱敏、哈希和加密含义不同；描述时指明处理对象和传输范围，不在示例中粘贴真实值。 |

编写新说明时，先注明来自哪个响应及对象层级，再说明字段是缺省、`null`、空集合还是有效零值。页面及查询示例见[功能说明](./features.md)，来源差异见[数据源与采集](./tools.md)，对端覆盖与失败诊断见[已知限制](./limitations.md)。
