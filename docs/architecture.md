# 架构总览与数据流

TokenPulse 有两个运行入口和一套本地服务。桌面窗口和浏览器都向 `dm-server` 请求页面和数据；`tokenpulse-cli usage` 则直接查询已有账本。**本机用量写入 SQLite，对端用量保存在摘要缓存中，二者在查询时合并。** 因此，汇总中能看到某台设备，不代表本机保存了它的日志、会话正文或全部逐笔记录。

本文描述当前实现。搭建环境和定位问题见[开发指南](./development.md)，变更约束见[工程规范](./engineering-spec.md)，字段含义见[统一术语表](./terminology.md)。

## 1. 从入口到数据源

```text
浏览器 ─────────┐
Tauri WebView ──┴─ HTTP / SSE ─→ LocalServer（127.0.0.1）
                                   ├─ 页面、静态资源 ← frontend/dist
                                   ├─ 用量、会话查询 → LocalUsage ← CLI usage
                                   │                    ├─ Reader → usage.sqlite3
                                   │                    └─ PeerView → 对端摘要缓存
                                   ├─ Worker → Collector → SourceDelta → Writer
                                   ├─ QuotaService → 官方额度探测、缓存与样本
                                   ├─ SyncService → 目录摘要、扩展清单
                                   └─ RemoteNodeService → 对端拉取、代理、独立监听器
```

### 1.1 启动、接管与退出

- **Web 服务**：[CLI 入口](../crates/dm-cli/src/main.rs)不带子命令时运行 `web`，默认端口 `3847`；`--no-open` 只抑制浏览器自动打开。前台运行时，Ctrl+C 请求服务停止。
- **桌面应用**：[桌面入口](../src-tauri/src/main.rs)先做单实例检查。如果同一数据目录中已有运行状态，先尝试通过 `ops::stop_running` 停止原服务，再调用 `LocalServer::start(0)` 申请可用端口。WebView 加载实际回环 URL，不是另起一个前端开发服务器。窗口内导航限制为同源，外部 HTTP(S) 链接交给系统浏览器。
- **离线查询**：`usage summary`、`usage records` 通过 `LocalUsage::open` 打开数据目录中的现有账本及对端缓存，不启动监听器、采集或同步。首次运行前没有可读账本时，先启动正常模式的 Web 或桌面服务。`status` 的 JSON 输出则会探测正在运行的服务，二者用途不同。

[LocalServer](../crates/dm-server/src/lib.rs) 绑定回环端口，在阻塞线程初始化 `UsageState`，装配后台任务和 [Axum 路由](../crates/dm-server/src/routes.rs)。[ops.rs](../crates/dm-server/src/ops.rs) 将 PID、端口、URL 和启动时间写入 `<数据目录>/server.json`。`stop` 先核对 `/api/health` 返回的 PID，再请求 `POST /api/admin/shutdown`；健康检查失败或 PID 不匹配时仅清理过期状态。服务退出时取消后台任务、停止远程监听并清理运行状态。`server.json` 是发现服务的线索，不是账本写锁。

### 1.2 数据目录和只读边界

[usage_paths.rs](../crates/dm-server/src/usage_paths.rs) 解析启动配置。默认目录为 `~/.tokenpulse`。未显式指定数据目录或配置文件、且新目录不存在时，服务尝试把旧目录 `~/.doramonitor-rewrite` 改名；未能迁移时仍可选用旧目录。启动配置 `config.json`、应用设置 `app-settings.json` 和计价设置 `pricing.json` 各有职责，覆盖顺序见[配置与设置](./configuration.md)。

`DORAMONITOR_REWRITE_LEGACY_DB` 是另一项独立选择：服务用 `Reader::legacy` 只读打开指定旧库，不创建用量写入器或采集命令通道，也不启动额度采样、目录同步、CC Switch 调度、远程摘要轮询和远程节点监听。此时 `/api/usage/meta` 的 `readOnly` 为 `true`。这不是操作系统层面的只读沙箱，也不是离线 CLI `usage` 的数据库路径参数。

**采集只读不等于应用只读。** 用量采集器不改写工具源文件。会话管理、扩展编辑、配置代管、CC Switch 桥接和更新安装有独立的写入路径，不能从采集器权限推断它们的权限。参见[隐私边界](./privacy.md)和[会话管理](./sessions.md)。

## 2. 工作空间与模块职责

以下箭头表示 Cargo 包的**直接依赖**，不表示调用时序。`dm-collect` 和 `dm-store` 是并列层，通过 `dm-core` 的数据结构协作。

```text
dm-cli     ─┐
            ├─→ dm-server ─┬─→ dm-collect ─→ dm-core
dm-desktop ─┘              ├─→ dm-store   ─→ dm-core
                           └─→ dm-core
```

- [dm-core](../crates/dm-core/src/lib.rs)：`Tool`、`Record`、`Tokens`、会话标识、检查点和 `SourceDelta`；[pricing.rs](../crates/dm-core/src/pricing.rs) 负责模型匹配和计价。
- [dm-collect](../crates/dm-collect/src/lib.rs)：发现本机数据源，读取快照或续读日志，产生增量及待提交的检查点。它不持有账本连接。
- [dm-store](../crates/dm-store/src/lib.rs)：账本迁移、增量写入、会话索引、聚合和分页；[quota_db](../crates/dm-store/src/quota_db/mod.rs) 管理独立的 `quota.sqlite3`。
- [dm-server](../crates/dm-server/src/lib.rs)：组织配置、采集、查询、额度、同步、扩展、远程部署和更新。`routes.rs` 的 `AppState` 持有服务对象与关闭信号。现有 [ccswitch.rs](../crates/dm-server/src/ccswitch.rs) 直接操作桥接状态库 `cc-switch-bridge-state.db` 和目标数据库，并非普通采集器。
- [dm-cli](../crates/dm-cli/Cargo.toml) 的二进制名为 `tokenpulse-cli`；[src-tauri](../src-tauri/Cargo.toml) 的包名为 `dm-desktop`，二进制名为 `TokenPulse`。托盘、单实例、窗口状态和 WebView 生命周期属于桌面层。
- [frontend](../frontend/package.json) 由 React 和 TypeScript 实现，Vite 构建到 `frontend/dist`。`dm-server` 用启用了 `debug-embed` 的 `rust-embed` 嵌入产物，调试构建也不依赖单独的静态文件服务。

## 3. 核心数据流

### 3.1 从源文件到用量账本

**发现。** [source.rs](../crates/dm-collect/src/source.rs) 的 `SOURCES` 把工具、目录规则、监听根和解析器关联起来。`Tool::id()` 是存储和接口标识，`label()` 是显示名称。例如 Grok Build 使用 `Tool::Cursor` 和 `cursor`；不应按界面名称推导目录或 API 参数。`modelProvider` 表示请求的上游模型厂商，不代替 `tool`。各工具的路径、格式与限制见[采集工具](./tools.md)。

**调度。** [usage.rs](../crates/dm-server/src/usage.rs) 的 `Worker` 启动时遍历全部工具，之后合并以下工作：

- Windows 本地目录由 [watcher.rs](../crates/dm-server/src/watcher.rs) 使用 `ReadDirectoryChangesW` 监听。事件静默 300 毫秒后成批交付，最长等待 1 秒；每 5 秒检查监听根状态。批次中同一工具的完整扫描优先于变更路径扫描。
- 非 Windows 平台和 Windows 上的 WSL UNC 根走轮询；只要有此类根，该工具就进入 10 秒轮询集合。全部工具另有定期巡检，`scanIntervalSec` 默认 300 秒，限制在 15 至 3600 秒。调整巡检间隔不会改变前述轮询周期。
- 手动刷新请求完整扫描；重载数据源时先停止旧监听器，再重新组装采集器和监听器。**完整扫描指重新发现文件，不是强制重新解析所有历史记录。**

**提交。** 启动时按工具加载 `ToolCheckpoint`；检查点读取或恢复失败时记录原因，重新扫描。`scan_delta` 走完整发现，`scan_paths_delta` 仅处理已分类的变更路径；无配置哈希或路径要求重新发现时退回前者。采集器用文件戳、依赖哈希和解析状态判断是否续读，输出 `Append`、`Replace`、`TouchStamp` 或 `Remove`。

`Worker::execute_plan` 可并行扫描不同工具，但通过同一 `Writer` 依次应用增量。[Writer::apply_delta](../crates/dm-store/src/delta.rs) 在一次立即事务中更新来源状态、记录、事件、受影响的会话和日期汇总。**先提交数据库事务，再调用 `Collector::commit` 推进内存检查点。** 若写入结果返回 `rescan_paths`，还会对指定路径追加一次强制重扫。事务边界是一次增量，不是所有工具的一轮扫描。

**观测。** `/api/usage/meta` 中 `tools[].status` 可区分 `pending`、`ready`、`unavailable`、`error` 和旧库的 `read-only`。未发现可用根时返回 `SourceUnavailable`，不同于扫描出错。完成扫描会更新 `scannedAt`；只有检测到数据变化时，工作线程才使查询缓存失效并推进 `revision`。同步也能改变 `revision`，它不是累计扫描次数。

### 3.2 账本、计价与指标

`Writer::open` 对 `usage.lock` 取独占锁，检查 `usage.sqlite3` 的 `application_id` 和 `user_version`，拒绝其他应用的非空库和超出支持范围的版本。写连接启用 WAL、外键和 `synchronous=NORMAL`；读连接只读打开并设置 `query_only`，两者均设 5 秒忙等待。读连接池最多保留两个空闲连接，池空时可以另开连接，不能把这个数字当作查询并发上限。

迁移顺序以 [MIGRATIONS](../crates/dm-store/src/lib.rs) 为准。当前序列从 V1 到 V18：V5 引入会话索引，V7 引入汇总，V8 引入增量来源状态，V9 补充速度与推理强度，V10、V11 处理会话身份和关联，V12 补充首个 Token 延迟（TTFT）汇总，V13 增加查询索引，V14 为 `session_links` 增加桌面宿主归档状态列 `archived`，V15、V16 收紧速度汇总过滤口径并重建日汇总速度列，V17 增加会话父子索引，V18 回填 `tool_instance` 以支持 Kettu 沙盒独立工具拆解并重建日汇总表。待应用的迁移在同一事务中按序执行，V10 还会回填会话别名。`quota.sqlite3` 维护独立版本号（当前为 V2）；当 Kimi 通过 `/me` 或 JWT 解析出规范用户标识时，会向 `quota_aliases` 写入旧凭据指纹到规范键的映射并在读取样本时统一折叠，同时消费统计对无账号卡兜底且区间内无有效消耗的历史孤立桶实施活跃性门控。

- **用量**：`Tokens::total` 累加普通输入、输出、缓存读取和缓存创建四个互斥分项。短期和长期缓存创建量是创建分项的细分，不能再加一次。
- **费用**：账本保留用量、模型和费率分类等计价依据；读取时 `Pricer::quote` 使用 `modelResolved` 和当前价目设置计算费用。美元单价按汇率折算成人民币，接口的 `costCny` 以人民币计。[fmtMoney](../frontend/src/lib/format.ts) 在展示美元时再除以汇率。改变展示币种不改用量，改变价格或汇率则可能改变历史估算。见[计价规则](./pricing.md)。
- **TTFT**：仅 `requests == 1`、`estimatedRequests == 0` 且 `firstTokenMs` 在 1 至 600000 毫秒内的记录贡献样本。先合并总毫秒数、有效样本数和近似样本数，再取整求均值；无有效样本时无均值，全部有效样本均为近似值时才置近似标志。平均生成速度也按有效输出总量和总时长计算，不平均各组均值。

### 3.3 查询投影、分页与缓存

[LocalUsage](../crates/dm-server/src/usage_query.rs) 把时间、工具、工作区、会话和设备条件转换为查询范围。`today` 依本地日历计算，`24h` 是向前滚动 24 小时；显式日期或毫秒边界会阻止预设范围自动填充。`local` 与 `wsl:` 设备走本地 SQL，对端走 `PeerView`。设备可见性和隐藏工具参与筛选；汇总指定 `session` 时不合入对端摘要。

1. `Reader::read_usage` 在同一读事务内查询。有汇总表且没有会话或会话作用域过滤时优先用汇总；不完整日期再查逐笔记录。其他情况直接查记录。
2. `GET /api/usage/query` 默认 `view=full`；`view=daily` 只计算按日序列，保留空的排行、分组序列和事件结构，不提供完整视图的所有字段。完整视图的 `coverage`、`sessions.includesPeers` 和日内趋势的 `peerHourlyLimited` 用于判断对端数据能否支持下钻。只有日汇总时，不能据此还原小时分布。
3. [UsageCache](../crates/dm-server/src/usage_cache.rs) 分开缓存摘要、记录总数和小时基线。摘要键包含 SQL 筛选条件和视图，只有无日内窗口、执行本机 SQL 且未合入对端的查询才尝试复用。数据变化和计价文件戳变化会使缓存代次递增。`prev` 比较结果在完整视图的基础结果之后附加，不属于按日视图。
4. `GET /api/usage/records` 默认每页 50 条，限制在 1 至 500 条。纯本地分支使用账本游标；有对端明细或不执行本地 SQL 时，先按时间等字段合并排序，再按偏移量分页，返回 `m:` 前缀的游标。客户端应原样回传 `nextCursor` 为 `after`，不要同时传 `offset`。更换设备、筛选条件或数据来源后从第一页重查。

会话列表和预览另走 `/api/sessions`、`/api/sessions/preview`；指定远程节点时走本地对端代理。会话索引、用量逐笔记录和可预览正文不是同一份数据。

### 3.4 远程节点、目录同步与额度

**用量摘要有两个来源。** [RemoteNodeService](../crates/dm-server/src/remote_node.rs) 通过直连或 SSH 隧道拉取已启用对端的 `/api/remote/summary`，默认轮询间隔 15 秒，每批最多并发拉取 3 个对端，缓存为 `remote-cache/remote-peers-v7.json`。本地管理接口 `/api/remote-node/*` 与独立监听器 `/api/remote/*` 不同；后者校验 `X-Dora-Session-Token`，只允许 GET 和受限的 `POST /api/remote/quota/config`。健康响应中的 `remote-read-only` 不表示没有这个写入例外。

[SyncService](../crates/dm-server/src/sync/mod.rs) 每 10 秒检查是否到期，默认间隔 300 秒。可通过本地共享目录、WebDAV 或 SSH 交换 `<设备名>.json`；校验后跳过自身及无效摘要，发布到 `remote-cache/peers-v7.json`。MCP 与 Skills 清单使用单独的 `.mcp-skills.json` 文件和应用接口，收到清单不等于已写入本地配置。

[PeerCache](../crates/dm-server/src/sync/cache.rs) 只在目录同步已启用且连接标识匹配时取目录缓存。合入已配置的远程节点时，设备名相同或非空设备 ID 相同视为重复，取生成时间较新的摘要；时间相等时取远程节点版本。查询再通过 [DeviceVisibility](../crates/dm-server/src/device_visibility.rs) 应用可见性。Windows 的 WSL 本地直读还有另一层去重：启用 `skipSyncedDistros` 时，按发行版中已被对端覆盖的**工具**跳过对应来源，不是关闭整个发行版。详见[多设备同步](./sync.md)。

**额度不是用量汇总的别名。** [quota/service.rs](../crates/dm-server/src/quota/service.rs) 在可写模式下启动采样器，启动后先等待约 2 秒，再按 60 秒节拍采样。`fetch_gate` 串行化主动探测；[quota/project.rs](../crates/dm-server/src/quota/project.rs) 的 `GET /api/quota` 先读本机内存和磁盘缓存，不同步等待官方探测，但对端缓存过期时可触发后台刷新。`POST /api/quota/refresh` 才主动采样并请求对端刷新。对端额度另存 `peer-quotas-cache.json`，不与用量摘要共用新鲜度。

- 展示时先加入远程节点额度，按设备、供应方、账号键去重，再用可见摘要补充。某设备已有可用且无失败原因的 Antigravity 实时额度时，跳过该设备的同类摘要。
- [identity.rs](../crates/dm-server/src/quota/identity.rs) 和 [index.rs](../crates/dm-server/src/quota/index.rs) 负责账号身份及样本分组。已验证主体和凭据指纹可跨设备归组；命名账号和设备本地默认身份保留设备范围，不能凭显示名合并。
- [consumption.rs](../crates/dm-server/src/quota/consumption.rs) 结合本地与所选对端样本建立索引，利用 [stream_quota_usage](../crates/dm-store/src/quota_usage.rs) 逐行读取本地用量和费用，再与摘要中的额度用量条目一起归因。额度快照、采样历史、区间消耗分别回答当前状态、观测时间和区间归属问题。

### 3.5 路由与实时通知

服务端显式注册页面入口，前端 [routing.ts](../frontend/src/lib/routing.ts) 解析并序列化 URL，[App.tsx](../frontend/src/App.tsx) 按需加载页面并维护导航状态。规范路径是 `/usage`、`/quota`、`/sessions`、`/extensions`、`/settings`；`/sessions/{tool}/{id}` 是会话深链接，`scope` 和 `peerDevice` 分别传递会话作用域和对端。`/` 归入用量，`/extensions` 默认进入 MCP 分区（`/mcp`、`/tools` 同样指向 MCP，`/skills` 与 `?section=skills` 指向 Skills），`/sync` 归入设置的同步分区。界面实现见[前端设计系统](./frontend-design-system.md)。

`GET /api/events` 建立 SSE 连接。服务端先发含 `revision` 和 `at` 的 `hello`，版本变化时发 `usage-updated`，另合并 `sync-progress` 和业务广播，保活间隔为 25 秒。[api.ts](../frontend/src/lib/api.ts) 处理版本，并把同步、配置、扩展和额度事件转成 `dm:sse`。广播接收端落后时会跳过丢失的事件；重连后应重新读取状态接口，不能把事件流当成可回放的账本。

### 3.6 性能、内存与安装包体控制

- 采集端的 [transcript.rs](../crates/dm-collect/src/transcript.rs) 对日志单行设置 16 MiB 上限；[sqlite.rs](../crates/dm-collect/src/sqlite.rs) 优先只读访问源库，只在打开或锁相关错误时尝试复制主库及存在的 WAL、SHM 到私有临时目录，再读副本。
- 前端隐藏约 1.5 秒后通知清理缓存；恢复可见时，连接未打开或隐藏已达 15 秒会重建事件流，后者还触发 `dm:wake`。Windows 桌面层另由 [webview_memory.rs](../src-tauri/src/webview_memory.rs) 调整 WebView2 内存目标并尝试挂起、恢复。页面隐藏不等于服务器停止采集。
- 根 [Cargo.toml](../Cargo.toml) 的发布配置使用 `opt-level = "s"`、Thin LTO、单个代码生成单元和符号剥离。前端产物随服务嵌入，桌面包和无头包都受其影响。打包及更新校验见[构建与发布](./release.md)。

## 4. 按现象选择检查点

- **服务健康但页面没有数据**：先看 `/api/usage/meta` 的 `readOnly`、`scannedAt` 和工具状态；再用相同设备、时间和工具查 `view=daily`。健康检查只证明服务可响应。
- **汇总有值但逐笔、小时或会话缺失**：先查完整视图的覆盖信息，再区分对端摘要与在线会话代理；需要正文时检查对端连接与预览权限，不要重建本地账本。
- **同一设备疑似重复统计**：分别核对目录连接、对端设备 ID、摘要生成时间、可见性及 WSL 工具覆盖。不要先按显示名合并账号，也不要直接删除缓存。
- **额度与用量变化不同步**：分别检查采样时间、账号身份、对端缓存与请求时间范围。用量刷新不是额度刷新。具体请求和返回码见 [HTTP API](./api.md)。
