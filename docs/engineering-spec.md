# TokenPulse 项目工程与设计规范

> **基线版本**：`v2.8.20`（含多模型深度审计、性能/内存/包体优化，以及三轮前端 UI 布局、显示与设计规范定稿）  
> **规范强制等级**：本文档使用 **MUST / MUST NOT**（强制红线，CI 或代码审查阻断）、**SHOULD / SHOULD NOT**（默认遵循，偏离需说明理由）、**MAY**（可选建议）。

---

## 1. 总体架构与模块边界规范

### 1.1 Crate 依赖方向（严格单向 DAG）

```text
dm-core (纯领域模型、计价引擎、模型匹配；零 I/O、零 DB、零异步)
  ├── dm-collect (8 工具只读采集器、增量扫描、游标；仅允许只读打开第三方工具 DB)
  └── dm-store   (TokenPulse SQLite WAL 账本、增量聚合、会话索引、Migration)
        └── dm-server (本地 HTTP/SSE 服务、额度、扩展管理、RemoteNode、SSH 运维、自动更新)
              ├── dm-cli    (轻量 CLI 壳：tokenpulse-cli)
              └── src-tauri (轻量桌面壳：托盘、单实例、窗口状态、自启动)
```

- **MUST**：保持 `dm-core` 零 I/O、零异步、零数据库依赖。
- **MUST**：`dm-cli` 与 `src-tauri` 仅作为薄入口层，禁止把业务逻辑（采集、计价、同步、SSH 编排、升级策略）下沉到 CLI 或 Tauri 壳中。
- **MUST NOT**：在 `dm-server` 中新增直接 `rusqlite` 数据库操作。所有 TokenPulse 自有 SQLite 访问必须收口到 `dm-store`；外部工具只读 DB（如 ZCode / Antigravity / CC-Switch）必须复用统一的只读安全封装（见 §5.1）。

### 1.2 单文件体量与模块化红线

本次审查发现多个巨石文件已导致 `#[allow(clippy::too_many_lines)]` 泛滥（24 处）与前端单组件超 40 个 `useState`：

| 层次 | 软上限 | 强制拆分阈值 | 现有超标重点文件 |
| --- | --- | --- | --- |
| Rust `.rs` 文件 | `<= 600` 行 | `> 900` 行需拆分 | `remote_provision.rs` (3,251)、`quota/mod.rs` (2,958)、`sync/summary.rs` (2,096)、`remote_node.rs` (1,850)、`usage_query.rs` (1,699)、`dm-store/lib.rs` (1,587) |
| 前端 `.tsx` 页面/面板 | `<= 500` 行 | `> 800` 行需拆分 | `ExtensionsPage.tsx` (2,940)、`QuotaPage.tsx` (2,680)、`RemoteNodePanel.tsx` (2,677)、`SettingsPage.tsx` (1,519)、`InsightsPage.tsx` (1,361)、`SessionsPage.tsx` (1,180) |

- **MUST NOT**：在新增或重构代码中继续添加 `#[allow(clippy::too_many_lines)]` 或 `#[allow(clippy::too_many_arguments)]`（超过 6 个参数应封装为请求/选项结构体）。
- **SHOULD**：后端大模块按 `types.rs` / `service.rs` / `transport.rs` / `handlers.rs` / `tests.rs` 拆分；前端大页面按领域子目录（如 `pages/quota/`、`components/remote/`）拆分展示组件、弹窗与纯函数逻辑。

---

## 2. Rust 后端、跨平台与并发规范

### 2.1 编译器与 Lint 红线

- **MUST**：全工作空间保持 Rust `edition = "2024"`、`rust-version = "1.85"`，所有 crate 继承 `[lints] workspace = true`（`unsafe_code = "warn"`、`clippy::all = "warn"`、`clippy::pedantic = "warn"`）。
- **MUST**：CI 与本地提交前必须通过 `cargo fmt --all --check` 与 `cargo clippy --workspace --all-targets --locked -- -D warnings`。
- **MUST**：新增 lint 豁免优先使用 Rust 1.81+ 的 `#[expect(lint, reason = "...")]` 而非裸 `#[allow(...)]`；每个 `unsafe` 块/实现正上方必须有 `// SAFETY:` 逐条说明前置不变量。
- **MUST NOT**：在非测试代码中使用 `.unwrap()`（现有违规：`crates/dm-server/src/http_download.rs:682`）；`.expect("invariant")` 仅允许用于编译期可证恒成立的静态不变量（如 `LazyLock<Regex>`、内置静态资产）。
- **MUST NOT**：对外部或运行时字符串使用 unchecked 字节切片 `[..N]`（现有风险：`crates/dm-server/src/updater.rs:718-719`），一律使用 `.get(..N).unwrap_or(...)` 或按字符截断。

### 2.2 跨平台（Windows / Linux / macOS）纪律

- **MUST**：Windows 下所有 `std::process::Command` 与 `tokio::process::Command` 子进程调用**必须**设置 `CREATE_NO_WINDOW`（`0x0800_0000`），避免桌面端闪现黑色控制台窗口。
  - **MUST** 抽离统一辅助函数（如 `apply_no_window(&mut cmd)`），消除当前 3 种混用写法，并立即修复遗漏点 `crates/dm-server/src/extensions/health.rs:108-116`（`taskkill` 未设 `CREATE_NO_WINDOW`）。
  - **特例说明**：Windows 静默自动更新器启动 PowerShell 需用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`，**严禁**叠加 `DETACHED_PROCESS`（会导致 PowerShell 无输出直接 exit 0）。
- **MUST**：统一条件编译写法（`#[cfg(windows)]` / `#[cfg(target_os = "linux")]` / `#[cfg(target_os = "macos")]`），在声明处精准门控 import 与函数。
- **MUST NOT**：使用伪调用来压制跨平台警告（如 `src-tauri/src/autostart.rs:115` 的 `_keep_pathbuf`、`http_download.rs:207` 的 `let _ = has_env_proxy();`）。
- **MUST**：任何涉及 `#[cfg]` 分支的改动，必须在 GitHub Actions 的 `ubuntu-latest` / `windows-latest` / `macos-latest` 三平台 CI 全绿后方可发版。

### 2.3 并发、锁与 SQLite 持久化规范

- **MUST NOT**：跨 `.await` 点持有 `std::sync::Mutex` 或 `std::sync::RwLock`。
- **MUST NOT**：用同一把 `tokio::sync::Mutex` 同时保护「慢速网络 I/O」与「快速只读缓存」。
  - 正确模式：使用 `fetch_gate: tokio::sync::Mutex<()>` 串行化外部拉取 + `cache: std::sync::RwLock<Snapshot>` 供只读接口零等待读取（修复 `crates/dm-server/src/quota/mod.rs:200,238-302` 拉取额度时阻塞 `GET /api/quota` 达 10–30 秒的问题）。
- **MUST**：在 `async fn` 路由处理器或异步任务中执行同步磁盘/SQLite 操作（特别是 `AppSettings::load_from_dir` / `update_in_dir`、外部 `rusqlite` 查询）时，必须通过 `tokio::task::spawn_blocking` 卸载到阻塞线程池。
- **MUST**：所有 SQLite 连接（含外部库如 `cc-switch.db` 与 `cc-switch-bridge-state.db`）打开后必须配置 `busy_timeout(Duration::from_secs(5))`；自管写库必须开启 `WAL` + `foreign_keys = ON` + 事务性 `user_version` 迁移；TokenPulse 自有账本统一限制页缓存与读连接池上限（Writer `-8192` / Reader `-4096` / `READER_POOL_CAPACITY = 2`，总页缓存约 16 MiB），会话列表查询必须先分页再关联详情。
- **MUST**：远端摘要内容哈希（`Summary::content_hash()`）仅包含确定性字段（排除每次随机化的 AES-GCM 密文）；所有内存/磁盘缓存（`UsageCache`、`extensions/cache.rs`、前端 `QuotaPage` 缓存）必须有明确容量上限，文本采集器强制单行 16 MiB 防 OOM 守卫。
- **MUST**：所有后台长驻或耗时 `tokio::spawn` 任务（含自动更新下载、SSH 部署、WSL 升级）必须接收从 `LocalServer` 派生的 `CancellationToken`，在服务关闭时可取消并收尾。

---

## 3. 安全、凭据与 HTTP API 契约规范

### 3.1 凭据与秘密零泄露红线

- **MUST NOT**：对包含密钥、令牌、密码、私钥口令或 API Key 的任何结构体派生 `#[derive(Debug)]`（必须手写脱敏 `fmt::Debug`，隐藏敏感字段为 `"[REDACTED]"`）。
  - 现存待修复：`ProvisionRequest`、`InstallSshKeyRequest`、`AppSettings`、`AppSettingsPatch`。
- **MUST**：SSH 临时密码与加密私钥口令仅允许通过 `AskPassGuard` 进程环境变量（`TOKENPULSE_ASKPASS_SECRET`）传入子进程，绝不写入配置文件、命令行参数、日志或响应体；前端提交、完成或关闭弹窗时必须立即清空内存态字符串。`AskPassGuard` 释放时应清零内存中的 secret。
- **MUST**：对用户配置的外部文件路径与目录，必须校验无控制字符、校验 symlink 风险；`ensure_within_root` 在目标及其父目录均不存在时，**MUST** 向上回溯至最近存在的祖先目录并验证 `starts_with(root_canon)`（修复 `crates/dm-server/src/extensions/mod.rs:219` 提前返回 `Ok(())` 的边界漏洞）。
- **MUST**：所有转发给远端节点的 HTTP 查询参数必须使用 `reqwest::Url::query_pairs_mut()` 或标准 percent-encoding，**严禁**手工 `format!("accountKey={a}")` 拼接（修复 `crates/dm-server/src/quota/mod.rs:2229-2254` 参数注入风险）。
- **MUST**：SSH 目标参数（`host`/`user`/`identityFile`）必须在**所有写入与执行入口**（`peers_put`、`provision_post`、`install_ssh_key_post`）即时调用 `validate_ssh_target`，禁止写入非法配置后在后台静默失败。

### 3.2 HTTP API 统一契约

- **MUST**：本地服务默认仅绑定 `127.0.0.1`，所有请求强制校验回环 `Host`（防 DNS 重绑定），所有非 GET/HEAD/OPTIONS 请求强制校验同源 `Origin`（防 CSRF），所有 `/api/*` 响应头携带 `Cache-Control: no-store`。
- **MUST**：只读模式（`DORAMONITOR_REWRITE_LEGACY_DB` / `is_legacy()`）必须下沉为**统一 Axum 写保护中间件**，默认拒绝所有 `POST/PUT/PATCH/DELETE` 并返回 `403 { "error": "read_only" }`，仅显式白名单放行生命周期路由（如 `POST /api/admin/shutdown`），杜绝个别写路由漏检（修复 `POST /api/extensions/mcp/health` 漏检风险）。
- **MUST**：所有错误响应（含中间件 `421`/`403`）统一返回 JSON 结构：
  ```json
  { "error": "snake_case_error_code", "message": "面向用户的中文说明（可选）" }
  ```
  - **MUST NOT**：在 HTTP 错误响应中直接透传原始 `anyhow::Error` 字符串、本机绝对路径或带 ANSI 颜色转义码（如 `[31;1m`）的终端输出；所有外部命令 stderr 展示前必须先剥离 ANSI CSI 转义序列。
- **MUST**：语义一致的 HTTP 动词与状态码：
  - `GET`：严格无副作用只读（不发起外部写、不修改本机配置）。
  - `PUT`：幂等全量替换配置/列表（`/api/settings/*`、`/api/remote-node/peers` 等）。
  - `POST`：触发动作、任务或 RPC（刷新、同步、部署、升级、归档、删除）。
  - 业务失败原则上使用 `4xx/5xx`（仅轮询任务状态对象允许 `200` 携带 `running`/`ok`/`error` 状态机）。
- **MUST**：`RemoteNode` 端点契约必须与文档/健康检查文案完全一致。当前已白名单放行 `POST /api/remote/quota/config`，因此 `/api/remote/health` 与 `docs/api.md`/`docs/privacy.md`/`docs/sync.md` 必须明确区分「数据采集只读」与「受控远端额度配置写入」，且该路由必须显式校验 `!state.usage.is_legacy()`。

---

## 4. 前端 UI、设计系统与交互规范

### 4.1 主题、配色、全局表面质感与样式单源规范

- **MUST**：`frontend/src/styles.css` 为唯一全局样式入口，严禁另建重复入口文件；布局样式按页面拆分并归口在同级样式文件（如 `frontend/src/pages/usageLayout.css`）。
- **MUST**：持久结构底色最多两层。L0 使用冷灰画布 `--background`，侧栏仅以细线区隔。L1 使用比画布更亮的 `.tp-well`，亮色为净白，暗色为深灰，边缘统一采用 `--well-ring`。画布禁用纹理和大面积渐变；仅额度页账号卡允许在单一 `.tp-well` 内通过 `--glow-a` 叠加极淡工具色左上微光与 `30×30px` 工具色浅底图标底座。
- **MUST NOT**：禁止在 `.tp-well` 内套用第二个 well、带边框的 `bg-card` 或 `bg-secondary/*` 分组。内部列表用透明行、留白和分割线组织。具有独立操作的业务模块拆成同级 L1。仅浮层使用 `--shadow-panel`。
- **MUST（按内容定尺寸与响应式容器纪律）**：
  - 所有账号/消费/概况网格容器**必须**使用 `items-start` 并由内容自然定高，**严禁**使用 `items-stretch` + `h-full` + `flex-1 justify-evenly` 强行拉齐不同内容高度的卡片；
  - 优先采用 CSS Container Queries（如 `usage` / `sum` / `quota` / `accounts` / `qcard` / `acard` / `qdetail` / `tl`）按自身容器宽度排布列数，区间条件**必须**严格互斥（如 `(520px <= width < 900px)` 与 `(min-width: 900px)`），避免 Tailwind 任意变体排序覆盖；
  - **严禁**按卡片数余数（`total % 3`）添加 `col-span-*` 强行拉宽单张卡片；不足一行的留白应自然留空或使用同级 `.tp-well` 补位卡（如 `QuotaIdleTile`）清晰说明无消耗账号；列表类容器在工具/项数较少时统一采用 `auto-fill`（避免 `auto-fit` 在少量条目下无限拉宽留白）。
- **MUST**：间距以 4px 为基准。主区左右留白 20–24px，模块间距与内边距各 16px，紧凑条形内边距 12px，控件间距 8px。表面圆角 12px、控件 8px、徽章及轨道 4–6px。
- **MUST**：表格直接置于单一 L1 内，粘滞表头及首列交叉处使用不透明 `--table-head` 与细底线，正文固定列使用 `--well`。舒适行高 38–40px，紧凑行高 30–32px。数值列使用 `text-right num`。微型轨道允许使用 `--well-sub`，分段控件使用 `--segment-track` 和 `--segment-thumb`。
- **MUST**：所有新增主题变量必须成对定义在 `:root` 与 `:root.light`，并登记到 [design-colors.md](./design-colors.md)。
- **MUST**：严格维护深/浅色主题类名同步——`useTheme()` 切换主题时必须同时维护 `.light` 与 `.dark`，确保所有深色样式与混合透明度变量真正生效。
- **MUST NOT**：在组件 TSX 中手写 Tailwind 原始调色板类（如 `text-orange-700`、`bg-amber-500/15`、`bg-gray-100`）或硬编码业务 Hex 颜色。所有语义色、工具色、图表色、会员等级徽章色必须定义在 `styles.css` 的 CSS Custom Properties 中，并同步登记到 [design-colors.md](./design-colors.md)。

### 4.2 强制组件原语（零原生丑控件）

按钮、输入框与筛选触发器共用 `Button` / `Input` / `FilterTrigger` / `SettingRow`。行内操作与紧凑表格控件用 `sm`（`24px`）/`md`（`28px`），表单输入框与主提交按钮用 `lg`（`32px`）。桌面工具栏保持单行，筛选器在 104–168px 间伸缩，次要操作可收纳至更多菜单。设置页（`/settings`）采用 **`max-w-[1120px]`** 居中基线（导航条、反馈条与表单区边线一致），额度页配置区（`#quota-config`）采用全宽容器并在 `@container qconfig >= 1080px` 下自动分左右双栏（左 44% 官方额度采集开关、右 56% Kimi 账号与密钥），行间采用 `divide-y` 与 `SettingRow`，严禁各面板各自手写 `INPUT`/`BUTTON` 与嵌套底色开关盒。多选项使用方形勾选标记，全选放在首行。单选项仅在右侧标出当前值。选项高 28–30px，计数右对齐。

为杜绝 Windows WebView2 下系统原生控件与桌面工作台视觉割裂（如原生 `<select>` 弹出黑条直角菜单），全项目强制执行：

| 控件类别 | 禁止使用（MUST NOT） | 必须使用（MUST） | 规则说明 |
| --- | --- | --- | --- |
| 单选下拉 | 原生 `<select>`、`NativeSelect` | `SingleSelect`（`FilterDropdown.tsx`） | 保持暗/亮主题弹层一致 |
| 多选筛选 | 手写下拉 / 原生控件 | `FilterDropdown`（计数右对齐，无括号拼接） | 选项高 `28–30px` |
| 布尔开关 | 原生 `<input type="checkbox">` / `<input type="radio">` | `Switch`（`components/Switch.tsx`） | 禁用系统默认选框 |
| 分段切换 | 手写按钮条（背景/边框不统一） | `SegmentedTabs`（`SegmentedControl.tsx`） | 凹槽 `--segment-track` + `--segment-thumb` |
| 弹窗 / 确认框 | `window.confirm/alert/prompt`；无 `role="dialog"` 手写浮层；原始 `bg-black/*` 遮罩 | 统一复用 `Modal`（`frontend/src/components/Modal.tsx`，`createPortal` + 栈式 `inert` 背景隔离 + Tab 焦点闭环与恢复 + 顶层 `Escape` 独占 + `onMouseDown` 防拖选误关 + `max-h-[90dvh] overflow-y-auto overscroll-contain` + 语义遮罩 `--overlay-scrim`） | 全站 13 处业务/确认/详情弹窗与命令面板均已统一收敛，全局快捷键由 `hasOpenModal()` 自动让位 |
| 富信息悬停提示 | 原生 `title="..."` 承载多行、路径、时间戳或完整模型名 | `HoverCard`（Portal + `aria-describedby` + 视口防裁切 + 内部可滚动不误关）；原生 `title=` 仅限简短单行补充说明 | 完整账号、采样明细与完整套餐名收纳至 `HoverCard` |

### 4.3 排版、数值、动效与无障碍

- **SHOULD**：严格遵循预定义字阶与对比度分层——标准 KPI 大数字使用 `.t-display`（`24px` 半粗 `-0.02em`），统一「用量」页概况主总量使用 `32px`（`-0.03em`），摘要次级指标使用 `.t-metric`（`15px/20px` 半粗），额度卡剩余百分比使用 `.t-quota-value`（`15px/20px` 半粗 `-0.01em`，窄卡 `<360px` 为 `14px/18px`，`%` 单位 `11px` 弱化基线对齐），摘要重数值使用 `.t-strong`，标题使用 `.t-label`，正文使用 `.t-body`，说明/时间戳使用 `.t-caption` / `.t-micro`。
- **MUST**：卡片克制留白——次要元信息（完整账号、精确日期时刻、未定价明细、完整路径、跨重置计数、完整套餐名）优先收拢至 `HoverCard`，不在卡片内部平铺冗长提示条。
- **MUST**：所有动态数值、费用、Token、百分比、耗时、时间戳、计数器必须添加 `.num`（`font-variant-numeric: tabular-nums`），避免实时刷新抖动。
- **MUST**：加载/刷新旋转图标统一使用 `.icon-spin`（遵循 `prefers-reduced-motion`），禁止使用 Tailwind `animate-spin`；禁止使用 `transition-all` / `transition: all`，必须显式列出合成层友好属性，并为按钮/开关/分段控件提供 `touch-manipulation` 与轻触按压反馈；同时在 `styles.css` 中提供 `prefers-reduced-transparency` 与 `prefers-contrast` 降级样式。
- **MUST**：全站强制键盘无障碍——双壳顶部提供「跳至主内容」跳过链接（`<main id="main-content" tabIndex={-1}>`），激活导航标记 `aria-current="page"`，排序表头标记 `aria-sort`，禁止无 `focus-visible:ring-*` 替代的裸 `outline-none`，可点击表格行/卡片必须支持键盘触发，破坏性操作（清理工作区、清除密钥、删除账号/扩展/快照）必须经 `Modal` 二次确认。
- **MUST**：页面级 `sticky` 操作条/反馈条（含右侧吸顶时间线侧栏与会话大纲）必须同时适配双壳布局：`sticky top-14 [.shell-sidebar_&]:top-0`。
- **MUST**：所有错误横幅声明 `role="alert"`，异步复制/状态提示声明 `aria-live="polite"`，所有折叠按钮声明 `aria-expanded`，主区块加载态使用 `.skeleton` 骨架屏而非纯文本；技术字段（路径/URL/主机/标识符）关闭 `spellCheck`，非认证字段使用 `autoComplete="off"`，省略号统一使用 `…`。

### 4.4 前台可见性门控、跨页持久化与数据格式

- **MUST**：所有瞬态提示动画（如新请求高亮淡出）与周期性前端 `setInterval` 轮询必须检查 `!document.hidden`（瞬态动画还需 `document.hasFocus()`），并在 `visibilitychange`/`focus` 时恢复或立刻补刷。
- **MUST**：长耗时任务（软件更新、远端部署/一键升级、同步）的进度状态必须保存在模块级 store 并由后端状态接口水合，确保用户切换路由再切回后进度不丢失；未打开的模态框禁止在应用启动时挂载副作用轮询。
- **MUST**：所有日期时间、相对时间、字节数、货币、TTFT/速度与 Token 格式化统一收口至 `frontend/src/lib/format.ts`；版本号由根 `Cargo.toml` 经 `vite.config.ts` 单一注入，**严禁**硬编码版本号兜底。
- **MUST**：`localStorage` 键名统一前缀（`tp_*` 并平滑兼容读取旧 `dm_*`），通过单一 helper 读写同一键，禁止两处代码对同一个键定义相反默认值。
- **MUST**：所有外部链接统一封装 `<ExternalLink>`（`rel="noopener noreferrer"` + Tauri 下调用 `desktopOpenExternal`，覆盖键盘回车与左键点击）。
- **SHOULD**：保持 `useI18n()` 与 `format.ts` 语言口径一致，新增页面文案按现有简体中文主规范编写。

### 4.5 核心业务卡片、热力图与多视口布局规范（第四轮定稿）

1. **官方额度消耗卡（统一用量页 `/usage`，兼容 `/` 规范跳转）**：
   - 统一采用样式 B 四列对齐栅格（`@container usage`: `< 520px` 1 列、`520–899px` 2 列、`>= 900px` 4 列，`items-start`）；未排满行且存在无消耗账号（`activeGroups.length % 4 !== 0`）时，用同级 `QuotaIdleTile` 补位说明无消耗账号与展开入口；区间内使用过的已验证账号（含已切换历史账号）均完整展示。
   - 卡片内采用 `@container qcard` 与三列紧凑窗口行（`[窗口名] [4px 线性条] [右对齐百分比]`，`<= 220px` 时自动折为两行且多设备缩写为 `N 端`）；同窗口族（`5h` / `weekly` / `other`）按 **50% 步进**拉齐量程；超过 `100%` 时在 `100%` 处画 `1px` 基准刻度并将超出段着 `--warning`；**严禁在消耗卡片或 HoverCard 中展示「跨重置」标记或「累计」前缀**；无采样窗口显示 `2px` 虚线引导轨与 `无采样 / 采样不足` 文案，避免被误读为 `0%`。
2. **统一「用量」页（`/usage`，合并原总览 `/` 与洞察 `/usage`）**：
   - 导航统一收敛为 **用量 / 额度 / 会话 / 扩展中心 / 设置**（`Ctrl+1` 用量、`Ctrl+2` 额度、`Ctrl+3` 会话、`Ctrl+4` 扩展中心、`Ctrl+,` 设置）；`/` 自动兼容解析并经 `history.replaceState` 规范至 `/usage`（保留全部筛选参数）。
   - 页头 `<h1>用量</h1>` + `ⓘ` 覆盖率/多设备口径 `HoverCard`；吸顶筛选栏（`sticky top-14 [.shell-sidebar_&]:top-0`）左侧为 4 预设 `SegmentedTabs`（今天 / 24h / 7 天 / 30 天）+ `RangePicker`（承载近 14 天 / 全部 / 自定义），中间为工具/设备/工作区/模型下拉（`usage < 1100px` 将工作区与模型收进「更多筛选」浮层），右侧为清除/立即同步/复制链接。
   - **用量概况 + 近 90 天活动热力图**：在单一 `.tp-well` 内于 `usage >= 760px` 保持左弹性「用量概况」+ 右固定 `336px`（`usage >= 1280px` 为 `368px`）「活动热力图」同排；左侧 `32px` 主数值 + `▲/▼` 环比胶囊 + 每小时 / 日均值，`sum >= 760px` 时与 4 等分 `.t-metric`（`15px`）次级指标同行底线对齐（各配 `HoverCard` 明细，`sum < 460px` 切 `2×2`）；**不再展示 Token 构成横条**（读写构成收拢进「缓存命中」`HoverCard`）；底部「各工具贡献」台账以 `margin-top: auto` 贴底，与右侧热力图页脚共用底线，`sum >= 640px` 为对齐列、更窄时折叠为两行摘要，超过 5 行折叠长尾；右侧近 90 天热力图（由 `/api/usage/query?range=90d&view=daily` 轻量投影供数）保持周一优先、防碰撞月份轴、全 90 天统一品牌蓝连续色阶（带退化分布保护，今天与选中单日以正交轮廓表达）与 3 项底栏统计。
   - **筛选快照与滚动流畅度**：吸顶筛选栏与顶栏/标题栏使用不透明实色（禁用常驻 `backdrop-blur-md`）；切换工具/工作区/时间时区分 `requestedScope` 与 `displayedScope`，保留旧快照并由主结果合批提交辅助结果，超过 `150ms` 才在筛选栏底边展示 `2px` 细进度条（禁止整页变暗或卸载图表骨架闪烁）；`SegmentedTabs` 滑块、趋势图同构插值/跨粒度淡化、占比条 `scaleX` 与 Hero 轻落位均遵循 `prefers-reduced-motion`；滚动期间通过 `scrollHoverGuard` 抑制热力图、趋势图与 `HoverCard` 指针重绘，默认 20 条请求日志随主页面自然滚动。
   - **趋势 + 单一排行、四联明细表与次要分析**：趋势图（`[按工具 | 按模型]` + `[柱 | 线]`）与右侧单一贡献排行联动去重；下方 `InsightTables` 提供四联标签 `[请求日志 | 模型 | 工具 | 按天]`，表头内置可移除下钻标签、行距密度切换与按当前标签导出 CSV；底部工作区切片与高频工具调用分布宽屏并排 `items-start`。
3. **额度页 `/quota`（全设备直呈、等高 2/4 单位网格、历史切换卡留主网格、4px 进度条与设备微标）**：
   - 顶部栏不设设备筛选切换，直接呈现全部可见设备的官方额度（同账号跨设备自动合并，代表卡按「实时优先 → 最新 `fetchedAt` → 本机」选取）。
   - 外层 `@container quota >= 920px` 拆为左独立账号区（`[container:accounts/inline-size]`）+ 右吸顶 `clamp(300px, 28%, 340px)` `QuotaResetTimeline`；账号区由 `planQuotaGrid(cards, units)` 统一按 2/4 单位编排（`accounts` 4 档互斥单位：`<600: 2`、`600–1179: 4`、`1180–1759: 6`、`>=1760: 8`，`grid-auto-flow: row dense`）：标准 2 窗卡占 2 单位，Antigravity 4 窗卡占 4 单位（`acard >= 640px` 时单行 4 列横排，高度与普通卡齐平）；**历史切换账号卡保留在主网格中**（头部第 2 行右侧放「隐藏 / 移除」轻量按钮），尾行空余 ≥2 单位时由同级 `.tp-well` 补位卡承接。
   - **账号卡**：`30×30px`（`rounded-[8px]`）工具色浅底图标底座内居中渲染 `20px` 纯透明 SVG 图标（消除自带白底方框造成的「框套框」）+ `13px` 标题 + 左上角 `--glow-a` 微光 + 右上角状态胶囊与 `24×24px` 轻箭头 `›` 全卡触发按钮（`after:absolute after:inset-0`，取消独立「趋势 >」底栏）；窗口按家族（Gemini / Claude 3p）联动分组与折叠，真实缺失槽位以结构化 `MissingQuotaSlot` 展示完整标题、虚线轨与「暂未上报」（严禁伪造 `0%` 或孤立 `—`）；头部第 2 行使用 `16px` 高、`4px` 小圆角矩形 `.tp-device-chip`（`--chip-device*` 语义色 + 线性小图标，最多 2 枚 + `+N` 悬浮卡，去除「同账号 ·」前缀）；剩余百分比使用 `.t-quota-value`（`15px/20px`，`<360px` 为 `14px/18px`），「已用 %」收拢入 `HoverCard` 与 `aria-label`；`QuotaRemainingBar` 收细至 `4px`（`h-1`）并配 `1.5×8px` 时间进度竖线，超速预警缩为重置行尾 `● 偏快`。
   - **历史切换账号（`historicalProviders`）**：后端在 `quota-accounts/{provider}/{hash}.json`（并兼容旧 `antigravity-quota-{hash}.json`）持久化归档已验证账号快照；账号切换后继续在主网格中以只读中性卡展示（`已切换` / `历史缓存` 徽章、`上次采集于 ...`、已过期窗口显示 `—` + `2px` 虚线轨 + `已过重置 · 待切回刷新`，不进入时间线/自动采样/消耗归因），底部提供「查看历史」「隐藏」（`hiddenHistoricalQuotaCards`）与二次确认弹窗的「移除快照」（`POST /api/quota/historical/remove`，仅删快照 JSON）。
   - **主副分栏 `QuotaDetails`（`frontend/src/components/quota/*` + `lib/quotaTrend.ts`）**：所有分析与记录统一收敛进单一 `#quota-account-details.tp-well`；单行工具条（账号标识 + 窗口 `SingleSelect` + 剩余/已用 + `6h/24h/7 天/30 天` + 收起，无重复标题）；`qdetail >= 1040px` 时主图与 `clamp(300px, 25cqi, 380px)` 侧栏并排（侧栏为 2×2 时段摘要 + 填满主图高度后滚动的「近期变化」列表），更窄时堆叠；主图高度 `clamp(168px, 24cqi, 264px)` 避免宽屏扁平拉伸，变动点与悬停提示以 HTML 叠层按百分比定位保持正圆；「完整记录」表格按需在下方展开；完整 `accountKey` 收纳进 `HoverCard`。查看历史账号时保留趋势与历史记录浏览。
   - **「即将重置」时间线**：仅统计活跃账号（不含历史切换账号），默认紧凑展示前 6 项（行高约 40px），超出项折叠为「展开另外 N 项」/「收起」，保留与账号卡双向点击联动与 HoverCard 详情。
   - **未就绪诊断区与全宽 `#quota-config`**：所有暂不可用或未配置来源收敛为单一 `.tp-well` 透明行列表「未就绪的额度来源」；下方 `#quota-config` 保持全宽对齐，标题行右侧提供「配置设备」切换（仅作用于配置表单），内部通过 `@container qconfig >= 1080px` 拆为左栏「官方额度采集」（Codex OAuth + agy CLI）与右栏「Kimi Code 账号与密钥」（默认密钥 + 命名账号）。
4. **多视口与桌面缩窄基线**：全站卡片布局须在 `1920px`、`1440px`、`1280px`、`960px`、`390px` 视口及侧栏/顶栏双外壳下保持零横向溢出与元素零裁切。

---

## 5. 核心业务域与构建发布规范

### 5.1 工具采集器与 WSL 数据边界

- **MUST**：任何可能在使用期间新建会话/子目录的工具，目录发现必须在扫描期动态展开（参照 `~/.orca/agy-sessions` 动态扫描），不得仅依赖启动期一次性 `is_dir()` 静态门控；WSL 发行版探测必须同时兼容 `\\wsl.localhost\<distro>` 与 `\\wsl$\<distro>`。
- **MUST**：所有读取第三方工具 SQLite 数据库的采集器（`antigravity`、`zcode` 及未来新增工具）必须共享一套安全只读打开封装：优先 `immutable=1` URI 只读，遇锁或 WSL 9P 报错时复制主库及 `-wal`/`-shm` 到私有临时目录读取（立即补齐 `crates/dm-collect/src/zcode.rs:10`）。
- **MUST**：保持 4 桶互斥 `Tokens` 口径（`input_other`、`output`、`input_cache_read`、`input_cache_creation` 不重复计入缓存）与 5 类互不重叠的 `usage_key` 前缀命名空间；凡改变入库语义或拆分逻辑的修改必须递增 `PARSER_VERSION`。
- **MUST**：清晰划清「本地 WSL UNC 直读」与「远程节点/SSH 同步」边界：同一 WSL 发行版已作为远程设备接入时，采集器与 MCP/Skills 设备列表均须统一去重（修复 `extensions/mod.rs:477` 传入空 peer 列表导致去重失效的问题）。

### 5.2 官方额度、会员等级与跨设备合并

- **MUST**：`GET /api/quota` 永远保持纯本地缓存只读，严禁触发外部 HTTP 或 CLI 子进程；实验性高风控采集开关（`codex_quota_oauth`、`enable_agy_cli_quota`）默认必须为 `false`。
- **MUST**：所有外部额度探针（包括 Codex WHAM API、Kimi API、Antigravity CLI）必须具备请求冷却、失败退避与 HTTP `429 Retry-After` 处理（补齐 Codex WHAM 与 Kimi 缺失的退避机制）；macOS 上 Antigravity 进程存活检测不得依赖 `/proc`（修复 `quota/antigravity.rs:84-94` 永远返回 `true`）。
- **MUST**：标准化 `account_key`（`openai:<hash>`、`kimi:default:<hash>`、`antigravity:<hash>`）及 `is_default_account_key` 判定必须收口为单一后端辅助函数（修复 `quota/mod.rs:827` 将无后缀 `"kimi:default"` 误判为命名账号的 bug）。
- **MUST**：多设备口径一致——洞察页「本区间官方额度消耗」（`quota_consumption_get`）必须采用统一的多设备样本与用量合并规则（修复 `quota/mod.rs:2130-2133` 仅统计本机却打上远端设备标签的 bug）。

### 5.3 MCP 与 Skills 发现与编辑

- **MUST**：凡 `scan_all` 扫描并展示给用户的 Skill（含 2 层嵌套 Skill、软链接 Skill、项目级 Skill、`.cc-switch`/`.kimi`/`.pi/agent`/`.grok` 回退目录及 `cursor`/`grok` 斜杠命令），`read_skill_content` 均**必须可只读查看**（保持嵌套/软链/项目级为 `read_only = true`，同时在规范化路径校验后允许读取，修复 `extensions/skills.rs:755-840`）。
- **MUST**：所有返回给前端的路径字段统一经 `clean_display_path`（剥离 Windows `\\?\` 前缀）或 `sanitize_remote_display_path`（将远端 `$HOME` 折叠为 `~/`）。
- **MUST**：默认屏蔽各工具内置/系统 Skill（点目录、Codex `.system`、无安装来源的内置插件），仅展示用户安装与项目级资产；写操作必须先备份、原子落盘、解析校验失败自动回滚。

### 5.4 远程节点、SSH 跨平台部署与 WSL 升级

- **MUST（支持 Linux + Windows 双远端 SSH）**：
  - 远端 SSH 探测不得假设远端默认 Shell 一定是 POSIX `sh`。首次探测若返回 Windows 特征（如 `'sh' is not recognized` / `cmdlet` / `is not recognized as an internal or external command`），**MUST** 自动切换至 Windows PowerShell（`powershell -NoProfile -NonInteractive -EncodedCommand <UTF16LE-Base64>`）分支：探测远端已安装的 `TokenPulse.exe`/`tokenpulse-cli.exe` 与数据目录、写入/复用只读 `RemoteNode` 配置与随机令牌、确保服务运行，并支持直连与内置 SSH 隧道配对。
  - 所有 SSH 报错进入 UI 前必须剥离 ANSI 转义序列（`\x1b\[[0-9;]*[a-zA-Z]`）。
- **MUST（POSIX / WSL 远端命令安全）**：
  - 所有 Linux 与 WSL Shell 命令统一经 base64 `wrap_posix_sh` 包装（兼容 `fish`/`csh`/`nushell` 且不污染 stdin）。
  - **严禁**在未编码的 `sh -c` 中执行 `pkill -f 'tokenpulse web'`（会命中自身 argv 自杀！立即修复 `remote_provision.rs:2441-2443`，改用 `pkill -x tokenpulse` 或 `[t]okenpulse web` + `wrap_posix_sh`）。
- **MUST（远端包完整性与升级一致性）**：
  - 远端/WSL 下载的每一个安装包（含远端直连下载回退）必须强制通过 `SHA256SUMS.txt` 校验（与 `updater.rs` 看齐）。
  - 缓存文件名必须严格使用实际下载到的 `target_ver`（修复 `remote_provision.rs:1261,1268` 回退旧版本时错误缓存为 `local_ver` 的投毒 bug）。
  - WSL / Linux 升级替换 `~/.local/bin/tokenpulse` 时，若已有 `systemd --user` 单元，必须检查并更新 `ExecStart=` 指向新二进制路径；`.deb` 解压统一支持 `dpkg-deb` / `bsdtar` / `ar`。
  - 统一 Linux 服务端默认 Web 端口约定（当前打包脚本为 `3847`，SSH 部署为 `3848`，应统一并在文档明确说明）。
- **MUST（前后端远端状态契约）**：前端统一消费后端权威字段 `outdatedPeerCount` 与 `updateAvailable`（立即修复 `App.tsx:248-254` 读取不存在字段 `versionStatus === "outdated"` 导致启动角标恒为 0 的 bug）。

### 5.5 桌面端、NSIS 自动更新与发布门禁

- **MUST（Windows 静默自动更新五条铁律，严禁破坏）**：
  1. 外部更新 PowerShell 进程使用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`，**禁** `DETACHED_PROCESS`。
  2. 传入 `TOKENPULSE_UPDATER_RELAUNCH=1` 让 NSIS `.onInstSuccess` 跳过重复拉起，由更新脚本统一通过 `explorer.exe` + `Start-Process -WindowStyle Normal` 前台重启。
  3. NSIS 宏 `StopRunningTokenPulse` 必须先按 `ParentProcessId` 终止子 `ssh.exe` 隧道进程，再停止 `TokenPulse.exe`/`tokenpulse-cli.exe`；`taskkill` **禁**用 `/T`（防误杀外层更新脚本）。
  4. 安装前等待主程序文件独占锁释放，并保留 `rename-on-lock`（`.old` + `Delete /REBOOTOK`）兜底；默认关闭自动创建桌面快捷方式。
  5. 重启校验区分 GUI 进程名 `TokenPulse` 与 CLI 进程名 `tokenpulse-cli`（修复 `updater.rs:958-973` CLI 模式误查 GUI 进程名及回退缺少 `web --no-open` 参数的 bug）。
- **MUST（单一版本源与 CI 发布门禁）**：
  - `Cargo.toml` `[workspace.package].version` 为唯一权威版本源；前端通过 Vite `define` 注入构建版本号（彻底删除 `desktop.ts:44` 硬编码），所有打包脚本（`scripts/build-*.sh`、`build-setup-windows.ps1`、`installer.nsi`）解析失败必须**快速失败报错**，禁止静默回退到过时的 `"2.8.14"`。
  - 在 CI 与 `release.yml` 中增加版本一致性预检：`git tag == v<Cargo.toml>` 且 `Cargo.toml == Cargo.lock (6 crates) == src-tauri/tauri.conf.json == frontend/package.json == frontend/package-lock.json` 且 `CHANGELOG.md` 存在 `## [<ver>]` 章节。
  - `release.yml` 的 `publish-checksums` 任务要求所有启用平台构建成功后再发布 `SHA256SUMS.txt`；`build-appimage-linux.sh` 必须固定 `appimagetool` 版本与 SHA-256 校验和。

---

## 6. 文档治理、原创声明与测试规范

### 6.1 绝对红线：零第三方开源致谢与来源引用

- **MUST NOT**：在 `README.md`、`README.en.md`、`CHANGELOG.md`、`docs/*`、关于页面及界面文案中出现任何第三方开源项目致谢、灵感来源或同构归属声明。
- **立即清理项**：删除 `docs/tools.md:284, 294-295, 336` 中残留的第三方项目名称与外链。

### 6.2 文档-代码同步契约

- **MUST**：文档描述必须 100% 与当前真实代码一致，禁止凭记忆编造 crate 名称、CLI 命令、依赖库或 HTTP 头。
- **MUST**：任何新增/修改以下内容的代码提交，必须在同一 PR/提交中同步更新对应文档：
  - `routes.rs` / `remote_node.rs` → `docs/api.md`、`docs/privacy.md`、`docs/sync.md`
  - `app_settings.rs` → `docs/configuration.md`、`docs/privacy.md`
  - `dm-cli/src/main.rs` → `docs/cli.md`、`README.md`、`README.en.md`
  - 采集器/额度/UI 重大能力变化 → `docs/tools.md`、`docs/features.md`
- **MUST**：仓库行尾规范统一在 `.gitattributes`（代码/Markdown/Shell 一律 `eol=lf`，Windows `.bat/.cmd/.ps1` 明确 `eol=crlf`）；建议在仓库根目录补充 `AGENTS.md`（沉淀本规范的高频红线供 AI 协作自动遵循）与 `rust-toolchain.toml`。

### 6.3 测试门禁与最低覆盖标准

后端与前端纯逻辑均已有成体系单测并在提交前门禁全量执行：

- **MUST**：前端纯逻辑测试统一放在 `frontend/src/lib/*.test.ts`，通过 `node --experimental-strip-types --test` 执行（当前覆盖 `routing.test.ts`、`quotaPresentation.test.ts`、`heatmapStats.test.ts`）并随每次改动保持 100% 通过。
- **MUST**：所有涉及**安全校验、计价算法、布局/额度展示纯函数、破坏性文件/DB 写操作、数据格式解析**的模块，每次改逻辑必须附带单测（`dm-core` 计价/模型解析、`routes.rs` 安全中间件、`remote_node.rs` 同步校验、`dm-collect`/`dm-store` 解析与分页、`quota` 采样归因与重置检测）。

---

## 7. 全项目审查问题整改台账

以下台账追踪静态审查与多模型深度审计所发现的全部问题与整改状态：

### P0 — 功能缺陷、安全隐患与红线违规（已全部清零）

| # | 类别 | 状态 | 整改说明 |
| --- | --- | --- | --- |
| P0-1 | 跨平台 SSH | ✅ 已修复 | 支持 Windows PowerShell `-EncodedCommand` 分支与统一 ANSI 转义码剥离 |
| P0-2 | 深色主题失效 | ✅ 已修复 | `useTheme()` 同步维护 `.dark` / `.light`，会员徽章深色对比度全部生效 |
| P0-3 | 远程升级角标失效 | ✅ 已修复 | `App.tsx` 改消费后端权威 `outdatedPeerCount` / `updateAvailable` |
| P0-4 | WSL 升级自杀风险 | ✅ 已修复 | 清除 `pkill -f 'tokenpulse web'`，全量经 `wrap_posix_sh` + 超时/`kill_on_drop` 执行 |
| P0-5 | 洞察额度口径偏差 | ✅ 已修复 | 统一多设备样本合并、`liveEnd` 区间窗口、Kimi 严格同账号匹配与启用对端过滤 |
| P0-6 | 版本号漂移 | ✅ 已修复 | `vite.config.ts` 从根 `Cargo.toml` 注入版本，彻底移除 `desktop.ts` 硬编码兜底 |
| P0-7 | 凭据安全 | ✅ 已修复 | 移除所有含密结构体的 `#[derive(Debug)]`、前端提交/关闭即刻清密、远端参数统一编码 |
| P0-8 | 权限/SQLite 安全 | ✅ 已修复 | 补齐 `is_legacy()`、`busy_timeout(5s)`、WAL、共享 `dm-collect/src/sqlite.rs` 锁回退封装 |
| P0-9 | 禁止第三方致谢 | ✅ 已修复 | 清理 `docs/` 与 `CHANGELOG.md` 中所有第三方来源/致谢措辞 |
| P0-10 | README 与文档漂移 | ✅ 已修复 | 重写中英文 README 并同步 `docs/*` 与真实实现 |
| P0-11 | 额度页无限循环请求 | ✅ 已修复 | `QuotaPage.tsx` 移除 `useQuotaRequest` 对 `initialData` 的无效依赖并加有界 LRU 缓存 |
| P0-12 | 加密摘要无效高频写盘 | ✅ 已修复 | `Summary::content_hash()` 排除随机 AES-GCM 密文，消除未变更摘要每 15s 重写磁盘 |
| P0-13 | CC Switch 桥接幂等与锁 | ✅ 已修复 | 确定性指纹 `request_id`、`GLOB 'dora_bridge:*'`、串行同步锁与严格账本落盘 |
| P0-14 | UTF-8 切片与句柄安全 | ✅ 已修复 | 修复 `usage_query.rs` / `dm-collect/src/lib.rs` 切片越界风险；`watcher.rs` 全路径 `CancelIoEx` + `// SAFETY:` |

### P1 — 体验一致性、稳定性与打包健壮性（核心项已修复）

| # | 类别 | 状态 | 整改说明 |
| --- | --- | --- | --- |
| P1-1 | 原生控件残留 | ✅ 已修复 | 全站替换原生 `<select>` / `<input type="checkbox">` 为 `SingleSelect` / `Switch` |
| P1-2 | 弹窗 / Tooltip / Sticky | ✅ 已修复 | 引入全站 `GlobalTooltip`，修复 `UpdateModal` 无障碍与双壳 `sticky` 偏移 |
| P1-3 | 后台无门控轮询 & 动效 | ✅ 已修复 | 所有周期性 `setInterval` 接入 `!document.hidden`；全站清除 `animate-spin` 改用 `.icon-spin` |
| P1-4 | Windows 窗口闪现 | ✅ 已修复 | 补齐所有 Windows 子进程 `CREATE_NO_WINDOW`；NSIS 按安装目录精准停进程 |
| P1-5 | 额度读阻塞与跨平台探针 | ✅ 已修复 | 读/拉分离、Kimi/Codex 冷却与 macOS 非 `/proc` 进程检测已修复 |
| P1-6 | Skills 只读与内置过滤 | ✅ 已修复 | 支持嵌套/软链/项目级只读查看，屏蔽内置/系统与插件诊断 Skill，修复 WSL 设备去重 |
| P1-7 | 远端包校验与版本缓存 | ✅ 已修复 | 远端/WSL 包强制 `SHA256SUMS.txt` 校验并按实际 `target_ver` 缓存，批量升级队列化 |
| P1-8 | 采集与更新细节 | ✅ 已修复 | `zcode` 接入 `sqlite.rs` 安全快照；修复 `updater.rs` Linux 大小写与 Windows CLI 重启 |
| P1-9 | 性能、内存与包体优化 | ✅ 已修复 | SQLite 页缓存 140 MiB → 16 MiB、CTE 分页 66ms → 3.6ms、首屏 JS 745 KB → 307 KB、`[profile.release]` + NSIS 字典 64 MB |
| P1-10 | CI / 发布脚本预检 | ⏳ 待后续 | `.github/workflows/release.yml` 版本一致性预检与 `appimagetool` 版本固定（发版前补齐） |
| P1-11 | 三轮 UI 密度与显示重构 | ✅ 已修复 | 总览/洞察 KPI 对齐额度消耗卡与 `QuotaIdleTile`、洞察 `auto-fill` 工具网格与新版 90 天热力图、额度页账号区与吸顶时间轨解耦、账号卡微光/时间进度线与紧迫度诊断面板 |

### P2 — 长期架构演进与工程质量提升

| # | 类别 | 说明 |
| --- | --- | --- |
| P2-1 | 核心测试补齐 | 已补齐 `gpt-6.3-astra` 定价、`routing.ts`、`sessions` CTE 等单测；后续继续扩充 `routes.rs`、`remote_node.rs`、`SafeMarkdown.tsx` 覆盖 |
| P2-2 | 前端原语与样式收口 | 抽离共享 `<Modal>` / `<ConfirmDialog>` / `<ExternalLink>`，统一 i18n 覆盖 |
| P2-3 | 巨石文件拆分 | 逐步拆分 `remote_provision.rs`、`quota/mod.rs`、`ExtensionsPage.tsx`、`QuotaPage.tsx`、`RemoteNodePanel.tsx` 等超长文件 |
| P2-4 | 异步阻塞与生命周期 | 将异步 Handler 中的 `AppSettings` 磁盘读写迁入 `spawn_blocking`；将 `updater` / `provision` 任务接入 `CancellationToken` |
| P2-5 | 仓库治理补齐 | 根目录 `AGENTS.md` 已落地；后续补充 `rust-toolchain.toml`、`.gitattributes` 行尾规则与 `tsconfig.json` 严格未使用检查 |
