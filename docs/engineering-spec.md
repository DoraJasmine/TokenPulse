# TokenPulse 项目工程与设计规范

> **基线版本**：`v2.8.16`（含本地未提交的 SSH 加密私钥口令、`~/.ssh/config` 选择器与 `SingleSelect` 统一改动）  
> **代码规模基线**：Rust 工作空间 `42,338 LOC`（61 个 `.rs` 文件 / 6 个成员 crate）+ 前端 `24,132 LOC`（42 个 `.ts/.tsx` 文件）+ 18 份文档 + 12 个构建/安装脚本  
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
- **MUST**：所有 SQLite 连接（含外部库如 `cc-switch.db` 与 `ccswitch-bridge-ledger.sqlite`）打开后必须配置 `busy_timeout(Duration::from_secs(5))`；自管写库必须开启 `WAL` + `foreign_keys = ON` + 事务性 `user_version` 迁移（修复 `crates/dm-server/src/ccswitch.rs:219-231,421` 缺失 `busy_timeout` 与 WAL 的问题）。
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

### 4.1 主题、配色与样式单源规范

- **MUST**：`frontend/src/styles.css` 为唯一全局样式入口（立即合并并删除重复的 `frontend/src/style.css`）。
- **MUST**：严格修复深/浅色主题类名同步——`useTheme()` 切换主题时必须同时维护 `.light` 与 `.dark`（或将 `tailwind.config.cjs` 改为 `darkMode: ["selector", ":root:not(.light)"]`），确保所有深色样式真正生效（修复当前 `QuotaPage.tsx:339-443` 16 处会员等级徽章 `dark:text-*-300` 全部失效的严重 bug）。
- **MUST NOT**：在组件 TSX 中手写 Tailwind 原始调色板类（如 `text-orange-700`、`bg-amber-500/15`、`bg-gray-100`）或硬编码业务 Hex 颜色（如 `InsightsPage.tsx:78` 的 `WS_COLORS`、`ModelMark.tsx:24-50` 的 10 个 Hex）。所有语义色、工具色、图表色、会员等级徽章色必须定义在 `styles.css` 的 CSS Custom Properties 中，并同步登记到 [design-colors.md](./design-colors.md)。

### 4.2 强制组件原语（零原生丑控件）

为杜绝 Windows WebView2 下系统原生控件与桌面工作台视觉割裂（如原生 `<select>` 弹出黑条直角菜单），全项目强制执行：

| 控件类别 | 禁止使用（MUST NOT） | 必须使用（MUST） | 现有待迁移违规点 |
| --- | --- | --- | --- |
| 单选下拉 | 原生 `<select>`、`NativeSelect` | `SingleSelect`（`FilterDropdown.tsx`） | `KimiAndBridgePanel.tsx:517`、`SyncSettingsPanel.tsx:505,620,632`、`SettingsPage.tsx:876`；删除死代码 `SegmentedControl.tsx:55` `NativeSelect` |
| 多选筛选 | 手写下拉 / 原生控件 | `FilterDropdown`（计数右对齐，无括号拼接） | — |
| 布尔开关 | 原生 `<input type="checkbox">` / `<input type="radio">` | `Switch`（`components/Switch.tsx`） | `RangePicker.tsx:416`、`QuotaPage.tsx:2491,2504` |
| 分段切换 | 手写按钮条（背景/边框不统一） | `SegmentedTabs`（`SegmentedControl.tsx`） | `SyncSettingsPanel.tsx:424`、`ExtensionsPage.tsx:1686`、`SettingsPage.tsx:687` |
| 弹窗 / 确认框 | `window.confirm/alert/prompt`；无 `role="dialog"` 手写浮层 | 统一抽象 `<Modal>` 与 `<ConfirmDialog>`（`createPortal`、`role="dialog"`、`aria-modal="true"`、`Escape` 关闭、`onMouseDown` 遮罩判断防框选误关、统一 `bg-black/60 backdrop-blur-sm rounded-xl shadow-panel`） | 现存 12 处手写弹窗，特别是 `UpdatePanel.tsx:410` 缺失 `role="dialog"` / `aria-modal` / `Escape` |
| 富信息悬停提示 | 原生 `title="..."` 承载多行、路径、时间戳或完整模型名 | `HoverCard`（Portal + 视口防裁切）；原生 `title=` 仅限 `<= 20` 字图标短提示 | `InsightTables.tsx`、`InsightsPage.tsx`、`OverviewPage.tsx`、`QuotaPage.tsx` 等多处截断信息 |

### 4.3 排版、数值、动效与无障碍

- **SHOULD**：优先使用 `styles.css` 预定义字阶 `.t-micro` / `.t-caption` / `.t-body` / `.t-label` / `.t-strong`，逐步消除散落手写的 `text-[9px]`/`text-[10px]`/`text-[11px]`。
- **MUST**：所有动态数值、费用、Token、百分比、耗时、时间戳、计数器必须添加 `.num`（`font-variant-numeric: tabular-nums`），避免实时刷新抖动。
- **MUST**：加载/刷新旋转图标统一使用 `.icon-spin`（遵循 `prefers-reduced-motion`），禁止使用 Tailwind `animate-spin`（待清理：`ShellHeader.tsx:196,312`、`UpdatePanel.tsx:271`、`QuotaPage.tsx:173`）。
- **MUST**：页面级 `sticky` 操作条/反馈条必须同时适配双壳布局：`sticky top-14 z-20 [.shell-sidebar_&]:top-0`（修复 `SettingsPage.tsx:650` 在顶栏模式下被 `ShellHeader` 遮挡的问题）。
- **MUST**：所有错误横幅声明 `role="alert"`，所有折叠按钮声明 `aria-expanded`，主区块加载态使用 `.skeleton` 骨架屏而非纯文本。

### 4.4 前台可见性门控、跨页持久化与数据格式

- **MUST**：所有瞬态提示动画（如新请求高亮淡出）与周期性前端 `setInterval` 轮询必须检查 `!document.hidden`（瞬态动画还需 `document.hasFocus()`），并在 `visibilitychange`/`focus` 时恢复或立刻补刷（待修复：`QuotaPage.tsx:110,123`、`UpdatePanel.tsx:54,85`、`RemoteNodePanel.tsx:504,534`）。
- **MUST**：长耗时任务（软件更新、远端部署/一键升级、同步）的进度状态必须保存在模块级 store 并由后端状态接口水合，确保用户切换路由再切回后进度不丢失；未打开的模态框禁止在应用启动时挂载副作用轮询（修复 `App.tsx:693` 常驻挂载 `UpdateModal` 触发无谓请求）。
- **MUST**：所有日期时间、相对时间、字节数、货币与 Token 格式化统一收口至 `frontend/src/lib/format.ts`（消除 `SyncSettingsPanel`/`RemoteNodePanel` 裸 `toLocaleString()`、`SessionsPage` 重复 `formatRelativeTime` 及 `updater.ts` 独立 `formatBytes`）；汇率默认值与版本号单一来源，**严禁**硬编码版本号兜底（修复 `frontend/src/lib/desktop.ts:44` 硬编码 `"2.8.14"`）。
- **MUST**：`localStorage` 键名统一前缀（推荐统一 `tp_*` 并平滑兼容读取旧 `dm_*`），通过单一 helper 读写同一键，禁止两处代码对同一个键定义相反默认值（修复 `OverviewPage.tsx:96` 与 `InsightTables.tsx:85` 对 `dm_table_density` 默认值冲突）。
- **MUST**：所有外部链接统一封装 `<ExternalLink>`（`rel="noopener noreferrer"` + Tauri 下调用 `desktopOpenExternal`，覆盖键盘回车与左键点击）。
- **SHOULD**：明确国际化策略——要么将 `useI18n()` 补全至全部页面与 `format.ts`，要么移除壳层中半成品的 `中/EN` 切换按钮，避免用户点击切换英文后内容仍为中文。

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
- **MUST**：多设备口径一致——洞察页「本区间官方额度消耗」（`quota_consumption_get`）与额度页「等效容量测算」（`compute_capacities`）必须采用完全相同的多设备样本与用量合并规则（修复 `quota/mod.rs:2130-2133` 仅统计本机却打上远端设备标签的 bug）。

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
  - 采集器/额度/UI 重大能力变化 → `docs/tools.md`、`docs/features.md`、`docs/quota-capacity-estimation.md`
- **MUST**：仓库行尾规范统一在 `.gitattributes`（代码/Markdown/Shell 一律 `eol=lf`，Windows `.bat/.cmd/.ps1` 明确 `eol=crlf`）；建议在仓库根目录补充 `AGENTS.md`（沉淀本规范的高频红线供 AI 协作自动遵循）与 `rust-toolchain.toml`。

### 6.3 测试门禁与最低覆盖标准

当前测试分布极不均衡（`dm-store` 扎实，但 `dm-core/pricing.rs` 仅 1 个单测、`routes.rs`/`usage.rs`/`dm-cli`/`src-tauri` 为 0、前端 24k 行仅 1 个 6 用例单测）：

- **MUST**：在 `frontend/package.json` 添加 `"test": "node --experimental-strip-types --test src/**/*.test.ts"` 并接入 `.github/workflows/ci.yml`。
- **MUST**：所有涉及**安全校验、计价算法、破坏性文件/DB 写操作、数据格式解析**的模块，每次改逻辑必须附带单测：
  - **P0 必补测试**：`dm-core/pricing.rs`（全部厂商价目/峰谷价/节假日/长上下文/双档缓存写/自定义价优先级）、`routes.rs`（DNS 重绑定/Origin CSRF/legacy 只读中间件）、`remote_node.rs`（白名单写路由/并发限流 503/`sourcePath` 脱敏）、`kimi_sessions.rs` & `ccswitch.rs`（路径穿越/`confirm` 门禁/水位共存）、`app_settings.rs`（脱敏穷举 + strict 隐私）、`frontend/SafeMarkdown.tsx`（XSS 向量）与 `lib/format.ts` / `lib/quota.ts`。

---

## 7. 全项目审查现存问题与整改清单

以下清单全部基于本次静态深度审查的真实 `file:line` 证据，建议按优先级分批消化：

### P0 — 功能缺陷、安全隐患与红线违规（建议优先修复）

| # | 类别 | 位置 | 问题描述 |
| --- | --- | --- | --- |
| P0-1 | 跨平台 SSH | `crates/dm-server/src/remote_provision.rs:603,680` | 连接 Windows OpenSSH（默认 PowerShell）时硬套 `sh -c` 直接报错，且透传 ANSI 转义码 `[31;1m` |
| P0-2 | 深色主题失效 | `tailwind.config.cjs:3` + `frontend/src/lib/api.ts:564` + `QuotaPage.tsx:339-443` | 未同步 `.dark` 类名，导致深色模式下 16 处会员等级徽章 `dark:text-*-300` 全部失效 |
| P0-3 | 远程升级角标失效 | `frontend/src/App.tsx:248-255` | 读取不存在的 `p.versionStatus === "outdated"`（后端返回 `updateAvailable`/`outdatedPeerCount`），启动时远端更新提醒恒为 0 |
| P0-4 | WSL 升级自杀风险 | `crates/dm-server/src/remote_provision.rs:2271,2441-2443` | `run_wsl_sh` 裸传含 `pkill -f 'tokenpulse web'` 的命令，易命中自身父进程提前中止重启 |
| P0-5 | 洞察额度口径偏差 | `crates/dm-server/src/quota/mod.rs:2130-2133` | `quota_consumption_get` 仅读本机样本与用量，却附带远端设备标签，与容量测算口径不一致 |
| P0-6 | 版本号漂移 | `frontend/src/lib/desktop.ts:44` + 6 个 `scripts/build-*` / `installer.nsi:8` | 硬编码过时版本号 `"2.8.14"`，Web 模式展示旧版本 |
| P0-7 | 凭据安全 | `remote_provision.rs:357,2933` + `app_settings.rs:236,279` + `quota/mod.rs:2229` | 含密码/口令/API Key 的结构体派生 `#[derive(Debug)]`；转发远端查询参数未 percent-encode |
| P0-8 | 权限/SQLite 安全 | `extensions/mod.rs:664,219` + `ccswitch.rs:219,421` | `POST /api/extensions/mcp/health` 缺 `is_legacy()` 守卫；`ensure_within_root` 双不存在边界早退；`ccswitch.rs` 缺 `busy_timeout`/WAL |
| P0-9 | 禁止第三方致谢 | `docs/tools.md:284,294-295,336` | 残留第三方开源项目名称与外链，违反原创文档红线 |
| P0-10 | README 严重失实 | `README.md` + `README.en.md` | 写有不存在的 `dm-pricing`/`dm-sync` crate、6 个不存在的 CLI 命令、错误的 Tailwind v4/ECharts/`Bearer Token`/产物名 |

### P1 — 体验一致性、稳定性与打包健壮性（建议下版本前清理）

| # | 类别 | 位置 | 问题描述 |
| --- | --- | --- | --- |
| P1-1 | 原生控件残留 | `KimiAndBridgePanel.tsx:517`、`SyncSettingsPanel.tsx:505,620,632`、`SettingsPage.tsx:876`、`RangePicker.tsx:416`、`QuotaPage.tsx:2491,2504` | 尚余 5 处原生 `<select>` 与 3 处原生 `<input type="checkbox">`，需全部替换为 `SingleSelect` / `Switch` |
| P1-2 | 弹窗/Sticky 缺陷 | `UpdatePanel.tsx:410`、`SettingsPage.tsx:650`、`App.tsx:693` | `UpdateModal` 缺 `role="dialog"`/`aria-modal`/`Escape` 且关闭态仍触发请求；`SettingsPage` `sticky top-2` 在顶栏壳层下被遮挡 |
| P1-3 | 后台无门控轮询 | `QuotaPage.tsx:110,123`、`UpdatePanel.tsx:54,85`、`RemoteNodePanel.tsx:504,534` | 6 处 `setInterval` 在窗口隐藏/最小化时仍持续轮询 |
| P1-4 | Windows 窗口闪现 | `crates/dm-server/src/extensions/health.rs:108-116` | `taskkill` 遗漏 `CREATE_NO_WINDOW` |
| P1-5 | 额度读阻塞与退避 | `crates/dm-server/src/quota/mod.rs:200,238,378,561,827` + `antigravity.rs:84` | `cache` 锁跨网络 I/O 阻塞读请求；Codex WHAM/Kimi 缺 429 冷却；`is_named_kimi` 误判 `"kimi:default"`；macOS `/proc` 失效 |
| P1-6 | Skills 只读缺陷 | `crates/dm-server/src/extensions/skills.rs:755-840` + `extensions/mod.rs:477` | `read_skill_content` 无法读取嵌套/软链/项目级/回退目录 Skill；`extensions_devices_get` WSL 去重传空列表 |
| P1-7 | 远端包安全与升级 | `remote_provision.rs:1239,1261,1679,2392` + `remote_node.rs:860` | 远端包未强制 SHA-256、404 回退缓存投毒、WSL 升级未更新 `ExecStart=`、`peers_put` 未校验 SSH 字段 |
| P1-8 | 采集与更新细节 | `dm-collect/src/zcode.rs:10` + `updater.rs:718,958` + `http_download.rs:682` | ZCode 缺 WSL 安全只读回退；`updater.rs` CLI 重启进程名检查错误 & `[..12]` 切片；`http_download.rs` 1 处 `.unwrap()` |
| P1-9 | CI/发布门禁 | `.github/workflows/release.yml:66,162` + `scripts/build-appimage-linux.sh:122` | 缺少 tag==version 预检、单平台失败仍发 `SHA256SUMS.txt`、`appimagetool` 未固定版本/校验和 |
| P1-10 | 文档漂移 | `docs/api.md`、`docs/sync.md`、`docs/privacy.md`、`docs/features.md`、`docs/tools.md`、`CHANGELOG.md:18` | 缺 6 个新增端点、轮询周期仍写 60s/30s、文件监听误写 `notify`、未同步 v2.8.12–v2.8.16 与 WIP 特性 |

### P2 — 长期架构演进与工程质量提升

| # | 类别 | 说明 |
| --- | --- | --- |
| P2-1 | 核心测试补齐 | 为 `dm-core/pricing.rs`、`routes.rs`、`remote_node.rs`、`kimi_sessions.rs`、`ccswitch.rs`、`SafeMarkdown.tsx`、`lib/format.ts` 补齐单元测试并接入 CI |
| P2-2 | 前端原语与样式收口 | 抽离共享 `<Modal>` / `<ConfirmDialog>` / `<ExternalLink>`，合并 `style.css` 到 `styles.css`，清理硬编码 Hex / `animate-spin` / 冲突 `localStorage` 默认值，统一 i18n 策略 |
| P2-3 | 巨石文件拆分 | 拆分 `remote_provision.rs`、`quota/mod.rs`、`ExtensionsPage.tsx`、`QuotaPage.tsx`、`RemoteNodePanel.tsx` 等超 1,500 行大文件 |
| P2-4 | 异步阻塞与生命周期 | 将异步 Handler 中的 `AppSettings` 磁盘读写迁入 `spawn_blocking`；将 `updater` / `provision` 任务接入 `CancellationToken` |
| P2-5 | 仓库治理补齐 | 补充根目录 `AGENTS.md`、`rust-toolchain.toml`，规范 `.gitattributes` 行尾，启用 `tsconfig.json` `noUnusedLocals`/`noUnusedParameters` |
