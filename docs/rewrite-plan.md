# DoraMonitor 桌面与 Web 重构实施计划

本计划用于 `工作分支`。新版从 Rust 和 TypeScript 骨架继续实现，保留与 `main` 的共同 Git 历史。通过功能、空库重扫及发布验收后，由普通 PR 切换仓库的默认构建、文档和发布入口。

**新版不要求与旧版运行时兼容。** 新版有独立的数据目录和 SQLite 库。首次启动时，从各工具仍可访问的原始日志和本地数据库重新采集。不接管、不迁移、不共写旧库，不要求旧版能读取新库。旧版源码和用例仅用于核对行为和统计口径，不是新版运行依赖。

## 当前基线

| 项目 | 状态 |
| --- | --- |
| Git | 重构工作区从 `31faf7f` 分出。它是初始对照点。在每个里程碑记录用于验收的旧版提交，合并前再与最新 `main` 对账。 |
| 新版运行 | CLI 可独立启动 Axum。Tauri 可在同一进程内启动 Axum。Windows 已用 Chrome 和 WebView2 验证桌面与浏览器同时连接同一实例。 |
| HTTP 与 SSE | 已有嵌入式 React 页面、健康检查、用量元数据、聚合和请求明细。SSE 在 SQLite 提交后发出 `usage-updated`。已验证关窗结束事件流并释放端口。 |
| 本地用量 | 八个工具已写入隔离库，合成样本通过 Node/Rust 的明细、汇总和金额对账。历史上还验证了旧库副本只读查询；它不再是发布条件。 |
| 采集存储基础 | 已验证跨重启文件缓存、缓存和用量同事务提交、新版 schema v1 → v3 及源 SQLite 的 WAL 更新。汇总按计价档在 SQL 分组，再按当前价目计算。 |
| 功能与平台 | 部分工具已有请求时延。Codex 时延估算、追加日志续读、同步、额度与会话仍待推进。macOS、Linux、安装包和新版自身的升级路径待验证。 |

[新版运行方法](rewrite-development.md) · [旧版架构](architecture.md) · [旧版功能清单](features.md) · [旧版 API](api.md)

## 目标结构

```mermaid
flowchart TB
    accTitle: DoraMonitor 双入口服务架构
    accDescr: CLI 和 Tauri 都能启动共享的 Axum 服务。浏览器和桌面 WebView 加载同一实例提供的前端与接口。
    cli["CLI 入口"] --> server["dm-server · Axum"]
    desktop["Tauri 入口"] --> server
    browser["浏览器"] -->|"HTTP 与 SSE"| server
    webview["桌面 WebView"] -->|"HTTP 与 SSE"| server
    frontend["React 与 TypeScript 构建产物"] -->|"编译时嵌入"| server
    server --> store["dm-store · SQLite"]
    server --> collect["dm-collect · 采集与调度"]
    collect --> store
    collect --> core["dm-core · 记录、模型身份、计价"]
    store --> core
    server --> sync["dm-sync · 摘要与传输"]
    sync --> store
```

`dm-cli`、`dm-server` 和 `src-tauri` 已有代码。随着用量闭环增加 `dm-core`、`dm-store`、`dm-collect`，随同步阶段增加 `dm-sync`。纯计算层接收显式的时间、时区、汇率、价目和设置；采集层管理输入目录、文件探测和成功提交；存储层负责事务、索引和查询。在 Tokio 上运行 HTTP 和调度，文件读取、解压及同步 SQLite 操作放到有并发上限的阻塞执行路径。

`frontend/` 先保留独立构建，页面按功能迁移到 React + TypeScript。通过 HTTP 契约共享请求、响应和 SSE 行为。Tauri 系统集成随实际需求增加，权限绑定到所需窗口和操作。桌面模式下，浏览器可连接已有实例。跨 CLI 与桌面的实例协调按数据目录实施，同一目录只允许一个应用进程启用写入任务。

## 里程碑与验收

| 阶段 | 交付范围 | 出口条件 |
| --- | --- | --- |
| M0 双入口骨架 | 共享 Axum、React 验证页、启动和停止 | Windows 双入口已验证。WebView2 与浏览器同实例，退出释放端口。 |
| M1 Codex 与 Kimi Code | 脱敏样本、两种采集器、用量行存、查询时计价、基础总览与请求明细 | 从空库扫描样本，两个工具单独和合并的结果均通过统计对账，重复扫描稳定。Windows 两种入口展示一致。 |
| M2 补齐本地用量 | Claude Code、ZCode、dsh、Oh My Pi、Grok Build / Cursor、Antigravity；完善本地采集、洞察、筛选、分页、工作区别名和核心 CLI | 八个工具可从空库重扫，逐工具对账。验证追加、截断、删除、归档和重启后的增量恢复；不测试新旧版共用数据库。 |
| M3 同步、额度与会话 | 设置、摘要编解码、local / SSH / WebDAV、额度刷新与历史、会话列表 / 预览 / 管理 | 新版实例间同步通过。额度用受控样本重放，敏感操作通过鉴权与脱敏测试。 |
| M4 桌面与发布功能 | 托盘、自启、单实例、安装、更新；实现或明确处理 MCP / Skills、CC Switch 桥接、Kimi 配置、目录等功能 | 目标平台用正式候选包完成冒烟，公开功能有验证记录或明确的支持范围。 |
| M5 合并与切换 | 根目录默认入口、CI、README、安装文档、预发布和回退手册 | 发布候选满足切换检查表。合并和正式发版作为两次独立决定。 |

原方案的 12–16 周是整体粗估。后续根据采集、源数据重扫和平台测试的实际工作量重估。M4 的平台构建可以提前验证。

## M1 · Codex 和 Kimi Code 的完整用量链路

### 样本与对账顺序

1. 固定旧版 Git 提交、输入目录树、测试时区、汇率、价目与设置。用合成记录或脱敏样本制作最小、典型和异常用例，保留字段组合、事件顺序、压缩形式及相对路径结构。Node 与 Rust 各用独立的临时数据目录。
2. 先建立一条可重复运行的 Node 基线，把比较所需的字段记录为 JSON。按采集记录、聚合、HTTP 响应顺序对账。保留每个用例的输入、预期、旧版提交及差异说明。
3. 在纯 Rust 层先做归一化记录、模型标识和计价入口，再接 Codex 与 Kimi Code 的解析。每个采集器返回有效记录、统计及失败信息，由采集层决定本轮是否提交。
4. 接 SQLite 和最小启动配置。测试目录的覆盖与隔离要能从 CLI 和桌面验证。全量采集正确后再增加文件变化检测，含追加、归档迁移、删除、截断和缓存失效。
5. 接入 `/api/usage/meta`、`/api/usage/query` 和 `/api/usage/records` 的首批参数与响应。以本地日用量、工具和模型筛选、请求列表为边界。采集事务提交后发送 `usage-updated`，浏览器与桌面刷新同一个查询。
6. 用空的新库直接重扫同一份源样本，不复制旧库或旧版缓存。对照工具、日期、模型和工作区，验证结果不依赖旧版安装。

### 采集器交付清单

| 工具 | 支持范围 | 必测样本 |
| --- | --- | --- |
| Codex | 递归读取 `sessions/` 与 `archived_sessions/` 的 rollout，覆盖 `.jsonl`、`.jsonl.zst`、`.jsonl.zstd`。用 `turn_context` 解析模型和工作目录，通过逐请求 `token_usage_record` 获取用量。 | 同一 `response_id` 横跨活跃、归档目录。全零占位排在真实记录之前。累计事件混入逐请求事件。缓存输入拆分、缺失 turn 上下文、多帧压缩、损坏压缩文件、追加不完整尾行。 |
| Kimi Code | 递归发现 `sessions/` 中的 `wire.jsonl`，使用 `usageScope === "turn"` 的 `usage.record`。明确会话、工作区、agent 和模型别名的归属。工具调用事件单独统计。 | 同一份 wire 同时含 turn 记录和 session 汇总。fork 复制父会话记录。缺失时间戳的记录保留。含模型别名、未知模型、独立缓存读写、损坏行、工具调用事件和空目录。 |

去重在适配器内按旧版规则执行。Codex 先丢弃全零占位，再按 `response_id` 去重。Kimi Code 以工具的模型、时间和 Token 分类组成去重签名，缺失时间戳的记录不纳入签名。对照以固定提交的源码和测试为准。例如旧版 Kimi 工具调用的无时间戳事件在源码中保留为零时间，不能根据旧文档的 mtime 表述推定日汇总归属。 [Codex 解析器](../src/tools/codex.js) · [Kimi Code 解析器](../src/tools/kimi-code.js) · [准确性回归](../test/data-accuracy.test.js)

### M1 完成定义

- 两组样本各自和合并后的请求数、Token 分项、模型和工作区归属、日期归属与旧版一致。覆盖空库、同一时刻多请求和跨日边界。
- 计价覆盖 CNY 与 USD、汇率变化、自定义价目、未知模型和估算标记。按旧版对外精度对账金额。只对已注明原因的浮点误差设置容差，整数、归属和请求数要求一致。以新价目重查旧记录，费用更新且原始 Token 保持一致。 [计价体系](pricing.md)
- 重复运行不增加记录。一个 provider 读取异常时保留它上次成功结果，并能独立报告错误；成功的 provider 可以继续更新。中途退出后重启，持久化数据保持一致。
- Chrome、Windows WebView2 显示两个工具及合计。在保持连接时追加一条经过验证的新用量，确认两边收到事件并刷新到同一结果。
- 空库重扫不依赖旧版数据库。实时额度接口、OAuth 凭据更新与跨设备同步留到各自阶段。

### Rust Anything 的使用范围

在当前会话能调用本机工具时，用它记录隔离环境里的 Node 基线，再对 Rust 输出重放和比较。适合核对固定参数下的归一化记录、计价结果、CLI 输出和普通 HTTP JSON。使用 `app record` / `app replay` 时把服务指向独立测试库，固定时间、时区和设置。SSE 流、WebView 行为、WAL 更新和同步事务各用集成测试验收。[^rust_anything]

工具产物放进临时工作目录。仓库保留可脱离工具独立运行的 fixtures 与 Node/Rust 对账检查。首批采用已有 Cargo workspace，Rust Anything 用于录制和验证，不在旧版入口注入桥接。

## API 和客户端迁移

| 契约 | 实现及验收 |
| --- | --- |
| 健康检查与 SSE | 保持 `ok`、进程状态和业务诊断字段。按功能逐步补 `usage-updated`、`sessions-updated`、`quota-updated`、`config-updated`、`sync-updated` 和 `sync-progress`。断线重连用 `hello.revision` 检测错过的更新。检查慢客户端、关停和提交前不可见。 |
| 用量 | 保持新版 Web 与桌面共用的 `/api/usage/meta`、`query`、`records` 等接口。确认聚合区间、排序、游标、同时间戳的分页边界、跨设备合并、`ETag` / `304` 和错误响应。 |
| 设置和工具 | 对照旧功能清单设计新版设置、工具、价目、路径、语言和工作区别名。校验默认值、部分更新、路径访问限制和首屏所需数据，不要求能读旧配置。 |
| 额度、会话和同步 | 分阶段接入 `/api/quota`、`/api/sessions`、`/api/sync`。区分读取、手动刷新、写设置、归档和删除。测试空状态、权限不足、外部服务不可用和重试行为。 |
| 扩展、维护和 CLI | 清点 MCP、Skills、CC Switch、版本检查与更新。用仓库内的测试固定新版公开命令、参数、输出及退出码；第三方集成按各自的接口契约验收，不要求复用旧版 `daemon` 入口。 |

用旧版文档、路由和真实调用点核对用户流程，固定新版前后端契约。旧版 HTTP 响应、脚本和客户端不作为二进制或协议兼容要求。 [旧版 API](api.md) · [SSE 客户端](../web/src/lib/use-live-events.js) · [CLI](cli.md)

## 独立数据目录与首次扫描

1. **独立启动。** 新版默认在 `~/.doramonitor-rewrite/usage.sqlite3` 建库。首扫不读取旧版 `doramonitor.db`、旧日桶或旧扫描状态，不要求先安装或运行 Node 版。SQLite 等工具自己的源库仍按各自的采集方式只读访问。账号型来源按新版自身能力取得数据；过渡期的 Cursor 旧缓存不是正常启动或发布验收的前提。
2. **明确重扫边界。** 仅能恢复当前还能从上游读到的数据。已删除的日志、仅在旧库中的历史日汇总，以及旧版独有的设置、额度历史和同步状态，不自动进入新版。旧库可以单独保留为档案。旧库副本的只读入口不是正常使用的依赖。
3. **验证首扫和重启。** 在没有旧版数据目录的环境，从空库对八种工具逐一重建用量，核对明细、去重、归属和汇总。再覆盖无变化重启、追加、截断、损坏、归档和删除；事务失败保留上次成功结果。同一个新版数据目录只允许一个写入进程。
4. **应用回退与数据库分离。** 如需回退，停止新版并重新启动旧版，由旧版使用原来的数据目录；不要求 Node 打开新版库。新版后续版本的 schema 升级和恢复只针对新版数据库。

## 采集改进：借鉴 CC Switch

| 顺序 | 采用的做法 | 验收与边界 |
| --- | --- | --- |
| 1 · Codex 估算计时 | 用用户消息、工具结果和 `turn_context` 识别候选起点；首个模型输出锁定起点；用已有 `token_usage_record` 结束该请求。有 `item_completed.started_at_ms` 时才估算首 Token 延迟。[^cc_switch_codex] | 标明日志估算；缺少可信边界时留空。覆盖同一 turn 内多次请求、工具执行间隔、中断、首字缺失和乱序。只增加计时字段，不能改变 `response_id` 去重、请求数或 Token 统计，不引入 `token_count` 补记。 |
| 2 · dsh 安全续读 | 复用现有文件缓存，记录确认消费的字节偏移、文件连续性校验和解析上下文（会话、工作区、尚未结束的步骤）。普通 JSONL 按完整行推进；Zstd 只跨完整帧推进。[^cc_switch_dsh][^cc_switch_cursors] | 尾行或尾帧未写完时留到下一轮；文件缩短、替换、边界无效或状态不兼容时重新解析。偏移和用量同事务提交。验证跨帧步骤、重启、原位替换、事务失败及重扫一致性；用小样本比较追加前后重读量。 |

续读只减少源文件重读，暂不改变按工具事务替换用量的方式。若实测显示整工具重写仍是瓶颈，再单独评估按受影响请求更新，保留重复副本补位。日志估算的速度不与代理实测混用；本地采集不要求开启代理，也不照搬过期明细裁剪。[^cc_switch_usage]

## 同步、额度与会话

1. **同步先做格式，再做传输。** 先定义并验证新版摘要格式，再接本地目录、SSH、WebDAV。用两个新版实例核对请求与工作区归属、水位线、设备身份、重试及重复导入。旧版 v1–v7 仅供设计参考，不要求混合版本互通。 [旧版摘要实现](../src/sync.js) · [同步说明](sync.md)
2. **工作区标识保护。** 对新版加密格式验证参数、认证与错误路径。密码缺失、不一致及密文损坏要有明确行为；不要求解密旧版产物。 [旧版工作区加密实现](../src/ws-crypt.js)
3. **额度先回放再联网。** 先支持从工具可读的本地快照和账号信息，再接主动刷新、节流与失败回退。用受控响应验证窗口重置、过期快照、账号隔离、采样历史和等效容量计算；不要求导入旧 DoraMonitor 的额度历史或凭据。 [额度测算](quota-capacity-estimation.md)
4. **会话先只读，再验证写操作。** 会话列表、预览、归档与删除分别验收。用显式授权路径重建和脱敏预览，校验归档恢复、内容上限、文件归属、符号链接和非法路径。普通用量采集只处理所需的元数据与事件标记，正文、工具参数及凭据不进入用量库、摘要、SSE、对账样本或日志。 [会话说明](sessions.md) · [隐私说明](privacy.md)
5. **回环访问继续做边界校验。** 保留默认回环绑定和 Host 校验。启用状态变更前验证方法、同源调用与相应授权，敏感凭据和操作按功能隔离。任何远程访问选项先对照现有部署契约，并单独验收鉴权、允许的操作和访问路径。 [旧版部署说明](deployment.md)

## 性能与平台验证

| 指标 | 原方案候选目标 | 采集口径 |
| --- | --- | --- |
| 冷启动全量采集 | 同条件下不超过 Node 耗时的 50% | 固定机器及约 1 万文件的样本。区分本地磁盘缓存状态、解析与写入。 |
| 稳态增量扫描 | 15 秒轮询周期内平均 CPU 不超过单核的 2% | 分别记录无变化与新增文件负载，单列 I/O 等待。 |
| 30 天用量查询 | p95 不超过 150 ms | 固定行数、过滤维度、并发数与冷暖缓存。始终同时报告 Node 基线。 |
| 空闲后端内存 | RSS 不超过 25 MB | Windows 与其他平台记录各自可比的进程内存指标，另报 WebView 及应用总量。 |
| 前端和安装包 | gzip 首屏资源不超过 250 KB，桌面包不超过 15 MB | 实测正式构建的初始请求资源。安装包区分平台和格式，单列 WebView 运行时。 |

M1 先记录可复现的旧新版起始数据，M2 补全八个工具后再确认门槛。性能改动不应改变统计口径；有意的行为差异必须记录原因及验证结果。当前 Windows 的量化基线见[重构开发说明](rewrite-development.md)。

CI 保留旧版回归直至切换，加入锁定依赖的 Rust 格式、Clippy、测试、TypeScript 检查、前端构建和对账。Windows 验证 WebView2，macOS 验证 WKWebView，Linux 验证 WebKitGTK。实际窗口验收包括双客户端连接、启动和退出、路径与本地化。桌面自动化可用 Tauri 文档推荐的 WebdriverIO 嵌入式驱动，测试入口只进入测试构建。[^tauri_webdriver]

## 接替 main 与发布流程

1. 每个里程碑在重构分支上单独记录代码、对账结果、已接受差异和未移植能力。继续吸收 `main` 的数据正确性、安全和协议修复，合并前对最新旧版提交跑一次全量回归。
2. 发布候选验证全新安装、空库重扫、新版自身的升级和卸载。桌面核对正式应用标识、签名、系统运行时与升级渠道；Web/CLI 核对发行入口、平台二进制选取和无包平台的提示。预发布与正式更新源分开验证。[^tauri_updater]
3. 切换 PR 同时更新仓库根目录启动入口、CI、安装与开发说明和发布配置。移除已被替换的运行时代码前，把保留的旧标签与安装渠道记入回退手册。公开功能有覆盖记录或清楚告知支持范围。
4. 合并后先验证预发布包，再决定是否正式发布。支持的源无法重扫、未授权访问、新版间同步异常或受支持的安装路径无法启动，都暂停切换。再验证新版应用回退和新版自身的升级恢复。

### 切换检查表

- [ ] 八个采集器与真实脱敏样本对账通过，金额和 Token 差异均有解释与验证。
- [ ] 不依赖旧版数据目录的空库重扫、重启增量及新版单写者保护通过。
- [ ] 新版实例间同步、工作区保护、错误重试与隐私检查通过。
- [ ] Windows、macOS、Linux 的目标构建与运行路径通过，候选安装和更新产物可验证。
- [ ] 新版公开 HTTP、CLI 和产品功能的支持范围已列清楚，文档与默认入口一致。
- [ ] 性能基准与取舍已记录，预发布、新版升级恢复和应用回退均已演练。

## 参考实现

| 项目 | 本计划借鉴的代码或行为 |
| --- | --- |
| AI Session Viewer | 共享核心、Web crate 与 Tauri 壳的 workspace 拆分。[^session_viewer] |
| Orrery | Tauri 进程内启动 Axum，以及回环监听和停止的生命周期。它对 Kimi 的 session 级用量有独立口径，迁移用例按 DoraMonitor 已有规则验证。[^orrery][^orrery_collectors] |
| DoraMonitor 的 `desktop-dev` | 旧版托盘、自启、单实例与连接现有服务的迁移基线。 |
| Pane | 主动额度刷新的节流思路、凭据写入后再移除旧明文的顺序。[^pane] |
| cc-sessions-viewer、CC Switch | 前者参考多工具适配器边界。后者参考 Codex 请求计时、dsh 完整帧续读、文件游标及后续发布流程。DoraMonitor 保持自身的用量口径。[^session_adapters][^cc_switch_codex][^cc_switch_dsh][^cc_switch_cursors][^cc_switch] |

[^rust_anything]: [Rust Anything · Record and replay](https://rustanything.ai/docs/whole-apps/record-replay) · [项目命令与注意事项](https://github.com/erkamyaman/rust-anything/blob/main/README.md)
[^tauri_webdriver]: [Tauri WebDriver](https://v2.tauri.app/develop/tests/webdriver/)
[^tauri_updater]: [Tauri Updater](https://v2.tauri.app/plugin/updater/)
[^session_viewer]: [AI Session Viewer workspace](https://github.com/zuoliangyu/AI-Session-Viewer/blob/main/Cargo.toml)
[^orrery]: [Orrery 的 Axum 启停实现](https://github.com/arvelvale/orrery/blob/main/src-tauri/src/proxy/mod.rs)
[^orrery_collectors]: [Orrery 采集器计数规则](https://github.com/arvelvale/orrery)
[^pane]: [Pane 凭据存储](https://github.com/Aafff623/pane/blob/main/src-tauri/src/secretstore.rs)
[^session_adapters]: [cc-sessions-viewer 适配器](https://github.com/jerrywu001/cc-sessions-viewer/blob/main/src-tauri/src/agents/mod.rs)
[^cc_switch_codex]: [CC Switch 的 Codex rollout 解析](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/services/session_usage_codex.rs)
[^cc_switch_dsh]: [CC Switch 的 DSH 帧续读与游标提交](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/services/session_usage_dsh.rs)
[^cc_switch_cursors]: [CC Switch 的 Claude 会话游标与尾部指纹](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/services/session_usage.rs)
[^cc_switch_usage]: [CC Switch 用量采集与速度统计说明](https://github.com/farion1231/cc-switch/blob/main/docs/user-manual/en/4-proxy/4.4-usage.md)
[^cc_switch]: [CC Switch 发布工作流](https://github.com/farion1231/cc-switch/blob/main/.github/workflows/release.yml)
