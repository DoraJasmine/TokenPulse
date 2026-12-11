# DoraMonitor 新版架构复核与剩余迁移实施方案

> **历史归档**：本项目现已更名为 **TokenPulse**，全部迁移里程碑已完成并合入 `main`。最新架构与路线状态请查阅 [docs/architecture.md](./architecture.md) 与 [docs/README.md](./README.md)。

> 基线：工作分支 `2845d37412`（R0a/R0b 已于后续提交并入）；旧版行为对照 `31faf7f`。**修订：本文为当前 `工作分支` 的唯一权威执行路线与验收基准，取代旧版 [全功能迁移设计](./rewrite-full-migration-design.md) 中的 Phase A–F 排期；R0a 视觉修复、R0b 来源设备化及新版 CI 门禁已完成，后续从 R0c 起按序执行。**
>
> 配套基线：[重构计划](./rewrite-plan.md) · [采集存储定稿设计](./rewrite-collect-store-design.md) · [旧功能清单](./features.md) · [同步协议](./sync.md) · [额度算法](./quota-capacity-estimation.md) · [会话契约](./sessions.md)。[全功能迁移设计](./rewrite-full-migration-design.md)是上一版设计，本文与其冲突时以**已提交源码和本文明确的修订**为准。

## 1. 复核结论与执行顺序

新版的本地用量底座、桌面/Web 双入口、查询计价、用量展示、基础额度与多设备同步已经可运行。下一阶段不能再把「功能入口存在」当作「迁移完成」：**先收紧数据正确性、安全边界和前端交互一致性，再完成会话与扩展托管，最后处理生态和正式发布。**

实施顺序定为 **R0a/R0b → R0c → R1–R7**：

0a. **视觉与布局纠偏**：工具区分、趋势图图例/高度、堆叠命名、导航层级，删除总览「限制」。
0b. **来源设备化与筛选**：WSL 独立设备、去重、设备/工具/工作区筛选贯通；不能只展示一个看似可用的下拉框。
1. **R0c：同步与查询一致性加固**，堵住混合精度、失效缓存和未验证后端造成的错误数据风险。
2. **R1：额度服务稳定性与洞察区间耗额**，解决用户本地计划第 2、3 项，不改写官方额度或虚构账户归属。
3. **R2：会话完整体验与 Kimi 安全写操作**，落实本地计划第 5、6 项。
4. **R3：Web 页面与共享筛选收敛**，落实本地计划第 4 项，并保留现有趋势图和请求日志改造。
5. **R4：MCP / Skills 托管**，从本机只读清单升级为可验证、可备份、可恢复的写入引擎。
6. **R5：同步扩展通道与对端只读互访**，在 R0 和 R4 的边界上增量接入，不提前将远端写操作接入共享存储。
7. **R6：Kimi 配置、目录和 CC Switch 桥接**，按独立副作用和真实外部数据样本验收。
8. **R7：运维命令、CI、跨平台与正式发布**，将「Windows 可打包」推进为「可安装、可升级、可回退」。

R0a/R0b/R0c 不依赖其他功能完成，可与 R1/R2 并行。R3 承接 R0a 的视觉和路由结果，但不重复改造；不得在会话/额度功能上制造第二套路由、筛选或查询实现。R4 之后才能做 R5 的清单；R7 的发布门禁不是最后才开始，各阶段都要保留可运行的构建与回归。

## 2. 当前实现的真实边界

### 2.0 实施前置规则：先看旧版真实代码，再写新版

每个阶段实现前，必须同时阅读对应旧版页面、数据接口和实际样式/交互，**不能只按截图、设计稿或个人审美重新发明**。`src/`、`web/` 不是新版运行时依赖，但它们是行为对照源：

- 视觉：先找旧版组件、类名、配色变量、尺寸与响应式规则；截图只用于验收。例：趋势图必须对照 `web/src/components/usage/ProviderAreaChart.jsx`、`web/src/pages/HomePage.jsx`、`web/src/lib/palette.js`，不能直接复制另一套「看起来相似」的图。
- 交互：先核对旧版默认、隐藏/聚焦、堆叠/非堆叠、筛选持久化、下钻、深链和错误/空状态；新版共享组件需保持同一用户语义。
- 数据：先核对旧版字段、来源归属、过滤和合并逻辑；任何新旧差异都要写出原因与测试，不把「UI 已存在」当作数据兼容。
- 设备与隐私：先核对旧版 `wsl-peer`、peer sourceKey、会话来源和配置写入规则，不能为了画面相似复制路径、密钥或不可信行为。
- 提交：代码、测试、文档更新一起提交；文档记录对照文件、已采用规则、接受的差异和实测证据。

### 2.1 已落地且应保留的架构

```mermaid
flowchart LR
  cli["dm-cli · 回环 Web"] --> app["dm-server · Axum / Worker"]
  desktop["dm-desktop · Tauri"] --> app
  browser["React WebView / 浏览器"] --> app
  app --> usage["本地采集 + SQLite WAL"]
  app --> quota["额度适配 / 采样 / 估算"]
  app --> sync["同步编排 + 对端缓存"]
  sync --> local["Local 共享目录"]
  sync --> webdav["WebDAV"]
  sync --> ssh["OpenSSH / SCP"]
  usage --> query["dm-store::Reader + UsageCache"]
  sync --> query
```

| 边界 | 已验证的实现 | 后续约束 |
|---|---|---|
| 双入口 | `dm-cli` 与 `dm-desktop` 复用 `dm-server::LocalServer`；Axum 只绑定回环地址，桌面使用动态端口和托盘。 | 新操作先定义服务契约，再分别接 HTTP、CLI、桌面；禁止新增仅桌面可用的业务逻辑。 |
| 采集与存储 | `dm-collect` 只读来源；`dm-store` 负责 WAL、单写者、来源快照和只读 Reader；价格查询时计算，不把价格固化到用量库。 | 不引入同步目录、扩展配置或正文写入用量账本；保留源不可用时读取上次提交的能力。 |
| 查询与实时通知 | `LocalUsage` 统一日期/毫秒筛选、聚合、分页；`UsageCache` 以 generation 防撕裂；SSE 通知刷新。 | 新统计口径只建一次。查询不联网、不写库，同步只提交缓存版本。 |
| 趋势与请求日志 | 独立「请求明细」导航已删除；洞察内保留请求日志和详情弹窗。短时间范围按 1/2/3 小时，长期按天。 | 不恢复独立明细页。多设备曲线要区分真实时间观测和日汇总。 |
| 设置与隐私 | 原子设置更新、秘密只回显 `has*`、工具隐藏、WSL 热重载、同源写保护和预览脱敏。 | 设置读操作不能悄悄变成联网/写盘操作；新增秘密必须复用同一脱敏和保留语义。 |
| 额度 | Codex/Kimi/Antigravity 来源、后台采样、90 天保留、四档估算和手动校准。 | 官方百分比、用量归属、容量估算是三个不同概念，不能互相冒充。 |
| 多设备同步 | Local、WebDAV、SSH；设备 ID 冲突拒绝；对端 JSON 缓存；设备多选；离线保留上轮数据；Node 双向工作区加密。 | 共享存储只保存摘要和脱敏清单，不作为通用可写 API；对端实时访问与摘要同步分离。 |

### 2.2 不是「没做」，而是尚不完整

- `dm-server` 仍是应用聚合 crate，已有 `quota/`、`sync/` 子模块，但路由、后台任务、I/O、HTTP DTO 和领域逻辑耦合较多。此时新建 `dm-quota`、`dm-sync`、`dm-extension` 三个 workspace crate 会增加迁移面而非直接提升正确性。**先在 `dm-server` 内建立明确领域服务和存储端口；当 CLI、测试或第二个运行时确实需要独立复用时再抽 crate。**
- 前端已有共享 `UsageFilterParams`、`UsageQueryResponse` 和设备选择，但总览/洞察仍分别请求相近数据、分别处理本地工具可见性和计数。应统一查询状态而非全局重写 UI 框架。
- `dm-store` 已包含读连接复用、日聚合和缓存基础，不能另建第二套 SQLite。采集器的全量快照驻留、增量解析和日桶优化是独立性能工作，不与会话/扩展业务迁移混在一个提交。
- 前端仍复用旧版共享样式和组件以维持观感，但 `src/`、`web/` 是迁移对照，不能成为新版后端或核心页面的运行时依赖。

## 3. 功能缺口清单（以当前源码为准）

| 范围 | 当前状态 | 需要完成或修订的内容 | 主要证据 |
|---|---|---|---|
| 默认主题与范围 | **已改** | 默认 system/today；保留用户偏好，并用无偏好与已保存偏好两例验证。 | `frontend/src/lib/api.ts`、`OverviewPage.tsx`、`InsightsPage.tsx` |
| 自适应趋势与明细 | **已改** | 保持趋势标题、小时粒度、请求日志下钻，不再把缺失当成导航问题。 | `usage_query.rs::resolve_subday_window`、`InsightTables.tsx` |
| 多设备同步 | **基本可用，需加固** | 混合精度语义、缓存原子性、取消、SSH 真实连接、v1–v7 实测矩阵、设备工作区/费用一致性。 | `sync/{mod,summary,transport,cache}.rs`、`usage_query.rs` |
| 额度采样与历史 | **部分实现** | 读路径触发采样/重算，采样写失败被忽略，命名账号缓存不足；历史默认从上次终点续算和 scope 尚未齐全。 | `quota/mod.rs::{sample_once,compute_capacities,quota_get}` |
| 洞察区间耗额 | **缺失** | 在账号/窗口、重置边界和采样不足时给出真实消耗百分比与范围。 | `UsageQueryResponse`、洞察摘要 |
| 会话列表 | **部分实现** | 七源索引、搜索和只读抽屉已有；缺工作区分组、明确筛选、会话级请求下钻与完整详情。 | `SessionsPage.tsx`、`usage_query.rs::sessions` |
| 会话正文 | **部分实现** | 目前 JSONL/Zstd 尾部预览；需要流式/分页详情、Markdown/原文、搜索大纲、ZCode SQLite、Antigravity 转录适配。 | `session_preview.rs`、旧 `session-sources/*` |
| 会话写操作 | **缺失** | Kimi 归档/恢复/删除及空工作区删除，必须显式确认和路径校验。 | `usage_query.rs::session_preview`、旧 `sessions.js` |
| MCP / Skills | **仅本机只读** | 缺项目级、启用矩阵、增删改、备份、握手探活、Skills 编辑分发、脱敏清单应用。 | `extensions.rs`、`GET /api/extensions` |
| Kimi 配置与模型目录 | **缺失** | `config.toml` 保格式写入、密钥脱敏、目录导入、预览和回滚。 | 旧 `config-store.js`、`catalog.js` |
| CC Switch | **缺失** | 幂等桥接、时间水位线、归档保护、速度/TTFT 口径对账。 | 旧 `ccswitch-bridge.js` |
| 跨端实时互访 | **缺失** | 配对、鉴权、只读会话和扩展数据代理；不允许默认开放远端写操作。 | 同步设置已有字段但未实现服务 |
| Web 导航与交互 | **部分实现** | 除 `/quota` 外都回到 `/`，缺深链；共享偏好不完整；会话/工具等布局尚未全量验收。 | `App.tsx`、`OverviewPage.tsx`、`InsightsPage.tsx` |
| 截图反馈：图表与菜单 | **需返工** | 工具颜色冲突、图例无边界、7d/14d 高度失衡、`overlay` 误标为「折线」、菜单层级弱；红线须先定位实际系列再修色。 | 更新后的 `local/计划.md` ①②③④⑥ |
| 总览「限制」 | **用户已取消** | 删除总览的第三个指标；保留独立额度页和额度管理能力。 | 更新后的 `local/计划.md` ⑤ |
| WSL 设备与筛选 | **当前语义不成立** | WSL 仅作为额外路径，不能与 local/peer 一样筛选，且可能与 WSL 自身 peer 重复计数。 | `usage_paths::sources_with_wsl`、`LocalUsage::devices`、更新后的 `local/计划.md` ⑦⑧⑨ |
| 运维与发布 | **部分实现** | CLI 只有 web/usage；缺后台运行、状态/停止、同步和桥接命令；Windows 可打包但尚未完成签名、更新、跨平台和安装卸载验收。 | `dm-cli/main.rs`、`tauri.conf.json` |
| 其他 Web 与设置能力 | **缺失/部分** | 缺命令面板、中英文切换、更新提示；缺按设备查看工具安装路径及重扫入口；在线 models.dev 目录不是当前内置价目表，不能混为已交付。 | 旧 `CommandPalette`、`i18n.js`、`UpdateDialog`、`/api/tools`、`/api/catalog*` |

**本地 `计划.md` 当前九项已全部映射到实施阶段：**①→R0a；②→R0a；③→R0a；④→R0a；⑤→R0a；⑥→R0a；⑦→R0b；⑧→R0b/R3；⑨→R0b。早期七项主题、额度、会话、布局等诉求分别保留在 R1/R2/R3，不能因本轮界面修订而丢弃。

## 4. 目标架构：按数据可信度和服务边界组织

### 4.1 五类数据流，禁止互相混用

| 数据流 | 写入介质 | 读取方式 | 权限与错误语义 |
|---|---|---|---|
| 本机用量 | 新版 SQLite WAL，由采集单写者提交 | 只读 Reader / 查询缓存 | 来源不可用不清空上次成功数据；金额查询时计算。 |
| 对端摘要 | 每连接独立的对端缓存，不进入本机用量库 | 以 connection + peer generation 版本读取 | 下载/解析失败保留旧缓存；坏文件隔离；同名异 ID 拒绝。 |
| 官方额度与采样 | 本地快照、样本和历史 | 明确 `live / cached / sampled / estimated` 状态 | 官方窗口与 Token 归属不可推断时不输出估算。 |
| 会话索引与正文 | 元数据索引入库；正文按来源授权读取，不落入用量库 | 列表与详情分离；分页/有界正文 | 正文必须脱敏、限长、来源归属校验；写操作只支持明确的 Kimi 根。 |
| 扩展与用户配置 | 原工具 JSON/TOML，原子写并备份 | 统一 DTO + 工具适配器 | 秘密不回显；未知字段保留；写前预检，失败可恢复。 |

### 4.2 `dm-server` 内部服务收敛

- **采集 Worker**：继续负责监听、按路径脏读、低频兜底和单写者提交；SSE 只在代次改变时发布。
- **QueryService**：封装 `LocalUsage`、设备选择、价格、时间窗口和缓存。对外提供聚合、时间序列、明细、会话列表；返回数据必须带精度/覆盖信息。
- **SyncService**：只编排快照构造、传输、校验、缓存发布和取消；`transport` 不能处理 UI 或本机用量数据库；`summary` 不能任意执行来自对端的路径操作。
- **QuotaService**：按账号分离 provider fetch、快照缓存、样本写入、区间耗额、容量估算和校准。HTTP 读不能隐式触发外部请求。
- **SessionService**：索引读、正文读、Kimi 写三条路径分开。预览适配器只负责从已验证来源还原内容，不负责重扫用量。
- **ExtensionService**：`AdapterRegistry` 负责 JSON/TOML、全局/项目级差异、备份与原子提交；探活进程与网络由独立任务管理并强制回收。
- **RemoteNode**：独立监听生命周期、配对/Token 和只读方法白名单。不能因为已有 `SyncSettings.sessionNode` 就默认开启。

对外 DTO 继续使用 camelCase，模块内部使用 snake_case；统一稳定的错误码、可取消任务 ID 和 generation，不再用某个 `fetchedAt` 同时代表官方观测时间、响应生成时间和缓存版本。

### 4.3 前端共享状态

保留 React + TypeScript + 当前 Tailwind 设计，**不引入新 UI 框架**。新增 `AppRoute` 与 URL 映射，统一：

- 路由：`/`、`/usage`、`/quota`、`/sessions`、`/sessions/:tool/:id`、`/extensions`、`/settings`，兼容 `/mcp`、`/skills`、`/tools`、`/sync` 等旧入口跳转。
- 共享偏好：主题、货币、设备、工具、范围、自定义区间；总览不支持的自定义视图明确降级；会话/额度/扩展的专属筛选不混入全局用量筛选。
- 查询状态：统一 `QueryScope {range, devices, tools, workspaces, models}` 生成 QuerySpec，区分本机隐藏工具与显式工具覆盖。
- 请求管理：筛选改变、页签离开、重复点击均取消旧请求；服务端 `AbortSignal` 不能等同于后台任务取消。
- 展示状态：`localOnly`、聚合覆盖、精度、缓存时间、陈旧/失败状态与正文只读提示；避免对端日汇总显示为本机会话数或精确小时曲线。

## 4.4 查询与存储精度契约

### 4.4.1 R0a：按截图修复图表和界面层级

当前 `TrendAreaChart` 将 `overlay` 标成「折线」，与旧版的**非堆叠**不一致；图例只是圆点+文字，缺少旧版胶囊边界；多个工具在品牌色和 fallback 色上都可能接近蓝色；总览左侧长工具排行和右侧固定高度趋势图纵向不等高，造成大量空白。

按以下明确方案改，不更换图表库，不用简单增加颜色数量掩盖布局问题：

1. **颜色唯一性**：品牌色只表示工具。Antigravity 继续 `#1A73E8`，dsh 继续 `#4D6BFE`，但曲线渲染使用经过可读性校正的独立色，图标/文字保留品牌色。模型 fallback 不直接使用工具色；颜色在深浅主题下校验对比度，Antigravity、dsh、Gemini 类模型不再同时显示为同一蓝色。定义冲突检测用例，不能只凭截图主观挑选颜色。
2. **图例组件**：工具/模型统一为带边框和浅色底、色条、名称的胶囊按钮，参考 `local/计划.md` 中旧版截图。提供选中/隐藏/聚焦状态、长名称省略与完整名称提示，键盘焦点可见；多行自然换行，不把图表标题或切换控件挤出可视区。
3. **图例与图表布局**：标题/粒度说明、图例、非堆叠/堆叠切换分区明确。图例过多时独立换行区或两行后展开，不压缩绘图区。图表 SVG 的 `viewBox` 使用实际容器宽高，`ResizeObserver` 同时处理宽高，不以固定 SVG 高度对应变化的卡片高度。
4. **高度自适应**：`h = clamp(260, max(360, viewportHeight - 顶部占用 - 下方摘要占用), 620)`；总览右侧高度取左侧工具排行的实际高度与上述范围中的较大值，必要时限制左侧列表高度/独立滚动。7d/14d 多工具时保持绘图区最低有效高度，时间刻度按可用宽度抽样，末端标签不重叠。
5. **布局结构**：总览上区是左侧总量/工具排行和右侧趋势图，但卡片高度独立计算，不以一个超高左卡片强制拉长右侧；在窄屏退化为上下布局。洞察的趋势/热力卡同样按容器决定高度，不用桌面高度硬编码。
6. **模式命名**：`overlay` 显示「非堆叠」，`stack` 显示「堆叠」；内部枚举可保留 overlay，用户文案不能改成「折线」。非堆叠默认，堆叠可选。
7. **红线排查**：截图中的红线是具体模型系列的颜色与描边，不应先删数据或猜成错误提示。先通过 SVG path `key/stroke`、系列色映射和 hover 明细定位 `gpt-6.1-terra` 等实际系列，再调整颜色；只有确认为边框、十字线或错误样式时才删对应样式。必须核对零值、插值和面积填充，不能通过隐藏真实用量解决。
8. **导航层级**：主导航当前页使用边框/浅色底/字重/图标组合，其余页保持相同尺寸；工具、设备、范围、模型筛选控件属于另一组，不共享含糊的灰色文字。保留「额度」，**总览指标删除「限制」**，保留 Token/费用；额度页和账号管理不删。
9. **验收样本**：至少包含 7 个工具、12 个模型、空区间、长名称、7d/14d、今天/24h、768px/1280px/1920px 宽和深浅主题。截图检查曲线、图例、卡片高度和菜单层级，而非只验证 React 渲染成功。

### 4.4.2 R0b：把 WSL 变成真实设备，而非一组额外目录

当前 `usage_paths::sources_with_wsl` 把 WSL 根并入 `Locations.homes`，但 `LocalUsage::devices` 只构造 `local + remote-cache peers`，因此 Windows 和 WSL 用量混合，无法按 WSL 筛选，WSL 独立 DoraMonitor 的 peer 还可能与 UNC 扫描重复。**这项要改领域身份，不是在前端硬塞一个 `wsl` 下拉项。**

采用统一 `DeviceId` 与 `SourceScope`：

```rust
pub enum DeviceId {
    Local,                    // 当前运行实例所在机器
    Wsl(String),              // 本机可访问的 WSL 发行版身份
    Peer(InstallationId),     // 独立 DoraMonitor 安装 ID
}

pub struct SourceScope {
    pub device: DeviceId,
    pub home: PathBuf,
    pub label: String,
    pub coverage_key: String, // 与 peer 去重和隐藏工具共用
}
```

- **来源发现**：`native_locations` 返回 `Vec<SourceScope>`，WSL 的 `device = Wsl(distro_identity)`，优先使用发行版内 DoraMonitor 的持久 `deviceId`；未安装时使用稳定的本机映射 ID，并展示明确名称。UNC 路径只用于定位，不冒充安装 ID。
- **账本归属**：记录及会话观测在事务提交时携带 source/device scope。现有 `RecordMetadata.device` 可增加规范化 `localDeviceId`，不要直接把可读名当身份。历史无归属记录保留 `local` 并标注旧来源，不通过路径猜测迁移。
- **去重**：若 WSL 发行版自身 peer 已同步同一来源，Windows 的 UNC 扫描被该 peer 的 sourceKey 覆盖，**只保留一个贡献来源**。覆盖是来源级，不是隐藏整个发行版；保留 Windows 其他独立工具。对于 Cursor/Grok 账号级快照，按日/模型扣除已同步 peer 的实测用量，避免重复统计。
- **设备注册表**：`GET /api/usage/meta.devices` 同时包含 local、已启用的 WSL 发行版、同步 peers；提供 `id,label,kind,available,coveredSources`。同步设置中的本机名用于标签，不能替代 WSL 子设备。
- **筛选与隐藏**：`device=local,wsl:<id>,peer:<id>` 支持多选；工具隐藏键从同一身份注册表派生。Windows 隐藏某工具不等于 WSL 同工具隐藏，合并视图按 `(device,tool)` 分别过滤。
- **额度与会话**：官方账号窗口可相同，但按设备保留贡献归属；账号相同不能推导设备用量相同。会话身份包含 device/sourceScope，避免 Windows/WSL 同名 session 串数据。
- **配置与同步**：Local 共享目录的 Windows 与 WSL 配置必须不同 `deviceName`；同名不同安装 ID 拒绝。`sync.privacy.workspaceSecret` 只影响工作区还原，不改变设备身份或去重。
- **兼容**：现有 peer 缓存继续读取；未验证 WSL 映射前不能伪造 `peer:<hash>` 设备 ID。老配置继续只读本机来源，升级时记录可解释的 source identity。

### 4.4.3 所有页面的筛选一致性

对「总览、洞察、会话、扩展筛选是否和旧版一样」的回答是：**目前不一样，且不能通过复用一个下拉组件宣称一致。**统一的是 `QueryScope` 的语义和持久化，不是所有页面强行使用相同字段。

| 页面 | 必须共享 | 页面专属及边界 |
|---|---|---|
| 总览 | 设备多选、工具多选、范围；支持今天/24h/7d/14d/30d/all | Token/费用；**不再有「限制」**；无自定义区间。 |
| 洞察 | 同总览的设备/工具/范围，另加工作区/模型、自定义区间 | 趋势/热力/工作区/三表/日志走同一 scope；请求日志本机范围明确。 |
| 会话 | 设备、工具、工作区、活动/归档、搜索 | 会话分页/详情用独立 session scope；不把用量日期筛选隐式套到会话生命周期。 |
| 扩展 | 设备、工具、作用域、类型、启用状态、搜索 | 只读清单与可写项目分别标出；对端清单不能直接当本机启用矩阵。 |
| 设置/工具 | 设备、工具显示开关 | 隐藏只影响查询/展示，不停止采集和同步；设备身份来自 R0b。 |

**统一验收矩阵**：本地、WSL、peer 各选/多选/全选，工具隐藏/显式选择，工作区/模型/范围交叉筛选，跨页/刷新/深链恢复；总量、图表、表格、会话和扩展各自口径一致，异常、空结果和缓存过期不回到全库。

### 4.4.4 查询精度契约（原 R0c）

当前 `PeerView::aggregate` 将总体、时间序列和工作区组合从多个 `PeerRow` 投影折叠，属于 R0c 必须收紧的边界。改为按**统计用途**明确返回：

```rust
pub struct PeerSlice {
    pub totals: Vec<AggregateBucket>,
    pub daily: Vec<DailyBucket>,
    pub time_series: Vec<TimedBucket>,
    pub workspaces: Vec<WorkspaceBucket>,
    pub coverage: Coverage,
}

pub enum Coverage {
    Complete,
    AggregateOnly,     // 只有日汇总，没有合法小时位置
    PartialRequests,   // 已覆盖的逐笔范围，附明确边界
    Unavailable,
}
```

- `total = Σtools = Σdaily = Σtrend` 只能在同一精度内成立；跨精度汇总时明确显示「日汇总补充」。
- 24 小时滚动窗口**不能用日汇总伪造小时趋势**，也不能用中午时间桶填充真实时刻。
- 工作区无模型信息时保留未知模型，费用不可按任意默认模型补算；无费用传输字段时标为未知，不把零当未知。
- 对端会话只出现在其支持的身份/用量上下文中；本机会话计数始终标明本机。
- 全部工具被隐藏必须返回空结果，不允许 fallback 到全库；显式工具选择的覆盖规则在本机与对端一致。
- 每次 `summary::decode`、设置变更或缓存发布都推进 peer generation；连接变化不能误读另一后端的旧缓存。

## 5. R0c · 同步与查询一致性加固（在 R0b 之后）

### 工作项

1. **用例矩阵**：v1–v7、完整日/不完整日、跨时区、缺失重置时间、重复设备名、缺少 deviceId、旧 `wsDaily`、不同 `workspaceSecret`、损坏密文、超大/非法/未知 tool。只有匹配实际 legacy fixture 的用例才能声称互通。
2. **查询精度**：实施 `PeerSlice` 和 `Coverage`，分离 totals/daily/hourly/workspace；每个前端图表与表格显示准确口径。
3. **缓存一致性**：对端缓存 `SavedPeers` 先构建、后原子替换；校验连接、记录数、大小、时间戳；发布失败不得推进内存 generation。定期校验 peer cache 重载后结果不变。
4. **传输安全与故障**：Local 锁与原子 rename；WebDAV 强 ETag、受限 href、XML 实体限制；SSH 使用非交互参数、无 shell 插值、有界输出。增加取消/超时/并发写和错误地址测试。
5. **配置一致性**：`AppSettings::update_in_dir` 进程内串行已保留，后续以 `AppSettingsStore` 统一应用和同步更新；避免一个文件的多条读改写链路重新分叉。
6. **测试**：保留现有双实例 Local 合并、离线缓存、Local/WebDAV 单元和 Node 双向加密测试；补真实 SSH、真实 legacy 产物、取消中写失败、重启和同名冲突。

**出口条件**：同一 legacy summary 与当前 fixture 在旧版/新版对照下 token、费用、工作区、设备、明细和图表符合已记录差异；坏输入不影响本机；本机查询全程不联网。

## 6. R1 · 额度服务与洞察区间耗额

### 6.1 服务拆分与稳定性

- `ProviderAdapter` 按账号输出不可变的 `ProviderQuota`，配置与凭据仅在采集层使用。
- `SnapshotStore` 按 `tool + accountKey + sourceKind + privacyScope` 缓存最近成功官方快照，并附观测时间、获取时间、缓存年龄和错误原因；断网不能将旧数据显示为 live。
- `SampleStore` 负责追加、去重、保留和 I/O 错误状态；写入失败显示在额度页，不再静默 `let _ = ...`。
- `CapacityEngine` 只在生成或相关输入变化时计算，缓存键含 provider/account/window/usageScope/deviceScope/pricing/usageGeneration/sampleGeneration/algorithmVersion。
- `GET /api/quota` 只读最近快照和缓存；`POST /api/quota/refresh` 显式触发官方刷新。后台采样独立失败与重试，不因为打开页面而写历史。
- 普通图按同账号/window 连续观测显示；采样间隔与前端断线阈值一致，不能用长时间空白掩盖采样失败。

### 6.2 区间耗额 API 与 UI

新增 `quotaConsumption`，按账号、窗口、时间范围、设备 scope 返回：

- `deltaPercent`、`startUsedPercent`、`endUsedPercent`、实际观测边界；
- `resetCount`、`crossedReset`、`sampleCoverage`；
- `available / insufficient / reset / no_samples / no_attribution` 原因；
- 可关联的 Token/费用及覆盖率。

算法采用同一 reset 链中「前一样本→范围内首样本→范围内后续样本→范围后首个样本」的边界观测；跨重置分窗口计算，无法覆盖的部分标为不完整。零消耗、没有样本、跨重置、无账号归属必须区分。不要把账号百分比归给某一模型或工作区。

洞察摘要显示「本区间消耗 X%」及账号/窗口/覆盖状态；点击跳额度详情的同区间视图。命名 API Key 和 Antigravity 没有可靠用量归属时仍只显示官方百分比，不伪造等效 Token。

### 6.3 历史与校准

将历史改为统一 `ObservationBatch`，自动锚点与手动校准写入同一结构，包含上一终点、下一终点、算法版本和 scope。默认从上次可用终点续算；重设起点前先结算有效上一段。容量估算是估计值，区间实际耗额是观测值，两种标签不可混淆。

**出口条件**：稳定窗口、断网、写盘失败、账号切换、跨重置、采样缺口、手动不足 5 分钟/1%/10K Token 均有确定行为；只读接口无网络副作用；区间耗额和额度详情一致。

## 7. R2 · 会话完整体验与 Kimi 安全写操作

### 7.1 列表与详情

- 保持现有七源元数据索引；列表支持工具/工作区/活动/归档/全文筛选，按更新时间和工作区分组，显示用量和零用量会话。
- `/sessions/:tool/:id` 为真实详情入口。抽屉保留为快速预览，不能替代独立详情页。
- 请求下钻改为 `session=<sourceScopedSessionId>`，不能用工作区筛选冒充会话筛选；会话 ID 与来源根绑定，避免相同原生 ID 串会话。

### 7.2 正文读取

- `SessionSourceAdapter`：Codex/Kimi/Claude/DSH/OMP JSONL/Zstd，ZCode 源 SQLite，Antigravity 授权转录来源；每条来源均显式路径/库归属。
- 首屏最近消息 + 按游标向前/向后分页；流式读取，不全量载入。大消息、消息数、读取字节、搜索命中都有上限；明确 `truncated`。
- 详情支持 Markdown/原文、搜索高亮与跳转、消息大纲、复制续聊命令；复制不含本机秘密。正文继续执行现有脱敏和隐藏工具参数/blob 的规则。
- 渲染受信任标记白名单，不执行会话中的脚本、HTML、外链图片自动加载或文件链接。

### 7.3 Kimi 写操作

API 分别提供 archive/unarchive/delete/delete-workspace，全部要求操作类型和显式确认。校验 `sourceRoot + wd/session 正则 + canonicalize + symlink/目标存在 + 索引匹配`，拒绝路径逃逸与越权。

归档/恢复先检查目标，跨设备时 copy→校验→delete；索引更新与文件操作记录可恢复步骤；删除前生成受控备份或明确的不可恢复确认。处理崩溃中断、重复操作、被外部移动和缺失来源，不用「成功」掩盖未执行。

**出口条件**：七源脱敏样本能打开详情；大文件不整读；搜索/大纲/复制行为正确；Kimi 归档恢复后身份与用量关联不变；越界、符号链接、重复和非法确认均拒绝。

## 8. R3 · Web 布局、路由与共享偏好

1. **路由**：先实现 `AppRoute` 和 deep-link，不另加框架；将当前所有页面与旧 URL 映射纳入测试。
2. **筛选**：单一 `QueryScope` 驱动总览/洞察/请求日志；设备/工具/时间范围跨页保留，工作区/模型专属筛选明确生命周期。提供复制筛选链接能力时只编码非秘密查询参数。
3. **布局**：对齐旧版总览指标和「限制」、洞察筛选/热力/趋势/工作区/三表、会话分组和详情；设置与扩展不再塞入不相关分区。
4. **性能与壳层**：聚合/facet 请求去重，取消过期请求；大消息分页渲染；长列表虚拟化只在实测需要时加入，不预先引入依赖。补齐命令面板、中英文切换、按设备查看工具安装状态与重扫入口、更新提示；更新渠道未接入前只显示不可用的明确状态，不做模拟更新。**同时解除 `frontend/vite.config.ts` 对旧版 `../web/` 与根 `package.json` 的构建耦合，将复用的基础 UI 组件、静态资源与 Tailwind 配置迁入 `frontend/` 独立托管。**
5. **可访问性**：键盘选择、下拉 Escape、焦点恢复、加载/错误/空状态、深浅色和窄屏；图例、进度条和表头具备可理解的标签。
6. **验证**：无偏好默认 system/today；保存偏好后刷新保留；深链直达；总览↔洞察筛选一致；对端/本机切换不混淆请求日志；实际 Orca 浏览器截图检查宽屏和窄屏。

**出口条件**：`local/计划.md` 九项中①–⑨均通过相应验收；R0a 的九条视觉/菜单修复与 R0b 的设备模型、WSL 去重和筛选矩阵通过；趋势在短区间仍为小时粒度；总览不再出现「限制」；典型页面无重复并发请求和明显布局断裂。

**R7 实施记录（已验证）：**已完成 CLI 运维闭环、桌面端发布准备、三平台 CI 与性能基准复测：（1）`dm-server::ops` + `dm-cli` 补齐 `web --background`、`status`、`stop`（带 `<dataDir>/server.json` 运行态维护、PID 校验与回环 `POST /api/admin/shutdown` 优雅停机）、`tools`（离线只读盘点 8 用量工具 + 9 扩展工具）、`sync [status|run]` 与 `ccswitch [status|sync|reset]`，同时保持 `usage summary/records` 严格离线只读不拿写锁；已在隔离临时目录实测 `tools` → `web --port 0 --background` → `status` → `stop` → `status` 全生命周期；（2）桌面端新增 `src-tauri/src/autostart.rs`（Windows 注册表 Run / macOS LaunchAgent / Linux XDG autostart）并接入托盘菜单「开机自启动」切换，完善 `src-tauri/tauri.conf.json` 的打包元数据与 Windows WebView2 bootstrapper 配置，`cargo build --locked -p dm-cli -p dm-desktop` 均构建通过；（3）将 `.github/workflows/ci.yml` 的 `rewrite` 门禁扩展至三平台矩阵（`ubuntu-latest`、`windows-latest`、`macos-latest`）并加入前端路由单测；（4）核实 Schema v8 `file_checkpoints` 已全面接管增量扫描（`scan_state` 仅保留旧库升级迁移清理），实测 `node scripts/rewrite-benchmark.cjs 400 10`（Windows 11 / Ryzen 9 7950X）：Rust 冷扫 173.1ms vs Node 938.1ms（5.4×）、热启动 36.2ms vs 189.8ms（5.2×）、追加 29.1ms vs 79.8ms（2.7×）、无缓存查询 P50 0.28ms vs 2.60ms（9.4×）。macOS/Linux 实机安装包启动回退、真实外部 SSH/WSL/官方额度在线联调仍待目标平台与真实环境按发布清单抽检。

**R6 实施记录（已验证）：**已完成 Kimi `config.toml` 代管、`models.dev` 目录与 CC Switch 幂等桥接：（1）新增 `crates/dm-server/src/kimi_config.rs`，通过 `toml_edit` 仅操作 `[providers.*]`、`[models.*]`、`default_model`、`[secondary_model]`，保留注释、`[hooks]`、`[permissions]` 与未知字段，写前自动备份至 `<dataDir>/backups/kimi/` 并原子写重读回滚，GET 仅返回 `hasApiKey` / `envKeys` 不回显明文；实现 `models.dev` 目录白名单解析与 `<dataDir>/models-dev-catalog.json` 缓存（15s 超时 + 16 MB 限制 + 损坏缓存自动回退）；（2）新增 `crates/dm-server/src/ccswitch.rs`，采用动态 `PRAGMA table_info` 列投影、确定性 `request_id = dora_bridge:<device>:<tool>:<model>:<day>`、`data_source = 'dora_bridge'` 独立命名空间、与 `ccs-ssh-sync` (`remote_sync`) 冲突默认暂停保护，以及独立 sidecar 账本 `<dataDir>/cc-switch-bridge-state.db` 实现重复桥接零冗余、先提交目标库再写账本、30 天归档记录绝不复活，且 `reset` 仅删除 `dora_bridge` 行不碰外部数据；（3）设置页新增「Kimi 与 CC Switch」集成面板，单元测试覆盖 TOML 保格式往返、损坏目录回退与 CC Switch 幂等/防复活/共存隔离。真实外部 `models.dev` 在线拉取和真实 `cc-switch.db` 现场联调可按需抽检。

**R5 实施记录（已验证）：**已完成同步扩展脱敏清单通道与独立只读 `RemoteNode`：（1）新增 `crates/dm-server/src/sync/manifest.rs`，在用量同步完成后独立执行 `<device>.mcp-skills.json` 脱敏清单交换（错误独立记录于 `peer-manifests.json`，绝不影响用量同步状态），自动抹除 URL query 秘密参数、CLI `--api-key`/`--token` 参数及全部 env/header/node token 值；提供 `GET /api/sync/manifests` 只读预览与 `POST /api/sync/manifests/apply`（必须 `confirm: true` 且补填本机秘密后经 R4 备份原子写入）；（2）新增 `crates/dm-server/src/remote_node.rs`，实现与主回环服务彻底解耦、默认关闭的独立只读 `RemoteNode`：使用 `ring::hmac::verify` 常量时间无长度泄漏校验 `X-Dora-Session-Token`、严格限制仅 GET 白名单（`/api/remote/health`、`/api/remote/sessions`、`/api/remote/sessions/preview`、`/api/remote/extensions`）、并发信号量限制（16）与代理响应体/超时上限，支持令牌轮换即时吊销旧令牌；前端同步设置页接入清单开关与 `RemoteNodePanel`，扩展页接入对端脱敏清单草稿导入。真实跨机 LAN/Tailscale 联调可按需实测，单测已覆盖脱敏零泄露、草稿确认、未授权 401、非 GET 405 与令牌轮换吊销。

**R4 实施记录（已验证）：**已完成源码核实的 9 工具 MCP 与 Skills 完整托管：（1）支持 Claude Code / Codex（`toml_edit` 保注释与未知段）/ Gemini CLI / Kimi Code / dsh / Oh My Pi / ZCode / Antigravity（拒绝 SSE）/ Cursor 全局配置以及已授权本地项目工作区（`.mcp.json` / `.cursor/mcp.json` / `.codex/config.toml`）；写前自动备份到 `<dataDir>/backups/extensions/`（保留最近 40 份）、原子写并重读校验、失败自动从备份回滚；编辑支持通过 `preserveEnvKeys` / `preserveHeaderKeys` 保留原有秘密且 GET 永不回显明文秘密；（2）实现真实 MCP JSON-RPC 2.0 探活（stdio 与 HTTP/SSE `initialize` → `notifications/initialized` → `tools/list`，仅从本地磁盘配置读取 spec，有界缓冲，超时强杀进程树并返回 `serverInfo`/`toolCount`/`latencyMs`，不泄露 env/header）；（3）实现 Skills 列表、`SKILL.md` 读取/编辑（保留自定义 frontmatter 键）、跨工具复制分发（拒绝符号链接，冲突显式报错，覆盖前备份）和确认删除，内置 `.system` 及点前缀目录只读保护；（4）升级前端扩展托管页并补齐 7 项核心后端单元/集成测试。

**R3 实施记录（已验证）：**已完成四项核心落地：（1）实现类型化 `AppRoute` 与 `SharedQueryScope`（`frontend/src/lib/routing.ts`），支持全部现代路由与旧 URL 兼容映射（`/mcp`→`/extensions`、`/skills`→`/extensions?section=skills`、`/tools`→`/extensions`、`/sync`→`/settings?section=sync`、`/usage`→洞察、`/sessions/:tool/:id`→独立会话详情），总览与洞察共享设备/工具/时间范围并持久化到 `localStorage`（无偏好默认 `system` + `today`），支持非秘密 URL 深链同步与一键「复制筛选链接」；（2）补齐全局命令面板（`Ctrl+K` / `⌘K`）、`zh-CN`/`en` 壳层中英文切换、Header 按设备与 8 工具状态弹层及一键重扫入口，并在状态弹层和设置页明确告知当前构建未接入在线自动更新渠道（不做模拟更新）；（3）彻底解除 `frontend/` 对旧版 `../web/` 和根 `package.json` 的构建耦合：将静态图标迁入 `frontend/public/`、样式迁入 `frontend/src/styles.css`、独立 `frontend/tailwind.config.cjs` 与本地 `tailwindcss`/`autoprefixer`/`postcss` 依赖，删除废弃桥接文件 `legacy-ui.d.ts` 与 `components/ui/select.tsx`；（4）新增 `frontend/src/lib/routing.test.ts` 路由与深链往返单测。宽窄屏实机浏览器视觉截图验收待后续手工/浏览器复核。

**R2 实施记录（已验证）：**已完成七源分页正文读取（补齐 ZCode 只读 SQLite `message`/`part` 适配与 Antigravity `brain/<id>/.system_generated/logs/transcript.jsonl` 适配，支持 `before` 游标向前分页与 `resumeCommand` 生成）、`session` + `sessionScope` 精确会话请求下钻（绕过日汇总直接按 `(session_id, session_scope)` 过滤并排除无关对端汇总）、独立会话详情路由 `/sessions/:tool/:id`（安全纯 React Markdown / 纯文本切换、页内搜索命中与跳转、右侧消息大纲、向前加载更早消息、工作区分组与筛选），以及带 `confirm: true`、正则校验、符号链接拒绝、`canonicalize()` 根越界防护、跨设备复制校验删除和 `session_index.jsonl`/`workspaces.json` 维护的 Kimi 安全写接口（`archive` / `unarchive` / `delete` / `delete-workspace`）。真实 Kimi/ZCode/Antigravity 生产目录的端到端人工操作可按需抽检，单测已覆盖核心路径与越界/符号链接拒绝场景。

**R1 实施记录（已验证）：**已将 `GET /api/quota` 收紧为纯只读（仅读内存或磁盘缓存，不触发外部联网或采样写盘），新增 `POST /api/quota/refresh` 显式刷新与 `GET /api/quota/consumption` 只读区间耗额接口；容量估算增加基于 `(algorithmVersion, sampleGeneration, usageRevision, pricing)` 的缓存；采样写盘错误不再静默丢弃而是经 `sampleError` 展示在额度页；命名 Kimi API Key 账号补齐离线磁盘缓存回退；观测历史批次记录 `algorithmVersion`、`scope` 与 `previousEndAt` 并在手动校准前结算有效上一段；洞察页摘要接入区间耗额展示（明确区分稳定窗口、0 消耗、跨重置、采样不足与无归属账号，点击直达额度页）。真实外部官方 API 在线凭据刷新仍视本机登录态而定。

**R0c 实施记录（已验证）：**已补齐 `PeerCoverage` 精度契约（区分 `complete` / `partial_requests` / `aggregate_only`，24h 滚动窗口不从日汇总伪造小时柱，缺失费用的未知模型工作区行标记 `hasUnknownCost` / `cost_estimated` 而不伪装为 0 元）；`PeerCache` 增加 `AtomicU64` 代次、`saved_at`/`peer_count` 与启动 `Summary::validate()` 损坏隔离，`sync_updated()` 同步失效 `UsageCache`；新增 v1–v7 兼容与坏密文/非法输入矩阵、`PeerCache` 损坏/连接隔离测试、传输取消与 WebDAV XXE/SSH 参数转义测试及混合精度集成测试，前端按 `coverage` 精准提示。真实远程 SSH 服务器尚未实机连测。

**R0b 实施记录（已加固修复）：**已补齐并修复以下闭环问题：（1）统一按 WSL 用户主目录（而非各工具子目录或裸发行版根）生成稳定的 `wsl:<distro>:<id>`，优先读取 `.doramonitor-rewrite/device-id` / `.doramonitor/device-id`，回退按 `(distro, user_home)` 哈希；（2）接入 `skipSyncedDistros` 来源级去重，对端已覆盖工具跳过 UNC 扫描而保留未覆盖工具，同步缓存发布后按需热重载 WSL 来源；（3）以 `DeviceSelection` 拆分 SQL 设备（`local`/`wsl:...`）与同步对端（`peer:...`），修复了此前单选 `peer` 返回 0、单选 `wsl` 不查 SQLite、单选 `local` 无法排除 WSL 及 `usage_daily_legacy` 列缺失风险，同时让 `/api/usage/meta.devices` 包含历史离线 WSL 记录；（4）修复 `sanitize_hidden_tools` 支持多冒号 `wsl:...:<tool>` / `peer:...:<tool>` 键，对齐本机/WSL/peer 在默认隐藏与显式 `?tool=` 覆盖上的一致语义，前端同步提供 `skipSyncedDistros` 与多设备工具可见性切换，并把新版检查接入 `.github/workflows/ci.yml`。真实 WSL 发行版环境尚未现场实测。

**R0a 实施记录（已提交 `1686e4d4da`）：**已对照旧版 `HomePage.jsx` 的排行/趋势独立布局、`ProviderAreaChart.jsx` 的胶囊图例与「非堆叠」命名。工具曲线使用品牌色，模型曲线使用交替的 fallback 色；总览移除「限制」，图表按容器约束高度，排行与图表独立撑高，导航增加选中边界并允许窄屏换行。已用 Orca 实测多工具、多模型、7d/14d、窄屏和空区间；模型颜色与截图中红线已分离。另修复并测试空 `quotaSamples` 不被解析为默认 0% 样本的问题。

## 9. R4 · MCP / Skills 托管

### 9.1 适配器与写入

先盘点真实支持矩阵，不沿用设计稿中未经源码验证的「9 工具全部可写」。

```text
ExtensionSpec {id, transport, target, args, envKeys, headerKeys, enabled}
        ↓
JSON / toml_edit Adapter + Global / Project Scope
        ↓
预检 → 备份 → 原子写 → 重读校验 → 失败恢复
```

- `GET /api/extensions` 扩展为规范、来源、作用域、启用状态与能力；秘密只返回键名或占位。
- 新增/编辑/启用/删除走统一操作命令；未提交新秘密时保留旧值；未知 JSON 字段、TOML 注释和未知段不丢失。
- 备份按 dataDir/时间/工具/文件组织并限制保留；写入失败不留下半文件。
- 项目级配置仅针对明确、已授权的工作区；拒绝 peer 提供的路径、符号链接逃逸和任意绝对目标。

### 9.2 探活

实现 stdio `initialize`→`notifications/initialized`→`tools/list`，HTTP/SSE 对应握手；有界 stdout/stderr，超时后 kill 整个进程树，返回耗时、serverInfo、toolCount 和错误，不暴露 env/header 值。网络目标按用户明确配置执行，不能把对端清单直接当命令运行。

### 9.3 Skills

支持查看/编辑 `SKILL.md`、frontmatter 保留、新建、删除、跨工具复制/启用。只操作允许的 Skill 目录；不执行 Skill 内容；`.system` 等内置项只读。编辑/分发均先备份，冲突和非法 ID 明确报错。

**出口条件**：JSON/TOML 保格式往返、项目级隔离、秘密不回显、原子恢复、真实 MCP 握手、Skills 分发与删除测试通过。不能只验证 HTTP 200 或文件存在。

## 10. R5 · 同步扩展通道与跨端只读互访

### 10.1 清单通道

复用 SyncService 的传输端点，但使用独立文件、schema、版本和错误状态：

- `<device>.mcp-skills.json` 只含规范、应用矩阵、Skill 元数据和脱敏占位；没有 token、正文、真实 env/header 值。
- 写失败不影响已成功的用量同步，也不能把清单失败显示成用量失败。
- 对端清单只能预览和生成本地操作草稿；用户确认、补填秘密并再次预检后，才能由 R4 写入本机。

### 10.2 RemoteNode

- 与共享摘要解耦：独立端口、生命周期、启用状态、配对包、token 轮换、方法白名单。
- 默认关闭；启用 `allowRemoteRead` 后只开放会话预览/索引和扩展只读数据；不默认开放任何远程写。
- 使用常量时间 token 比较、请求体和超时上限、连接并发限制、来源地址约束；日志不记录 token。
- 会话 ID 仍需来源验证；跨端查看走明确的 peer 参数，不把远端路径直接映射到本机文件系统。

**出口条件**：断连/错 token/超限/撤销权限正确；远端数据不会在本机自动执行；清单应用先备份且秘密需本机补填。

## 11. R6 · Kimi 配置、模型目录与 CC Switch

### Kimi 配置

使用 `toml_edit` 仅修改 `[providers.*]`、`[models.*]`、`default_model`、`[secondary_model]`；保留 hooks/permissions/未知字段。提供读掩码、编辑预览、备份、原子写、失败恢复。内置价目表不等于模型目录：另实现旧版 models.dev provider/model 目录读取与导入，网络更新有超时、大小和 schema 校验，不执行目录内容。

### CC Switch 桥接

建立独立 sidecar 账本：`request_id = dora_bridge:<device>:<tool>:<model>:<day>`；仅处理已提交的新水位。保留 `data_source='dora_bridge'`、`ccs-ssh-sync` 共存与 30 天归档防复活。速度和 TTFT 使用源计时标记，不把缺失估算伪装为实测。

**出口条件**：Kimi 真实配置往返不丢字段/秘密；目录损坏可回退；重复桥接不重复计数，外部修改和归档记录不被复活。

## 12. R7 · 运维、性能、CI 与正式发布

1. **CLI**：后台启动/健康识别、status、stop、sync、ccswitch、tools；保持 `usage` 离线只读，不获取写锁。
2. **桌面**：单实例、托盘、关闭生命周期已保留；补开机自启、应用标识、安装/卸载、WebView2 运行时检查、签名与升级回滚。不将 Windows x64 打包成功等同跨平台验收。
3. **性能**：Schema v7 无金额日桶、Schema v8 按文件增量入库（`dm-store/src/delta.rs`）、原生目录监听（`dm-server/src/watcher.rs`）与 `UsageCache` 主体已在 `5b0e974` 落地；R7 性能收口聚焦清理旧 `scan_state`/`scan_files` 过渡残留，并重跑 `rewrite-benchmark.cjs` 复测多设备、额度与会话负载下的查询延迟和空闲 RSS。
4. **测试分层**：纯函数/协议测试；SQLite/文件系统集成测试；两个真实服务实例；真实外部配置与受控 MCP/SSH；Orca Web 和 Tauri WebView 冒烟；隔离全新安装和升级恢复。
5. **发布门槛**：锁定依赖、Rust fmt/clippy/test、TS build、旧版回归、Node 对账、无秘密扫描、产物校验；Windows/macOS/Linux 目标构建按平台实际运行。
6. **切换 main**：记录新版支持范围与接受差异，更新默认构建/CI/安装/文档；预发布→升级恢复→回退演练后才正式发布。没有证据的能力在 UI 和文档中明确标为未支持。

## 13. 验收清单与风险门槛

### 每次功能提交必须提供

- 对应源码/协议/页面；最小相关测试；构建产物变化；受影响的既有回归；明确未验证的真实外部条件。
- 新 API 的输入校验、错误码、取消/超时、数据精度、秘密处理与调用方。
- 对端/外部内容的边界：不能执行、不能写任意路径、不能绕过本机确认。
- 只在行为完成且验证后更新文档的「已实现」标记，不用计划勾选代替验收。

### 必须暂停发布的情形

- 本机/对端同一区间合计无法解释，或日汇总被当作精确请求趋势。
- 任意路径、会话正文、凭据、未脱敏设置、可执行的对端命令越权。
- 同步失败删除有效缓存，同名异 ID 覆盖，损坏摘要影响本机用量。
- 写入 JSON/TOML 丢未知字段、没有备份、原子替换失败或无法恢复。
- 真实账号官方额度未验证却显示为成功；对端会话/远程访问没有鉴权。
- 安装包只生成但未验证启动、升级和回退；旧版数据目录仍是新版运行依赖。

## 14. 推荐提交切分

| 提交 | 内容 | 独立验证 |
| --- | --- | --- |
| R0a | 图表、颜色、图例、布局和菜单 | 九项截图对应场景、宽窄屏、深浅主题 |
| R0b | WSL 来源设备化、去重与筛选 | Windows/WSL/peer 多选、隐藏工具、身份和重复计数 |
| R0c-a | 对端查询精度与 generation | legacy fixture、混合设备汇总/趋势/工作区一致性 |
| R0c-b | 传输/取消/缓存原子性 | Local/WebDAV/SSH、离线、冲突、重启 |
| R1a | 额度读/写解耦和持久化错误 | 只读无网络、采样失败、账号隔离 |
| R1b | 区间耗额和历史续算 | 跨重置/缺口/覆盖率及 UI |
| R2a | 会话路由、列表和分页详情 | 七源、深链、正文边界 |
| R2b | Kimi 写操作 | 归档恢复/删除/路径拒绝 |
| R3 | 路由/共享筛选/Web 布局 | 深链、偏好、宽窄屏与交互 |
| R4 | MCP/Skills 写入与探活 | 保格式、备份、握手、分发 |
| R5 | 清单与 RemoteNode | 脱敏、配对、只读、撤销权限 |
| R6 | Kimi 配置/目录/CC Switch | 真实配置与幂等对账 |
| R7 | 运维/性能/CI/发布 | 三平台、安装、升级、回退 |

本方案优先解决**正确性和用户可检查的功能闭环**，而不是以文件数量、页面数量或 API 数量作为迁移完成度。
