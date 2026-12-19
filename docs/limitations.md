# 已知限制与排查路径

排查顺序是：**确认服务和数据目录 → 核对实际请求条件 → 检查返回值及覆盖范围 → 再判断是否需要重新采集**。页面有数字不代表刚刚刷新成功，空集合也不一定表示从未发生过请求。指标公式见[术语表](./terminology.md)，页面分区见[功能说明](./features.md)。

## 1. 服务不可用、数据目录不符或无法写入

| 症状 | 检查点 | 处置 |
|---|---|---|
| 桌面端能打开，访问 `3847` 失败 | 桌面端调用 `LocalServer::start(0)`，由系统分配端口；`3847` 是 `tokenpulse web` 的默认端口。 | 用 `tokenpulse status` 核对 `running`、`url`、`pid`、`dataDir`。按实际 `url` 请求 `/api/health`；不要只凭旧 `server.json` 判定进程存活。 |
| 请求返回 `421` 或写入返回 `403 forbidden_origin` | [本机路由校验](../crates/dm-server/src/routes.rs)要求 `Host` 使用 `127.0.0.1` 与实际端口；写请求若带 `Origin`，其主机和端口也要匹配。 | 从服务提供的回环地址打开页面。`localhost`、代理域名和任意转发端口不能视为等价地址。主服务没有面向公网的多用户登录隔离，不要直接对外转发。 |
| 新实例未出现或账本被占用 | Windows 使用命名互斥量并尝试激活既有窗口，非 Windows 使用 `tokenpulse-desktop.lock`。账本写入另有 `usage.lock`。关闭桌面窗口通常只是隐藏到托盘。 | 先查托盘和服务状态。桌面启动时会尝试请求已有后台服务退出；需要手工切换时从托盘退出或用 `tokenpulse stop` 停止后台服务。不要删除占用中的锁或数据库文件。 |
| 页面突然没有历史 | 默认目录为 `~/.tokenpulse/`，环境变量 `TOKENPULSE_DATA_DIR`、配置 `dataDir` 和旧目录兼容逻辑都可能影响实际位置。 | 对照设置页、命令行与服务的 `dataDir`，核对其中的 `usage.sqlite3` 与 `quota.sqlite3`。先排除连接到另一安装或以不同系统用户启动。 |
| 能查询但修改返回 `403 read_only`，刷新响应 `queued=false` | `GET /api/usage/meta` 中 `readOnly=true`、工具状态 `read-only` 表示旧库只读模式；入口为 `DORAMONITOR_REWRITE_LEGACY_DB`。该模式没有本机采集工作线程，也不启动常规额度、同步、桥接及对端摘要后台任务。 | 若要恢复正常采集，在启动环境中移除该旧库选择，核对目标数据目录后重启。`POST /api/usage/refresh` 的 `ok=true` 仅表示接口已处理，`queued=true` 也只表示本机刷新已入队。 |

定位入口：[本机监听与后台任务](../crates/dm-server/src/lib.rs)、[运行状态与健康探测](../crates/dm-server/src/ops.rs)、[路径解析](../crates/dm-server/src/usage_paths.rs)、[桌面单实例](../src-tauri/src/single_instance.rs)、[桌面启动与托盘](../src-tauri/src/main.rs)。

## 2. 用量为空、数字不一致或显示旧数据

### 先排除请求失败和筛选差异

1. 在网络面板查看 `GET /api/usage/meta` 的 `scannedAt`、`revision`、`tools[].status`、`devices`、`hiddenTools`。确认扫描的是预期工具和设备。上游日志丢失、覆盖或只有累计值时，账本无法凭空还原原始请求或正文。
2. 以 `GET /api/usage/query?range=all&device=local` 为起点，再逐项添加时间、设备、工具、工作区、模型和会话。`hiddenTools` 是默认查询过滤，不会停采或停止同步；显式指定非空工具列表时，查询不会再自动追加该隐藏规则。它不是访问控制。用量页清除条件后仍应单独核对时间和设备。
3. 对比主汇总和 `GET /api/usage/records` 的实际参数。按日或时段下钻会替换明细时间边界，不会重算整个页面。跨端查询显式传 `device=all`；未传时只查询可见的本地 SQL 来源。`session` 查询的主汇总不合并对端摘要。
4. 检查响应是否成功。主查询或日志失败时，页面可能保留上次成功的结果；热力图、候选项、下钻和额度消耗也可独立失败。先处理对应区域的报错，再按相同条件复查，不能把旧值当成当前筛选的结果。

| 返回值或症状 | 原因与处理 |
|---|---|
| `400 invalid_range`、`invalid_bounds`、`invalid_date` | 用量接口不接受 `range=custom`。传 `from`、`to` 毫秒，或 `start`、`end` 日期；检查起点是否晚于终点、日期是否为有效的 `YYYY-MM-DD`。`from == to` 通过用量边界校验，但半开区间为空。 |
| `400 invalid_view` 或 `view=daily` 中 `models`、`tools` 为空 | 用量汇总只接受 `full`、`daily` 或省略。日投影只给热力图所需列，其他集合为空且不返回完整 `totals`；需要模型、工具、趋势或基期时改查完整视图。 |
| `400 invalid_session_scope` | `sessionScope` 不是有效十六进制。保留会话列表返回的原值，不用工作区名或路径替代。 |
| `400 conflicting_pagination`、`invalid_cursor` | 明细的 `after` 与 `offset` 互斥。原样使用上页 `nextCursor`；合并分页可能返回 `m:` 前缀。筛选条件或设备改变后从第一页重新开始。默认每页 50，服务端限制为 1 至 500。 |
| `500 usage_unavailable` | 这是查询执行失败，不是零条命中。先缩小为本机、固定日期的查询，核对账本打开权限和计价配置；定位 [usage.rs](../crates/dm-server/src/usage.rs) 的 `blocking` 与具体查询入口。 |

### 汇总、图表与 CSV 不是同一份明细

- **请求数大于日志行数**：用量汇总累加 `requests`，日志总数按可分页记录计，导出只取当前日志页。对端日桶还可能计入汇总却没有逐笔行。先比较同条件的 `totals.requests` 与 `records.total`，不要直接与 `rows.length` 比。
- **趋势之和比概况小**：按模型只保留 Token 排名前 8 的系列；日趋势最多展示最近 90 个日期；滚动 24 小时的图按整点排桶。先切到按工具，再对照主查询时间边界、`trend.bucketStarts` 和对端覆盖。热力图始终按最近 90 个本地日历日统计，不按会话筛选。
- **会话数量与会话页不符**：用量只统计命中记录中可识别的会话，列表来自会话索引。对端发布的请求明细当前不填会话 ID，不能从中恢复对端会话总数。`sessions.includesPeers` 不是完整性证明。会话计数或工具事件的本地辅助查询出错时，主汇总也可能成功而相应集合为空。
- **时间或工作区变了，工具调用次数不变**：`event_counts` 只按工具和日期边界过滤，不能把毫秒区间、模型、工作区或对端用量映射为逐笔工具事件。纯毫秒筛选没有日期上下界时，该统计不受所选毫秒范围约束。
- **平均 TTFT 或速度显示 `—`**：检查 `firstTokenMs`、`durationMs`、`latencyMs`、`output` 与 `ttftSampleCount`，按[计时口径](./terminology.md)排除缺样和异常值。单条日志能显示时间不代表该条符合均值样本条件。

实现入口：[页面请求与快照](../frontend/src/pages/UsagePage.tsx)、[汇总及明细分页](../crates/dm-server/src/usage_query.rs)、[SQL 聚合与会话计数](../crates/dm-store/src/lib.rs)。

## 3. 对端数据只有部分可用

[摘要发布器](../crates/dm-server/src/sync/summary.rs)最多为**含今天在内的近 7 个日历日**发布请求明细，单份发布摘要最多 25,000 条。遇到非单请求记录、估算请求、无效时间、记录校验失败或达到明细上限时，发布器放弃受影响日期的整日明细，不把不完整的一天标为已覆盖。共享策略也可使目录摘要只有日桶。`requestsDays` 比“是否在最近 7 天内”更能说明实际覆盖。

[对端合并](../crates/dm-server/src/sync/mod.rs)可以用日桶计算总量，但不会将其平均摊入小时或伪造请求日志。完整用量响应的 `coverage` 应这样读：

| 检查项 | 如何解释与处置 |
|---|---|
| `status=aggregate_only` | 分时查询发现只有聚合数据或存在未覆盖日期，且可用于分时的对端 Token 为零。改按日核对，或在来源设备查看账本。 |
| `status=partial_requests` | 部分对端 Token 可用于分时，仍有未覆盖数据。对照 `peerTimedTokens`、`peerTotalTokens` 和 `aggregateOnlyTokens`，不要按比例推算缺失时段。 |
| `status=complete` | 本次未触发分时覆盖警告。非分时查询也可返回此值，不能据此断言每个日期都有可下载的逐笔记录。 |
| `hasUnknownCost=true` | 对端存在不能可靠确定费用的记录。检查摘要是否含模型与金额，不把缺失费用解释为免费。 |

**目录同步与 RemoteNode 的共享边界不同**。目录摘要受 `shareUsage`、`shareRequestDetails`、`shareQuotas` 等设置控制，不包含会话正文。`build_remote_summary` 为直连摘要明确启用用量、请求明细和额度共享，并将空或 `none` 的工作区模式改为 `auto`。关闭目录明细开关不能限制已授权的直连读取。需要停用直连时应管理连接与授权，不能只隐藏设备。

| 症状 | 检查点与处置 |
|---|---|
| 隐藏后仍在同步，或断开后仍看得到数字 | [设备可见性](../crates/dm-server/src/device_visibility.rs)作用于读取视图，连接开关控制连接和轮询。对端缓存可保留历史。区分「在各页面显示」与「连接与同步」，检查 WSL 直采是否已由对端覆盖。 |
| 同步返回 `409 duplicate_device_name` | [同步传输层](../crates/dm-server/src/sync/transport.rs)无法证明同名目标属于本安装。除不同 ID 外，旧文件无 ID、文件不可读或损坏也可能触发。为独立安装设置不同名称，保留各自的 `device-id`；先备份并查清目标归属，不要复制其他设备的 ID 强行覆盖。 |
| 直连返回 `401 invalid_remote_token`、`503 remote_concurrency_limit` | 前者先检查配对令牌是否已轮换，必要时重新配对；后者表示并发已满，减少并发请求后再试，不应据此重置凭据。 |
| 对端能看不能改 | [RemoteNode](../crates/dm-server/src/remote_node.rs) 的远程接口只接受 GET，唯一写入例外为 `POST /api/remote/quota/config`；其他写方法可返回 `405 remote_read_only`。会话删除、MCP 和 Skills 修改须在来源设备执行。 |

`app-settings.json` 可包含 WebDAV 密码、工作区密钥和设备令牌。设置查询返回脱敏视图，不代表磁盘上的配置可公开。限制数据目录的读取权限，排查时只分享必要的非敏感字段。详见[同步](./sync.md)和[隐私与安全](./privacy.md)。

## 4. 费用和官方额度不是账单

### 费用偏高、为零或历史值改变

1. 在请求详情核对 `model`、`modelResolved`、`priceId`、`costEstimated`、`sourceCostEstimated` 和 `credits`。模型目录未命中时可使用回退价；正点数记录的估算费用和缓存节省均为零。显示别名无法修正错误的计价身份。
2. 检查[计价规则](../crates/dm-core/src/pricing.rs)和「设置 → 模型定价」。本地记录按查询时的价格与汇率计算，历史展示值可改变。未分类的双档缓存写入按两档均价估算；分时表只排除目录实际列出的节假日，未列日期不自动识别为假日。详情见[计价体系](./pricing.md)。
3. 对端可能只有汇总或缺失模型。先检查 `coverage.hasUnknownCost` 和来源数据，再判断是否应调整价格。不要用订阅费、官方额度百分比或当前套餐余量反推每百万 Token 单价。

### 额度卡、趋势和区间消耗不一致

| 症状 | 检查点 | 处置 |
|---|---|---|
| 卡片有值但长时间不变 | `GET /api/quota` 读缓存；检查每张卡的 `available`、`reason`、`fetchedAt`、`accountState` 与各窗口 `resetsAt`。 | 区分历史账号、过期快照和当前登录态。核对配置目标后重试采集；过期快照不能代表重置后的剩余额度。 |
| 账号未就绪或缺窗口 | 额度依赖对应登录态、密钥或可用的采集通道；`available=false` 或 `windows=[]` 不是已用 0%。 | 按「未就绪的额度来源」提示修复登录或配置。更改对端配置使用本机代理 `/api/remote-node/peer/{device}/quota/config`，旧对端不支持时先更新该服务。 |
| 有快照但趋势空白 | 只读模式不启动自动采样。常规采样周期为 60 秒，不保证每分钟都有新观测；自动采样跳过不可用或带 `reason` 的来源。[样本读取](../crates/dm-server/src/quota/samples.rs)失败也可能得到空列表。 | 用 `GET /api/quota/samples` 对照代表设备、`provider`、`accountKey`、`window` 和 `hours`。核对采集时间和数据目录中 `quota.sqlite3` 的访问权限，不用重复刷新补造旧样本。 |
| 消耗为「无采样」「采样不足」或超过 100% | `no_samples`、`insufficient` 的 `deltaPercent` 为 `null`，不同于有效零值；跨重置可累计超过 100 个百分点。 | 查看 `sampleCount`、`inRangeSampleCount`、`observedStart`、`observedEnd`、`resetCount`、`hasOfflineGap`。额度页曲线按代表设备读取，用量页消耗可合并样本并延伸到边界附近。不要把前端「无消耗」分组当作零值证明。 |
| 用量选「全部」但额度历史较短 | 额度样本读取窗口为最近 90 天；消耗 `all` 也只回看 90 天。自定义消耗包含结束毫秒，用量则不包含。 | 用一致的设备与有效时间范围比较，留意边界点。消耗接口只有 `to` 而无 `from` 会返回 `400 invalid_range`；`500 consumption_unavailable`、`500 samples_unavailable` 分别定位消耗计算和样本查询。 |
| omp 的额度读数不更新、不显示，或与官方读数并存 | omp 只在使用时记录额度，TokenPulse 只读取最近 24 小时的记录，已过重置时间的窗口不显示。只有 `kimi-code`、`openai-codex` 和 `google-ai-` 开头的记录会对应到账号，其他名称不读取。 | 查看 `GET /api/quota` 的 `ompAccounts`：`merged` 或 `stored_newer` 表示已有更新的读数，`expired` 表示窗口都已重置。一个账号在本机只有一张卡片，不会出现官方与 omp 两张；经 omp 产生的用量目前不计入该账号的区间消耗归因。 |
| ZCode 卡片显示「无近期记录」「无生效套餐」或数值长时间不变 | ZCode 只在运行时写套餐余额，TokenPulse 只读取最近一天的日志。一次性套餐到期后，若 ZCode 尚未再次请求余额，卡片会保留最后一次读数并标为「已到期」。 | 打开 ZCode 后等待它请求一次余额，再点「刷新额度」。`reason` 为 `no_recent_record`、`no_active_plan` 或 `plan_unrecognised` 时分别对应没有近期记录、没有生效中的套餐、额度周期无法识别；最后一种说明 ZCode 的返回格式有变化。卡片按设备区分，不同设备上的 ZCode 账号不会合并。 |
| DeepSeek 卡片显示「未配置」「余额不可用」或余额长时间不变 | 卡片只对应 dsh 保存的 DeepSeek 密钥所属的账号。本机没有密钥时 `reason` 为 `no_credentials`，DeepSeek 没有返回余额时为 `balance_unavailable`（例如账号已停用），其余为请求失败的代码。同一密钥的回答在 10 分钟内复用，余额只在有请求或充值后变化。 | 在 dsh 中配置 DeepSeek 密钥后点「刷新额度」。`http_401` 表示密钥已失效，需在 dsh 中更新。dsh 经其他渠道发起的请求不消耗这个余额，也不在这张卡片里。余额没有采样和趋势，也不进入区间消耗。 |

定位入口：[后台采样](../crates/dm-server/src/quota/service.rs)、[消耗与采样接口](../crates/dm-server/src/quota/consumption.rs)、[重置与缺口判定](../crates/dm-server/src/quota/estimator.rs)。

## 5. 会话、扩展与桥接

- **有会话但正文不可用**：预览可成功返回 `available=false`。`source_file_not_found` 表示未得到来源路径，先检查设备可见性、会话 ID 和来源作用域；`summary_only_no_transcript` 表示只有摘要；`binary_or_unsupported_format` 表示没有可用的受支持正文来源。`available=true` 也可能没有当前页消息。检查 `hasMoreBefore` 和 `startIndex`，加载更早消息再搜索。使用目录摘要不能替代实时会话接口。
- **正文不完整**：[原生预览](../crates/dm-server/src/session_preview.rs)的 JSONL 读取上限为 8 MiB，压缩流按解压后读取量限制，最多处理 4,000 条消息，单条文本按 6,000 字符截断。单页 `limit` 限制在 1 至 300。`truncated` 可能表示存在前页或触及读取上限，分页不能突破源读取上限。脱敏预览不是原始会话备份。
- **无法清理 Kimi 工作区**：检查是否为可写的本机条目、确认参数和目录内容。`not_empty` 时先核对仍在使用或已归档的会话；`path_escape`、`symlink_rejected` 时检查真实目录，不要绕过[路径保护](../crates/dm-server/src/kimi_sessions.rs)。
- **项目 MCP 不能写**：[项目授权](../crates/dm-server/src/extensions/mod.rs)从用量汇总的工作区键提取本机现存目录，排除文件系统根和用户主目录。`403 unauthorized_project` 时核对 `authorizedProjects`、规范路径和 `projectPath`；`unsupported_tool` 时检查该工具是否支持项目配置。项目级 Skill 只读，不能由此推断项目 MCP 也只读。
- **Skill 导入或分发中止**：[安全复制](../crates/dm-server/src/extensions/skills.rs)限制为 256 个文件、总计 16 MiB、目录深度 8（源根为 0）。导入要求绝对目录及根部 `SKILL.md`，拒绝符号链接和目标嵌套在源目录内的自复制。`conflict` 时先对照已有目录；复制逐文件进行，失败后检查目标是否已部分写入。覆盖前备份的 `SKILL.md` 不是整个目录的副本。
- **CC Switch 未新增行**：检查[桥接报告](../crates/dm-server/src/ccswitch.rs)的暂停状态和水位线跳过数。近期存在活跃的 `remote_sync` 写入且未允许共存时会暂停；允许共存也会跳过不晚于对应工具水位线的记录。先查来源和时间，不要把重置桥接当成普通刷新。

## 6. 升级边界

[更新策略](../crates/dm-server/src/updater.rs)按平台及可执行文件位置选择。Windows 使用 NSIS 安装路径，静默安装日志可查数据目录的 `updates/last-update.log`。Linux 在 `/usr/`、`/opt/`、`/bin/` 下或可执行文件名为 `TokenPulse` 时采用手动安装策略，下载完成不等于安装完成；其他 Linux 路径使用自替换策略。macOS 等其他平台使用手动策略。安装与启动步骤见[部署与运行](./deployment.md)，接口错误约定见 [HTTP API](./api.md)。
