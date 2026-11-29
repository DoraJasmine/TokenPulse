# 额度估算逻辑说明

> 更新：2026-11-29。本文描述当前实现的端到端逻辑、代码位置与已知不足。
> 历史方案设计稿（含调研与取舍过程）见 git 历史。

## 0. 术语表（先读这个）

页面按 **AI 工具** 分类展示，而代码和存储里有三个容易混淆的概念：

| 概念 | 取值 | 用在哪 | 代码/存储里的字段名 |
| --- | --- | --- | --- |
| **工具** (tool) | `kimi-code`、`codex`、`claude-code`、`omp`、`zcode`、`dsh`、`cursor`、`antigravity` | 页面页签、用量采集、`/api/tools`、`/api/summary` 的 `tool` 参数 | `tool` |
| **额度账户族** (quota provider) | `kimi`、`openai` | 额度窗口归属、测算、样本/历史存储 | `quotaProvider`（v2）；`provider`（v1/兼容） |
| **模型厂商** (model vendor) | `kimi`、`openai`、`qodercn`、`alibaba` 等 | 定价表、模型识别 | `modelProvider` |

公开 API 和前端统一使用 `tool`，映射集中在 [quota-tool.js](../src/quota-tool.js)。
样本、历史和状态由 [quota-schema.js](../src/quota-schema.js) 双读规范化，[quota-migration.js](../src/quota-migration.js)
自动备份并原子迁移为 v2；键字符串、历史数值和调度锚点保持不变。三者的桥接关系：
`openai` 账户族 ⇔ `codex` 工具；`kimi` 账户族 ⇔ `kimi-code` 工具
（但"全部客户端"范围下其他客户端的 Kimi/GPT 模型用量也计入）。

## 1. 数据来源

- **额度采样**：daemon 每 60 秒（[quota-sampler.js](../src/quota-sampler.js)）拉取
  Kimi 官方额度接口和 Codex rate-limit 快照；daemon 未运行时由 Web 自动回退承担。daemon 的 PID 文件每 15 秒刷新心跳，
  Web 仅在心跳健康时让出采样，心跳过期约两分钟后恢复，避免重复采样和进程退出后的永久停采。按窗口（`session` 5 小时 / `weekly` 7 天）
  写入 `~/.doramonitor/quota-estimator/samples.jsonl`，去重键为
  `[provider, accountKey, window, sampledAt, source]`，保留 **90 天**。`usedPercent` 以 JSON 数值
  保存，代码不会强制取整；Kimi 官方目前提供整数百分比，因此精度主要受上游粒度限制。
- **用量记录**：本地采集（各工具的会话文件）+ 跨设备 peer 同步（WebDAV/SSH）。
  每条用量带 `tool`、模型、四种 token 类型、成本；peer 合成记录带 `device` 与 `peer: true`。
- **归属过滤**：[quota-models.js](../src/quota-models.js) 把用量按模型/工具映射到账户族；
  `usageScope`（全部客户端 / 仅 Kimi Code / 仅 Codex）决定"仅本工具"时其他客户端用量
  是否被记为 unknown。
- **设备范围** `deviceScope`（`all` / `local` / `peer:<deviceName>`）：只过滤参与
  `usageBetween` 的用量记录；**额度样本（`quotaSamples`）始终账号级合并**。默认 `all`
  （全部已同步设备）。仅选本机时估算偏「本机贡献」，不是整账户真实成本。
  `peerCoverage` 在 `local` 时不要求 peer 水位；单 peer 时只检查该侧。容量缓存键含
  `deviceScope`，避免与「全部设备」串缓存。

## 2. 区间构建（[buildIntervals](../src/quota-estimator.js)）

相邻额度样本两两配对：`usedPercent` 严格增长即形成一个区间：

- `dp` = 额度消耗百分点；`usageBetween` 统计区间内分模型 token 与成本；
  额度不变（闲置）期间不产生区间，也不打断链条；同一时间戳的重复样本只保留最高已用百分比，
  非正时长区间不会进入估算或长程合并；
- **覆盖率**（`peerCoverage`）：peer 水位线落后于区间终点 → `pending`；peer 快照缺失
  或陈旧 → `provisional`；区间内 unknown 用量 >10% → `provisional`。旧版 peer
  （快照里没有 `quotaUsage`/`usageWaterMark`）不参与覆盖判定。

**兼容长程区间（功能已退役）**：`mergeLongIntervals` 把首尾相接的区间链合并，达到时长门槛即切分：
5 小时窗口 ≥30 分钟，7 天窗口 ≥6 小时。只使用自动采样（手动校准样本排除）；目前仅供兼容 API 使用。

## 3. 标准估算（[estimateWindow](../src/quota-estimator.js)）

先排除非有限数值、非正额度增量/时长和负成本区间；有效样本 = 覆盖率为
complete/provisional 且 token>0 的区间。至少 5 个有效费用样本时，对 `log(成本 / dp)` 计算中位数和
MAD（中位数绝对偏差），偏离中位数超过 `3.5 × max(1.4826 × MAD, 0.25)` 的区间会被剔除。
这只检测**每 1% 额度对应费用**的异常，不按 Token 总量删样本；最小尺度避免 MAD 为 0 时误剔除正常波动。
拟合、局部估算和观测历史统一使用剔除后的区间，并通过 `outlierCount`、`outliers_excluded` 公开处理结果。

按缓存命中档 85/90/95/98% 各出一行，方法与置信度：

1. **拟合路径**（样本 ≥5 且跨度 ≥5%）：对各区间的"每 1% 额度的 token 构成"做非负最小二乘，
   得到分模型费率拟合；区间内命中率用 `interpolated`，外推档用 `extrapolated`。
2. **局部路径** `local`：命中率 ±2.5%（放宽 ±5%）邻域内的直接观测中位数。
3. **价格弱先验** `modeled`：没有足够 token 观测时，用区间成本 + 刊例价反推。
4. **insufficient**：以上都不可用，不编造数字。

**金额 → token 的两步换算**（用户视角的核心逻辑）：

1. `costCapacity`：按时间、额度跨度和区间时长计算权重，以 `Σ(权重 × 成本) / Σ(权重 × dp) × 100`
   得到 **等效人民币**（`api-list-price` 口径）。先聚合再相除，避免新增短区间时中位数跳档；
   同一批次四个缓存档共用这一金额基准，局部命中率样本只调整 Token 换算结构，不再各自计算金额；
   各区间"烧完 100% 额度所需金额"的 25%/75% 加权分位数仅用于波动范围；
2. `tokensFromCost`：对指定命中率构造 1000-token 输入批次（缓存读取按该命中率、缓存创建
   与模型输出占比取自实际用量结构、按模型结构 mix 加权），用刊例价算出**每 token 综合单价**，
   金额 ÷ 单价 = **估算Token总量**。UI 上"估算模型"标注的就是这个结构。双档缓存写入按
   `docs/pricing.md` 的规则处理：TTL 已知时精确计价，未知时对未分类部分使用两档简单平均。

**置信度分数**（0–100）：样本数(≤25) + 跨度(≤20) + 覆盖率(complete 20 / provisional 8)
+ 方法分(4–15) + 拟合残差分(≤20) − 异常剔除扣分（每个 2 分，最多 10 分，总分最低为 0）。
provisional 只降分，不隐藏结果；剔除区间的详情会显示数量，质量原因包含 `outliers_excluded`。

## 4. 长程交叉校验（已退役）

长程结果不再在页面展示，后台也不再发起新的长程定期测算；普通测算是唯一主动展示和定期写入的结果。
为避免破坏旧客户端和既有数据，`longTermTargets` 计算、`estimateKind=long-term` 历史查询及历史文件暂时兼容保留，
不删除、不迁移，也不再把长程结果作为产品功能或展示依据。

## 5. 触发机制（谁会写一条测算记录）

| 触发 | 说明 |
| --- | --- |
| **标准定期调度** | 5h 和 7d 各有独立锚点：本窗口经过 ≥1 小时且额度增长 ≥4%，或增长 ≥10% 时触发。两个条件仍为或关系 |
| **手动立即测算** | 额度页"设为测算起点 / 结束并立即测算"（`manual` / `manual-end`） |
| **校准** | 手动校准起止（`reanchor` 等） |
| **打开看板** | 只更新展示、缓存和有效最高纪录，不写测算历史；算法版本变化会立即使旧缓存失效 |

百分比下降或重置时间变化都会重新锚定，同一调度链的最小间隔为 5 分钟。定时失败或没有有效结果时
不前进锚点，下一分钟重试。成功后本次终点成为下次起点。**连续测算区间只用于结算和展示本段实际用量**；
容量估算使用截至本次终点的全部历史有效样本，不读取终点之后的数据，通过时间衰减、异常剔除和稳健聚合
避免短区间的模型组合或少量高价请求造成数倍跳变。区间结果不覆盖看板缓存。历史以
`[provider, accountKey, usageScope, deviceScope, estimateKind, window, cacheHitRate]` 为键链式去重；没有新观测终点的定期目标
不会重复写空批次。容量估算仍使用截至终点的历史样本，但历史记录只保存本次区间的 `observations`，
用于展示实际 token、成本、增量、分模型 token 和缓存命中，避免四个缓存档重复写入整段历史导致内存和磁盘占用增长失控；
旧记录明细为空时按本次区间重建。`calculationStartAt` / `calculationEndAt` 是连续测算区间；`dataRange` 是截至终点
参与估算的有效观测范围，可能早于本次起点，不能替代测算区间。历史键含
`[provider, accountKey, usageScope, deviceScope, estimateKind, window, cacheHitRate]`（缺省 `deviceScope=all`）。

## 6. 展示口径

- **官方额度条**：账号级 live 窗口%；额度页与首页「限制」不再按本机/WSL/合并分栏。
- 页面按工具分卡片（Kimi 额度 / Codex 额度），卡内按窗口（5 小时 / 每周）分列；
  详情卡可选用量范围：**设备**（全部已同步 / 本机 / 指定 peer）+ **工具**（全部客户端 / 仅本工具）。
- 首页按工具、窗口独立选择**创建时间最新**且 `fullWindowTokens` 有效的普通测算历史：Kimi 要求 `confidenceScore ≥95`，Codex 的 5h 与 7d 均要求 `confidenceScore ≥80`；当前重算低于对应阈值时不会覆盖或清空最近一次合格历史，低分结果不显示估值，详情页仍保留完整历史；
- 每行：`以X%缓存命中计算：估算Token总量 · 估算金额 · 置信度 · 估算模型`；
- 只展示普通测算，不展示长程交叉校验；
- 置信度文案：高/中/低/数据不足；`sessionDerived`（×5 回退）已删除；
- 算法版本升级只使缓存失效并影响后续测算，已写入的历史记录保持原值，不回填或改写。

## 7. 目前的不足

1. **跨设备覆盖率依赖 peer 版本与同步新鲜度**：旧版 peer 被跳过；水位线落后时区间为 pending。
2. **额度百分比粒度**：代码可保存小数百分比，但 Kimi 上游目前主要返回整数，短区间噪声较大。
3. **多账号估算边界**：Kimi 多账号的官方额度、采样和历史已按 `accountKey` 隔离；额外账号在用量归属能够可靠映射前，不提供等效额度估算。
4. **模型结构取自观测**：缓存写入占比与输出比来自实际用量，极端样本可能使单价失真。
5. **调度参数硬编码**：标准的 1 小时 / 4% / 10% 与最小 5 分钟间隔未暴露到设置。
6. **金额口径为 API 刊例价**，不是实际账单或厂商承诺的套餐 Token 上限。
7. **样本保留 90 天**：读取时过滤并每天原子压缩一次磁盘文件；更早的明细无法重建。
8. **跨客户端归属靠模型名识别**：新模型或改名模型在映射更新前可能被归为 unknown。
9. **本地原始记录有 30 天窗口和 20,000 条驻留上限**：极高用量下，较早区间可能只有部分
    原始记录；按日聚合桶不能还原分钟级区间，不能把这类结果当作完整覆盖。
