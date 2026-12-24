# 页面功能与指标计算

核对一个数字时，先确认页面请求的**时间、设备、筛选条件和数据粒度**，再核对公式。同一张用量页会并行读取区间汇总、90 天日数据、请求明细和官方额度样本，不能默认每个区域共用一份结果。字段定义见[术语表](./terminology.md)，缺数、过期和失败的处理见[已知限制](./limitations.md)。

## 1. 页面入口和可分享状态

| 页面 | 规范地址 | 可选参数与兼容入口 |
|---|---|---|
| 用量 | `/usage` | `/` 打开用量页；时间和筛选参数见下文 |
| 额度 | `/quota` | 查看可见设备的官方额度；「配置设备」选择的是配置目标 |
| 会话 | `/sessions`、`/sessions/{tool}/{id}` | 详情的两个路径段分别编码；`scope` 区分会话来源，`peerDevice` 指定对端 |
| 拓展 | `/extensions`、`/extensions?section=skills` | 默认 MCP 服务器；`/mcp`、`/tools` 对应 MCP，`/skills` 对应 Skills |
| 设置 | `/settings`、`/settings?section=…` | 默认 `general`；`/sync` 对应 `section=sync`；未知分区回到通用设置 |

[服务端路由](../crates/dm-server/src/routes.rs)为这些入口返回 `index.html`，不是 HTTP 重定向。[路由解析与序列化](../frontend/src/lib/routing.ts)和 [App.tsx](../frontend/src/App.tsx) 决定选中的页面，并用 `history.replaceState` 规范化地址。增加入口时，还要覆盖直接访问、刷新、从兼容地址进入和复制链接后重新打开四条路径。

例如 `/usage?range=7d&device=local&tool=codex` 表示本机 Codex 最近 7 个日历日。`tool`、`device` 可传逗号分隔的列表，`all` 表示清除该维度限制。未指定的范围、工具和设备可继承浏览器保存的 `dm_query_scope`，因此裸 `/usage` 不一定显示今天。复制链接会显式写入这些条件。

- 自定义范围使用 Unix 毫秒 `from`、`to`；有效 `from` 优先于预设，省略 `to` 表示结束时间随当前时间推进。页面内部的 `custom` 不作为 `range=custom` 发送到用量接口。
- 用量地址还可携带 `day`、`ws`、`model`、`session`；[请求参数构造](../frontend/src/lib/api.ts)把 `ws` 对应的选择传为 `workspace`。用量页的时段下钻和精确会话的 `sessionScope` 不在这组链接参数中，不能靠复制链接完整还原。链接也不是数据快照，分享前检查其中的路径、设备和会话标识。

## 2. 用量页：从筛选条件追到记录

### 2.1 先区分主查询与下钻

[UsagePage.tsx](../frontend/src/pages/UsagePage.tsx) 分别构造 `mainFilter` 与 `tableFilter`。例如，先选近 7 天，再点热力图中更早的一天，明细会改查那一天，而不是与 7 天取交集。

| 区域 | 请求与实际作用域 |
|---|---|
| 用量概况、各工具贡献、用量趋势、按天表 | `GET /api/usage/query`。主范围加工具、设备、工作区、模型、会话及可用的会话作用域；点击单日或时段不改写这份主结果。 |
| 请求日志、模型表、工具表 | 日志从 `GET /api/usage/records` 分页读取；另两表使用汇总。选中单日时以 `day` 替代原时间范围；选中时段时使用该桶的起止毫秒。清除下钻标签恢复主范围。 |
| 工作区和模型候选项 | 按时间及设备查询，不叠加已选工具、工作区、模型或会话。仅筛选工作区时，底部工作区列表可继续使用候选集，便于追加选择。 |
| 90 天活动热力图 | `GET /api/usage/query?range=90d&view=daily`，附工具、设备、工作区、模型，不附会话。切换主时间范围改变突出显示的日期，不改变 90 天统计窗口。 |
| 本区间官方额度消耗 | `GET /api/quota/consumption`，使用设备、下钻后的时间条件与当前已选工具 `tools`。支持跨工具通用关联（如 `omp`、`kimi-code` 等调用多家上游供应方额度，以及 Kettu 沙盒账号隔离）：卡片主进度条始终展示账号官方总消耗，筛选工具时附加「所选工具用量占比」并在悬停详情中展示各来源工具拆解。页面不把工作区、模型或会话传给此查询。 |

**复核示例**：在浏览器网络面板分别查看 `query?range=7d&device=local&tool=codex` 与同条件的 `records`。点选某天后检查明细请求是否改为 `day=YYYY-MM-DD`、主汇总是否仍为 `7d`，再清除单日标签。比较时使用相同筛选下的 `totals`，不要把当前页行数当作请求总数。手工调用用量接口时，省略 `device` 查询可见的本地 SQL 数据（含可见的 WSL 直采数据）；`device=local` 只选本机，`device=all` 还纳入可见对端。

### 2.2 时间范围、环比和基准线

[usage_query.rs](../crates/dm-server/src/usage_query.rs) 中的 `filter_at` 按服务所在时区解析日期。`today` 是本地今天；`7d`、`14d`、`30d`、`90d` 均含今天，起点分别向前推 6、13、29、89 天。`24h` 是截至此刻的滚动 86,400,000 毫秒。`all` 不加时间限制。日期 `start`、`end` 两端均包含；用量时间戳为 `[from, to)`。显式边界存在时不再用预设补齐另一端。

完整汇总带 `prev=1` 时，`previous_period_query` 尝试返回 `previousTotals`：

- 今天对比昨天零时到昨天同一当地时刻（`compareMode=sameTime`）；滚动 24 小时对比紧邻的前 24 小时。
- 多日预设对比前一个等长日历区间；同时给出起止毫秒且跨度为正时，对比紧邻的前一个等长毫秒区间。
- 按单日、按会话、全部历史或仅指定 `from` 的页面查询没有相应基期。基期计算失败也可只返回本期。环比为 `(本期总 Token − 上期总 Token) / 上期总 Token`，上期缺失或不大于零时不显示百分比。

**今天的小时基准不是昨天同期**。`attach_today_hourly_baseline` 查看昨天及之前最多 30 天的带时间记录，按本地小时累加 Token 与费用。分母是窗口内最早命中日期到昨天的日历天数，含期间无记录的日期。它与概况中的活跃小时均值、环比是三个不同指标。

### 2.3 概况与明细的分母

| 指标 | 计算与缺值处理 |
|---|---|
| 总 Token | 新增输入、缓存读取、缓存写入、模型输出四个互斥分项之和。日志的输入合计含前面三项；按天表的「新增输入」只含 `inputOther`。 |
| 请求与会话 | 请求数累加 `requests`。本地用量会话按工具分别去重非空 `session_id`，缺失时用 `session`；再加可识别的对端会话。不是会话页索引总数。 |
| 单次均值 | `totalTokens / requests`；请求数不大于零时显示 `—`。模型、工具行占比以当前明细汇总的总 Token 为分母，切换趋势为费用不会改变该占比。 |
| 每小时或每天均值 | 今天且趋势为 `1h` 时，仅计已开始且各工具 Token 合计大于零的小时；其他情况按 `totalTokens > 0` 或 `requests > 0` 的日期计数。总量除以活跃单位数；无活跃单位时不显示均值。滚动 24 小时可能跨两个活跃日。 |
| 缓存命中率 | `inputCacheRead / (inputOther + inputCacheRead + inputCacheCreation)`。先累加再相除，不平均行百分比。无输入时返回 `0`。 |
| 估算费用、缓存节省 | 用当前价格规则计算，内部以 CNY 表示；节省只计缓存读取相对普通输入的正价差。`credits > 0` 的记录不计入这两项金额。不是套餐扣费或官方额度。 |
| 平均 TTFT、生成速度 | TTFT 按合格样本数取均值，速度按合格输出总量除以生成总秒数。两者独立选样，无有效值显示 `—`。[术语表](./terminology.md)列出阈值、时长回退和近似标记。 |

概况的各工具贡献按总 Token 降序排列，默认显示前 5 项；点击工具行可单选或取消该工具。模型表可打开模型详情并转查请求。日志支持查看请求详情、定位新增请求和调整行密度。**日志 CSV 只含当前页**，其他三个标签导出各自的排序结果；CSV 费用列为 CNY，不随显示币种切换。按天 CSV 不单列缓存写入，因此不能用其余三项重算总 Token。

实现入口：[汇总与计时聚合](../crates/dm-store/src/lib.rs) → [概况计算](../frontend/src/lib/visualStats.ts) → [概况组件](../frontend/src/components/usage/UsageSummarySection.tsx)、[明细与导出](../frontend/src/components/InsightTables.tsx)。

### 2.4 趋势、热力图与工具调用

- **趋势**：切换 Token／费用、工具／模型、柱状／曲线。单日及滚动 24 小时用 `1h` 桶；滚动图以当前整点为最后一个桶的起点，和精确滚动区间的左边界不一定重合。常规自定义范围依次按不超过 36、72、120 小时选 `1h`、`2h`、`3h`，起点向下对齐；更长范围按日展示最近至多 90 个日期。模型系列按 Token 选前 8 项，即使切到费用也不改选。图上系列之和不保证等于完整汇总。见 [UsageTrendAndRanking.tsx](../frontend/src/components/usage/UsageTrendAndRanking.tsx) 与服务端 `resolve_subday_window`、`build_subday_trend`。
- **热力图**：周一为每周第一天。只用正 Token 日期划分四档；所有正值相同时取第 2 档，分位点重合时按并列值的中间排名分档。活跃天数只计正 Token 日，当前连续天数从今天倒数到首个非活跃日，今天空闲即为零。日均为活跃日总 Token 除以活跃天数，无活跃日为零。见 [heatmapStats.ts](../frontend/src/lib/heatmapStats.ts)。
- **高频工具调用**：统计日志里的函数或工具事件，不是模型请求。仅在查询包含本机 SQL 来源时读取 `event_counts`，按工具和日期上下界过滤，不按工作区、模型、会话或毫秒边界细分。服务端取次数最多的 30 个名称，`toolEvents.total` 为这些名称的次数之和；[页面](../frontend/src/components/usage/UsageSecondaryPanels.tsx)展示前 12 个。只有毫秒边界时，不能将该数解释为选定时段内的事件数。

## 3. 额度页：快照、变化记录与区间消耗

[QuotaPage.tsx](../frontend/src/pages/QuotaPage.tsx) 读取 `GET /api/quota`。本机使用缓存；对端缓存需要更新时，服务端可在后台拉取。显式刷新调用 `POST /api/quota/refresh`，触发采集与采样。普通读取成功不等于刚向上游验证过凭据。

1. **读卡片**：`available` 为真且 `windows` 非空才进入可用卡分组。卡片显示剩余百分比，已用比例见详情。可识别的同一 `provider + accountKey` 跨设备合并，优先选择状态较新、采集时间较晚的快照，同等条件优先本机，不相加。未就绪来源查看 `reason`，按提示重试或配置。历史账号可隐藏或移除快照，移除不删除历史采样和会话。
2. **看重置**：「即将重置」只列可用的非历史账号中，重置时间可解析、晚于当前时刻且在未来 7 天内的窗口。没有倒计时不代表额度永久有效。Codex 重置卡数量和到期明细属于独立信息，不是额度窗口。
3. **查曲线**：展开卡片后，[QuotaDetails.tsx](../frontend/src/components/quota/QuotaDetails.tsx) 按代表设备、账号、窗口和 6 小时／24 小时／7 天／30 天调用 `GET /api/quota/samples`。支持剩余／已用、变化点／全部采样，记录每页 20 条。[quotaTrend.ts](../frontend/src/lib/quotaTrend.ts) 保留首点、重置点和相邻差值绝对值至少 0.05 个百分点的变化点；跨重置或采样间隔大于 `max(15 分钟, 所选时长 / 24)` 时断线。
4. **对照用量页**：区间消耗来自服务端的样本分段计算，不是曲线终点减起点。它可合并多设备样本并借用区间边界附近的样本。任一窗口 `deltaPercent > 0.05` 的账号归入活跃组；其余可展开查看，包括无采样的窗口。同类窗口共用至少 100% 的量程，超出后按 50 个百分点向上取整。计算及缺样规则见[术语表](./terminology.md)。
5. **控制显示**：额度配置面板的「额度显示」按提供方开关显示，列出全部已注册的提供方并标明是否有可用卡片。关闭后额度页和用量页的消耗区块都不再显示该提供方。这个开关只作用于所选目标设备自己的显示：采样、额度库和跨设备共享不受影响，它与同一面板中控制是否采集的开关相互独立。选中通过 RemoteNode 直连的远端设备时，也可修改该设备自己的「额度显示」与「omp 额度」（旧版本远端会自动提示更新）。
6. **omp 记录的额度**：omp 没有自己的套餐，TokenPulse 读取它最近 24 小时记录的账号额度。Kimi Code、Codex 和 Google AI 账号的记录能对应到已知账号，按「同一账号只保留一张卡片、采用较新的可用读数」处理：本机官方额度可用时显示官方读数；官方额度不可用时改用 omp 的记录；只有 omp 记录到的账号（例如 Google AI）直接显示 omp 的记录。已过重置时间的窗口不显示。来源写作「omp 额度记录」，读数超过 2 小时标为缓存。配置面板的「omp 额度」列出每个账号用了哪份读数，并可按账号隐藏卡片。
7. **ZCode 的套餐余额**：TokenPulse 读取 ZCode 桌面端最近一天记录的套餐余额，不查询需要登录令牌的接口。卡片以本机的 ZCode 账号为单位，套餐名称显示为徽标；每个额度桶是一个窗口，标题是它的名称（例如模型名），悬浮详情列出已用／总量与单位。一次性额度（`one_time`）不会重置，而是到期：卡片显示「到期」倒计时，到期后标为「已到期」，也不进入「即将重置」。同一时间有多个同类额度桶时，窗口类型带上名称后缀加以区分。最近一天没有记录、没有生效中的套餐，或套餐的额度周期无法识别时，卡片分别说明原因。来源写作「ZCode 额度记录」，读数超过 2 小时标为缓存。
8. **dsh 的 DeepSeek 余额**：DeepSeek 账号的额度是余额而不是时间窗口。TokenPulse 读取 dsh 保存的 DeepSeek 密钥，用它查询该账号的余额。卡片按币种各显示一格：数值是可用余额，下方是充值与赠送的构成，悬浮详情列出币种与各项金额。余额没有总量可以对照，因此不画进度条，也没有采样和趋势。同一密钥的回答在 10 分钟内复用，点「刷新额度」会立即重新查询。来源写作「API 密钥」。本机没有保存密钥时卡片标为「未配置」，DeepSeek 没有返回余额时标为「余额不可用」。dsh 经其他渠道发起的请求不在这张卡片里。

若要修改额度逻辑，先区分[快照投影](../crates/dm-server/src/quota/project.rs)、[样本查询与归因](../crates/dm-server/src/quota/consumption.rs)、[区间计算](../crates/dm-server/src/quota/estimator.rs)和[前端分组](../frontend/src/lib/quotaPresentation.ts)。仅修改曲线不会改变用量页消耗。

## 4. 会话与扩展中心

### 会话

[会话列表](../frontend/src/pages/SessionsPage.tsx)可按时间或项目分组，按工具、归档状态和关键词筛选，并切换到已启用、可见的对端。父会话在当前集合中时，按设备和父会话 ID 归入对应会话；筛选掉父项后子项可以独立出现。

[会话详情](../frontend/src/components/SessionDetailView.tsx)按需加载正文，支持加载更早消息、按用户提问跳转和对当前可见消息搜索。`GET /api/sessions` 有索引项，不保证 `GET /api/sessions/preview` 有可读正文。原生预览不可用且来源为本机时，服务端可尝试关联桌面宿主的只读预览。归档、恢复、永久删除和空工作区清理限可写的本机 Kimi Code 会话；清理操作提交 `force=false`。具体流程见[会话管理](./sessions.md)。

### 拓展（只读）

[ExtensionsPage.tsx](../frontend/src/pages/ExtensionsPage.tsx) 按设备、工具和作用域**只读展示** MCP 与 Skills，界面不提供启停开关、新增、编辑、导入、同步分发、删除或连通性探测操作，也不会修改本地工具配置或技能目录。`GET /api/extensions` 返回本机清单及 `authorizedProjects`。

| 视图 | 说明与边界 |
|---|---|
| MCP 清单 | 按设备与名称紧凑只读展示全局与项目级 MCP 服务器、传输协议、命令/端点及已配置工具标签（停用态弱化、超出折叠并可悬停查看完整列表）；点击条目可打开按工具逐项展示配置的只读详情面板。 |
| Skills 清单与预览 | 跨 `.agents` 共享库、各工具目录、项目级目录以及插件/技能包/斜杠命令以紧凑列表只读展示已发现技能与已安装工具标签；点击条目可在只读弹窗中按来源工具切换查看或复制 `SKILL.md` 内容。 |
| 同步清单 | 只读展示对端同步的 `.mcp-skills.json` 脱敏元数据，不提供写入或导入本机的按钮。 |

（后端扩展管理接口仍保留于 [mcp.rs](../crates/dm-server/src/extensions/mcp.rs)、[skills.rs](../crates/dm-server/src/extensions/skills.rs) 与 [health.rs](../crates/dm-server/src/extensions/health.rs)，仅供兼容接口与既有服务端测试使用。）

## 5. 设置、桌面与 CLI

[SettingsPage.tsx](../frontend/src/pages/SettingsPage.tsx) 的五个分区可由 `section` 直达（旧链接 `section=about` 自动落到 `general`）。定位保存失败时，先核对目标设备和 `GET /api/settings` 的 `readOnly`，再检查对应写请求。

| `section` | 页面操作与边界 |
|---|---|
| `general` 通用与外观 | 调整布局、全量巡检间隔，核对实际数据目录，并在页面下方查看和复制版本诊断信息、检查更新及访问文档与反馈入口。巡检周期不是官方额度采样周期。 |
| `prices` 模型定价 | 配置汇率、自定义单价及模型显示别名；可从本地缓存的 `models.dev` 目录导入参考价。修改显示名不改变计价身份。见[计价体系](./pricing.md)。 |
| `tools` 工具与数据源 | 按设备检查来源与显示状态、管理工作区别名；Windows 可检查 WSL 发行版与直采设置。隐藏工具与停用采集不同。 |
| `sync` 多设备与远程 | 管理 RemoteNode 配对、SSH 部署与更新、连接与显示开关；另可配置本地共享目录、SSH 或 WebDAV 摘要同步。两条通道的共享规则不同，见[多设备同步](./sync.md)。 |
| `integrations` CC Switch 桥接 | 查看数据库状态、同步间隔与共存策略；桥接可使用对端明细或按日汇总，不保证全部为原始请求。 |

[应用内快捷键](../frontend/src/App.tsx)以 `Ctrl` 或 `Meta` 为修饰键：`1` 至 `5` 依次打开用量、额度、会话、MCP、Skills；`,` 打开设置，`K` 打开命令面板，`B` 切换侧栏。`Alt+←/→` 前后导航。桌面端另处理 `Ctrl/Meta+R` 和 `F5` 刷新。这些是页面键盘事件，不是操作系统全局热键。

[桌面入口](../src-tauri/src/main.rs)管理托盘、窗口状态和本机服务，关闭窗口通常隐藏到托盘。无界面运行使用 `tokenpulse web`；`tokenpulse status` 检查服务，`tokenpulse usage` 离线查询账本。更多命令见 [CLI 与后台运行](./cli.md)，接口参数与响应见 [HTTP API](./api.md)。
