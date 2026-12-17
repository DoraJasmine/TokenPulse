# TokenPulse 项目工程与设计规范

> **规范强制等级**：本文档使用 **MUST / MUST NOT**（强制红线，CI 或代码审查阻断）、**SHOULD / SHOULD NOT**（默认遵循，偏离需说明理由）、**MAY**（可选建议）。
>
> 本文只保留长期有效的工程红线与架构约束。前端的排版、表面层级、组件、容器断点、动效与性能规范以 [前端设计系统与 UI 工程规范](./frontend-design-system.md) 为单一权威源，本文 §4 仅列出红线级要求。

---

## 1. 总体架构与模块边界规范

### 1.1 Crate 依赖方向（严格单向 DAG）

```text
dm-core (纯领域模型、计价引擎、模型匹配；零 I/O、零 DB、零异步)
  ├── dm-collect (8 工具只读采集器、数据源注册表、增量游标；仅允许只读打开第三方工具 DB)
  └── dm-store   (usage.sqlite3 / quota.sqlite3、迁移、聚合、会话索引)
        └── dm-server (本地 HTTP/SSE 服务、额度、扩展管理、RemoteNode、SSH 运维、自动更新)
              ├── dm-cli    (package `dm-cli`，二进制 `tokenpulse-cli`)
              └── dm-desktop (目录 `src-tauri`，二进制 `TokenPulse`)
```

- **MUST**：保持 `dm-core` 零 I/O、零异步、零数据库依赖。
- **MUST**：`dm-cli` 与 `dm-desktop` 仅作为薄入口层，禁止把业务逻辑（采集、计价、同步、SSH 编排、升级策略）下沉到 CLI 或 Tauri 壳中。
- **MUST NOT**：在 `dm-server` 中新增直接 `rusqlite` 数据库操作。所有 TokenPulse 自有 SQLite 访问必须收口到 `dm-store`；外部工具只读 DB（如 ZCode / Antigravity / CC-Switch）必须复用统一的只读安全封装（见 §5.1）。
- **MUST**：版本号唯一来源为根 `Cargo.toml` 的 `[workspace.package].version`；`src-tauri/tauri.conf.json` 与 `frontend/package.json` 在发版时同步，前端经 `vite.config.ts` 注入 `__APP_VERSION__`，任何代码与脚本禁止硬编码版本回退值。

### 1.2 单文件体量与模块化红线

当前超长文件（以行数计）：`remote_provision.rs`（4,525）、`remote_node.rs`（2,614）、`usage_query.rs`（2,510）、`sync/summary.rs`（2,519）、`dm-store/src/lib.rs`（2,150）、`RemoteNodePanel.tsx`（3,133）、`ExtensionsPage.tsx`（3,145）、`QuotaPage.tsx`（2,188）；全工作空间仍有 21 处 `#[allow(clippy::too_many_lines)]`。

| 层次 | 软上限 | 强制拆分阈值 |
| --- | --- | --- |
| Rust `.rs` 文件 | `<= 600` 行 | `> 900` 行需拆分 |
| 前端 `.tsx` 页面/面板 | `<= 500` 行 | `> 800` 行需拆分 |

- **MUST NOT**：在新增或重构代码中继续添加 `#[allow(clippy::too_many_lines)]` 或 `#[allow(clippy::too_many_arguments)]`（超过 6 个参数应封装为请求/选项结构体）；新增 lint 豁免使用 `#[expect(lint, reason = "...")]`。
- **SHOULD**：后端大模块按职责拆分为 `types` / `service` / `store` / `transport` / `handlers` / `tests`（参照 `crates/dm-server/src/quota/*` 与 `sync/*`）；前端大页面按领域子目录拆分展示组件与纯函数逻辑（参照 `components/usage/*`、`components/quota/*`、`lib/*.ts`）。

---

## 2. Rust 后端、跨平台与并发规范

### 2.1 编译器与 Lint 红线

- **MUST**：全工作空间保持 Rust `edition = "2024"`、`rust-version = "1.85"`，所有 crate 继承 `[lints] workspace = true`（`unsafe_code = "warn"`、`clippy::all = "warn"`、`clippy::pedantic = "warn"`），CI 以 `-D warnings` 执行。
- **MUST**：CI 与本地提交前必须通过 `cargo fmt --all --check` 与 `cargo clippy --workspace --all-targets --locked -- -D warnings`。
- **MUST**：每个 `unsafe` 块/实现正上方必须有 `// SAFETY:` 逐条说明前置不变量。
- **MUST NOT**：在非测试代码中使用 `.unwrap()`；`.expect("invariant")` 仅允许用于编译期可证恒成立的静态不变量（如 `LazyLock<Regex>`、内置静态资产）。
- **MUST NOT**：对外部或运行时字符串使用 unchecked 字节切片 `[..N]`，一律使用 `.get(..N).unwrap_or(...)` 或按字符截断。

### 2.2 跨平台（Windows / Linux / macOS）纪律

- **MUST**：Windows 下所有 `std::process::Command` 与 `tokio::process::Command` 子进程调用**必须**设置 `CREATE_NO_WINDOW`（`0x0800_0000`），避免桌面端闪现黑色控制台窗口。
  - **特例**：Windows 静默自动更新器启动 PowerShell 需用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`，**严禁**叠加 `DETACHED_PROCESS`（会导致 PowerShell 无输出直接 exit 0）。
- **MUST**：统一条件编译写法（`#[cfg(windows)]` / `#[cfg(target_os = "linux")]` / `#[cfg(target_os = "macos")]`），在声明处精准门控 import 与函数。
- **MUST NOT**：使用伪调用或占位函数压制跨平台未使用警告（现存待清理：`src-tauri/src/autostart.rs` 的 `_keep_pathbuf`、`crates/dm-server/src/http_download.rs` 的 `let _ = has_env_proxy();`）；应改为在 `#[cfg]` 分支内精确门控。
- **MUST**：任何涉及 `#[cfg]` 分支的改动，必须在 GitHub Actions 的 `ubuntu-latest` / `windows-latest` / `macos-latest` 三平台 CI 全绿后方可发版。

### 2.3 并发、锁与 SQLite 持久化规范

- **MUST NOT**：跨 `.await` 点持有 `std::sync::Mutex` 或 `std::sync::RwLock`。
- **MUST NOT**：用同一把 `tokio::sync::Mutex` 同时保护「慢速网络 I/O」与「快速只读缓存」。正确模式：`fetch_gate` 串行化外部拉取 + `RwLock` 缓存供只读接口零等待读取（参照 `QuotaService`：`GET /api/quota` 永不触发外部 HTTP 或 CLI 子进程）。
- **MUST**：在 `async fn` 路由处理器或异步任务中执行同步磁盘/SQLite 操作时，必须通过 `tokio::task::spawn_blocking` 卸载到阻塞线程池。
- **MUST**：所有 SQLite 连接（含外部库如 `cc-switch.db`）打开后必须配置 `busy_timeout(Duration::from_secs(5))`；自管写库必须开启 `WAL`（写库另加 `foreign_keys = ON`）并以事务性 `user_version` 迁移；`usage.sqlite3` 保持 1 条写连接 + 最多 2 条只读连接（`READER_POOL_CAPACITY = 2`，Writer `cache_size = -8192`、Reader `-4096`），`quota.sqlite3` 保持 1 写 + 1 读；会话列表查询必须先分页再关联详情。
- **MUST**：远端摘要内容哈希（`Summary::content_hash()`）仅包含确定性字段（排除每次随机化的 AES-GCM 密文）；所有内存/磁盘缓存（`UsageCache` 摘要 32 / 计数 256 / 基线 16、`SampleIndexCache` 1、`AttributionCache` 8、`extensions/cache.rs`、前端 `quotaSamplesCache` 24）必须有明确容量上限，文本采集器强制单行 16 MiB 防 OOM 守卫。
- **MUST**：所有后台长驻或耗时 `tokio::spawn` 任务（含自动更新下载、SSH 部署、WSL 升级）必须接收从 `LocalServer` 派生的 `CancellationToken`，在服务关闭时可取消并收尾。

---

## 3. 安全、凭据与 HTTP API 契约规范

### 3.1 凭据与秘密零泄露红线

- **MUST NOT**：对包含密钥、令牌、密码、私钥口令或 API Key 的任何结构体派生 `#[derive(Debug)]`；必须手写脱敏 `fmt::Debug`，把敏感字段输出为 `"[REDACTED]"`（现有范例：`ProvisionRequest`、`InstallSshKeyRequest`、`AppSettings`、`AppSettingsPatch`）。
- **MUST**：SSH 临时密码与加密私钥口令仅允许通过 `AskPassGuard` 进程环境变量（`TOKENPULSE_ASKPASS_SECRET`）传入子进程，绝不写入配置文件、命令行参数、日志或响应体；前端提交、完成或关闭弹窗时必须立即清空内存态字符串。
- **MUST**：对用户配置的外部文件路径与目录，必须校验无控制字符、校验 symlink 风险；`ensure_within_root` 在目标及其父目录均不存在时必须向上回溯至最近存在的祖先目录并验证 `starts_with(root_canon)`。
- **MUST**：所有转发给远端节点的 HTTP 查询参数必须使用 `reqwest::Url::query_pairs_mut()` 或标准 percent-encoding，**严禁**手工 `format!("accountKey={a}")` 拼接。
- **MUST**：SSH 目标参数（`host` / `user` / `identityFile`）必须在所有写入与执行入口（`peers_put`、`provision_post`、`install_ssh_key_post`）即时调用 `validate_ssh_target`。

### 3.2 HTTP API 统一契约

- **MUST**：本地服务仅绑定 `127.0.0.1`；`loopback_only` 中间件对所有请求校验 `Host` 与 URI authority 必须为 `127.0.0.1:<port>`（否则 `421`），对所有 `POST / PUT / PATCH / DELETE` 校验携带的 `Origin` 为同一回环源（否则 `403 forbidden_origin`；无 `Origin` 的 CLI 请求放行），并为 `/api/*` 注入 `Cache-Control: no-store` 与 CSP 头。
- **MUST**：旧库只读模式（`DORAMONITOR_REWRITE_LEGACY_DB` / `is_legacy()`）下，所有写路由返回 `403 { "error": "read_only" }`；仅 `POST /api/admin/shutdown` 与 `POST /api/usage/refresh`（后者返回 `queued: false`）为生命周期例外。该模式下不启动采集 worker、额度采样、同步、CC Switch 与 RemoteNode 独立监听。
- **MUST**：所有错误响应统一返回 JSON `{ "error": "snake_case_error_code" }`（可附 `message`）；错误码为稳定的静态标识符。
- **MUST NOT**：在 HTTP 错误响应中直接透传原始 `anyhow::Error` 字符串、本机绝对路径或带 ANSI 颜色转义码的终端输出；所有外部命令 stderr 展示前必须先剥离 ANSI CSI 转义序列。
- **MUST**：语义一致的 HTTP 动词与状态码：`GET` 严格无副作用；`PUT` 幂等全量替换配置/列表；`POST` 触发动作、任务或 RPC；业务失败使用 `4xx/5xx`，仅轮询任务状态对象允许 `200` 携带 `running / ok / error` 状态机。完整端点与错误码见 [HTTP API](./api.md)。
- **MUST**：`RemoteNode` 独立监听端口仅允许 `GET`，唯一写例外为 `POST /api/remote/quota/config`（受控远端额度配置写入），该路由必须校验 `!is_legacy()`；鉴权为 `X-Dora-Session-Token` 的恒定时间 HMAC 校验。`/api/remote/health` 文案与 `docs/api.md` / `docs/privacy.md` / `docs/sync.md` 必须明确区分「数据采集只读」与该受控写入。

---

## 4. 前端 UI 与设计系统红线

以下为红线级要求；完整规范（表面层级、字阶、容器断点表、组件 props、动效时长、排障清单）见 [docs/frontend-design-system.md](./frontend-design-system.md)。

### 4.1 主题、表面与样式单源

- **MUST**：`frontend/src/styles.css` 为唯一全局样式入口，布局样式按页面拆分并归口在同级样式文件（如 `frontend/src/pages/usageLayout.css`）；严禁另建重复入口文件。
- **MUST**：持久结构底色最多两层：L0 冷灰画布 `--background`，L1 比画布更亮的 `.tp-well`（12px 圆角、`--well-ring` 发丝边、模块间距 16px）。画布禁用纹理和大面积渐变；仅额度页账号卡允许通过 `--glow-a` 叠加极淡工具色微光与 `30×30px` 图标底座。
- **MUST NOT**：在 `.tp-well` 内套用第二个 well、带边框的 `bg-card` 或 `bg-secondary/*` 分组；内部列表用透明行、留白和分割线组织。仅浮层（下拉、`HoverCard`、`Modal`、Tooltip）使用 `--shadow-panel`。
- **MUST NOT**：在组件 TSX 中手写 Tailwind 原始调色板类或硬编码业务 Hex 颜色；所有语义色、工具色、图表色、会员等级徽章色必须定义在 `styles.css` 的 CSS 变量中，成对定义于 `:root` 与 `:root.light`，并登记到 [design-colors.md](./design-colors.md)。
- **MUST**：主题切换同时维护 `html` 上的 `.light` 与 `.dark` 类。

### 4.2 响应式容器与卡片布局

- **MUST**：所有账号 / 消耗 / 概况网格容器使用 `items-start` 并由内容自然定高；**严禁** `items-stretch` + `h-full` + `flex-1 justify-evenly` 强行拉齐卡片。
- **MUST**：按自身容器宽度排布列数时使用 CSS Container Query（容器名：`usage` / `sum` / `quota` / `accounts` / `acard` / `qwin` / `qcard` / `qdetail` / `qtrend` / `qconfig` / `tl` / `settings`），区间条件必须严格互斥或以基础样式作为回退；新增容器须登记到设计系统 §4.3。
- **MUST NOT**：按卡片数余数（`total % 3`）添加 `col-span-*` 拉宽单张卡片；不足一行的留白应自然留空或使用同级 `.tp-well` 补位卡（`QuotaIdleTile`）。
- **MUST**：变长条目列表使用 `auto-fill`，**禁止** `auto-fit`（少量条目会被无限拉宽）。

### 4.3 强制组件原语

| 控件类别 | 禁止使用（MUST NOT） | 必须使用（MUST） |
| --- | --- | --- |
| 单选下拉 | 原生 `<select>` | `SingleSelect`（`FilterDropdown.tsx`） |
| 多选筛选 | 手写下拉 / 原生控件 | `FilterDropdown`（计数右对齐，无括号拼接） |
| 布尔开关 | 原生 `<input type="checkbox">` / `<input type="radio">` | `Switch`（`components/Switch.tsx`） |
| 分段切换 | 手写按钮条 | `SegmentedTabs`（`SegmentedControl.tsx`） |
| 弹窗 / 确认框 | `window.confirm/alert/prompt`；无 `role="dialog"` 的手写浮层 | `Modal`（`createPortal` + 栈式 `inert` + 焦点闭环与恢复 + `--overlay-scrim` 遮罩） |
| 富信息悬停提示 | 原生 `title` 承载多行 / 路径 / 时间戳 | `HoverCard`（Portal + `aria-describedby` + 视口防裁切） |

- **MUST**：按钮、输入框与筛选触发器共用 `Button` / `FilterTrigger` / `Input` / `SettingRow`，三档高度：行内 `sm`（24px）、工具栏 `md`（28px）、表单 `lg`（32px）。
- **MUST**：设置页使用 `SettingsLayout`（`SettingsCard` = 一个 `.tp-well` 分组，内含 `SettingRow` 透明行）；额度页配置区 `#quota-config` 为全宽容器并在 `qconfig >= 1080px` 分左右双栏。

### 4.4 排版、数值、动效与无障碍

- **MUST**：文本只使用 `styles.css` 预定义字阶类（`.t-display` / `.t-metric` / `.t-quota-value` / `.t-strong` / `.t-label` / `.t-body` / `.t-caption` / `.t-micro` / `.t-set-*`），用量概况 Hero 主数值为 32px（`-0.03em`）。
- **MUST**：所有动态数值、费用、Token、百分比、耗时、时间戳、计数器必须添加 `.num`（`tabular-nums`）。
- **MUST**：次要元信息（完整账号、精确时刻、完整路径、跨重置计数、完整套餐名、已用百分比）收拢至 `HoverCard`，不在卡片内平铺。
- **MUST**：加载/刷新旋转图标统一使用 `.icon-spin`，禁止 Tailwind `animate-spin`；禁止 `transition-all`，必须显式列举合成层友好属性；每处动效必须提供 `prefers-reduced-motion` 降级；吸顶栏使用不透明实色，禁止常驻 `backdrop-blur`；禁止整页透明度闪烁。
- **MUST**：全站键盘无障碍——「跳至主内容」跳过链接（`<main id="main-content" tabIndex={-1}>`），激活导航 `aria-current="page"`，排序表头 `aria-sort`，禁止无 `focus-visible:ring-*` 替代的裸 `outline-none`，可点击表格行 / 卡片支持键盘触发，破坏性操作（清理工作区、清除密钥、删除账号 / 扩展 / 快照）必须经 `Modal` 二次确认。
- **MUST**：页面级 `sticky` 操作条 / 反馈条 / 侧栏必须同时适配双壳布局：`sticky top-14 [.shell-sidebar_&]:top-0`。
- **MUST**：错误横幅声明 `role="alert"`，异步复制 / 状态提示声明 `aria-live="polite"`，折叠按钮声明 `aria-expanded`，主区块加载态使用 `.skeleton`；技术字段关闭 `spellCheck`，非认证字段 `autoComplete="off"`，省略号统一使用 `…`。

### 4.5 前台可见性门控、状态与格式化

- **MUST**：所有瞬态提示动画（如新请求高亮）与周期性 `setInterval` 轮询必须检查 `!document.hidden`（瞬态动画还需 `document.hasFocus()`），并在 `visibilitychange` / `focus` 时恢复或补刷。
- **MUST**：长耗时任务（软件更新、远端部署 / 升级、同步）的进度状态必须保存在模块级 store 并由后端状态接口水合，确保切换路由再切回后进度不丢失。
- **MUST**：用量页筛选遵循 `requestedScope` / `displayedScope` 快照保留与 `commitAux` 合批提交（见设计系统 §7.2），禁止在请求期间清空旧数据或卸载图表。
- **MUST**：所有日期时间、相对时间、字节数、货币、TTFT / 速度与 Token 格式化统一收口至 `frontend/src/lib/format.ts`；**严禁**硬编码版本号兜底。
- **MUST**：`localStorage` 新增键统一使用 `tp_` 前缀并通过单一常量读写；现存 `dm_*` 键（`dm_currency`、`dm_theme`、`dm_layout_mode`、`dm_sidebar_collapsed`、`dm_table_density` 等）沿用不改名，禁止两处代码对同一键定义相反默认值。
- **MUST**：所有外部链接统一写为 `<a target="_blank" rel="noopener noreferrer">`；桌面运行时由 `App.tsx` 注册的全局点击拦截（`onExternalAnchorClick`）把 `http(s)` 外链转交 `desktopOpenExternal`，业务组件不得各自调用 `window.open`。
- **SHOULD**：保持 `useI18n()` 与 `format.ts` 语言口径一致，新增页面文案按现有简体中文主规范编写。

### 4.6 核心页面口径

- **用量页 `/usage`**（合并原「总览」与「洞察」，`/` 规范跳转至 `/usage`）：导航统一为 用量 / 额度 / 会话 / 扩展中心 / 设置（`Ctrl+1` 用量、`Ctrl+2` 额度、`Ctrl+3` 会话、`Ctrl+4` 扩展中心、`Ctrl+,` 设置）。热力图由 `/api/usage/query?range=90d&view=daily` 轻量投影供数；请求日志默认 20 条随页面滚动，50 / 100 条时限高滚动。
- **额度页 `/quota`**：不设设备筛选条，直接呈现全部可见设备；同账号跨设备自动合并；`GET /api/quota` 永远保持纯本地缓存只读；数据源未上报的窗口以结构化 `MissingQuotaSlot` 表达，**严禁**伪造 `0%` 或孤立 `—`；**严禁**在消耗卡或 `HoverCard` 中展示「跨重置」标记或「累计」前缀。
- **多视口基线**：全站卡片布局须在 `1920px`、`1440px`、`1280px`、`960px`、`390px` 视口及侧栏 / 顶栏双外壳下保持零横向溢出与元素零裁切。

---

## 5. 核心业务域与构建发布规范

### 5.1 工具采集器与 WSL 数据边界

- **MUST**：任何可能在使用期间新建会话 / 子目录的工具，目录发现必须在扫描期动态展开，不得仅依赖启动期一次性 `is_dir()` 静默门控；WSL 发行版探测必须同时兼容 `\\wsl.localhost\<distro>` 与 `\\wsl$\<distro>`。
- **MUST**：所有读取第三方工具 SQLite 数据库的采集器（`antigravity`、`zcode` 及未来新增工具）必须共享 `crates/dm-collect/src/sqlite.rs` 的安全只读封装：无 WAL 时以 `immutable=1` URI 只读打开，遇锁或 WSL 9P 报错时复制主库及 `-wal` / `-shm` 到私有临时目录读取。
- **MUST**：保持 4 桶互斥 `Tokens` 口径（`input_other`、`output`、`input_cache_read`、`input_cache_creation` 不重复计入缓存）与 5 类互不重叠的 `usage_key` 前缀命名空间；凡改变入库语义或拆分逻辑的修改必须递增 `PARSER_VERSION`。
- **MUST**：清晰划清「本地 WSL UNC 直读」与「远程节点 / SSH 同步」边界：同一 WSL 发行版已作为远程设备接入时，采集器与 MCP/Skills 设备列表均须统一去重。

### 5.2 官方额度与跨设备合并

- **MUST**：`GET /api/quota` 永远保持纯本地缓存只读，严禁触发外部 HTTP 或 CLI 子进程；实验性高风控采集开关（`codexQuotaOauth`、`enableAgyCliQuota`）默认必须为 `false`。
- **MUST**：所有外部额度探针（Codex WHAM API、Kimi API、Antigravity CLI）必须具备请求冷却、失败退避与 HTTP `429 Retry-After` 处理；macOS 上 Antigravity 进程存活检测不得依赖 `/proc`。
- **MUST**：`account_key` 标准化（`openai:<hash>`、`kimi:default:<hash>`、`antigravity:<hash>` 等）及默认账号判定必须收口为 `quota/identity.rs` 的单一辅助函数。
- **MUST**：多设备口径一致——额度消耗查询（`quota_consumption_get`）必须采用统一的多设备样本与用量合并规则（本机 + RemoteNode + 可见的目录同步对端）。

### 5.3 MCP 与 Skills 发现与编辑

- **MUST**：凡 `scan_all` 扫描并展示给用户的 Skill（含嵌套 Skill、软链接 Skill、项目级 Skill、各工具回退目录及斜杠命令），`read_skill_content` 均必须可只读查看（嵌套 / 软链 / 项目级保持 `read_only = true`，并在规范化路径校验后允许读取）。
- **MUST**：所有返回给前端的路径字段统一经 `clean_display_path`（剥离 Windows `\\?\` 前缀）或 `sanitize_remote_display_path`（将远端 `$HOME` 折叠为 `~/`）。
- **MUST**：默认屏蔽各工具内置 / 系统 Skill（点目录、Codex `.system`、无安装来源的内置插件），仅展示用户安装与项目级资产；写操作必须先备份、原子落盘、解析校验失败自动回滚。

### 5.4 远程节点、SSH 跨平台部署与 WSL 升级

- **MUST（支持 Linux + Windows 双远端 SSH）**：远端 SSH 探测不得假设远端默认 Shell 一定是 POSIX `sh`。首次探测若返回 Windows 特征（如 `'sh' is not recognized` / `cmdlet`），**必须**自动切换至 Windows PowerShell（`powershell -NoProfile -NonInteractive -EncodedCommand <UTF16LE-Base64>`）分支：探测远端已安装的 `TokenPulse.exe` / `tokenpulse-cli.exe` 与数据目录、写入 / 复用只读 `RemoteNode` 配置与随机令牌、确保服务运行，并支持直连与内置 SSH 隧道配对。所有 SSH 报错进入 UI 前必须剥离 ANSI 转义序列。
- **MUST（POSIX / WSL 远端命令安全）**：所有 Linux 与 WSL Shell 命令统一经 base64 `wrap_posix_sh` 包装（兼容 `fish` / `csh` / `nushell` 且不污染 stdin）；**严禁**在未编码的 `sh -c` 中执行 `pkill -f 'tokenpulse web'`（会命中自身 argv），应使用 `pkill -x tokenpulse` 或 `[t]okenpulse web` 并配合 `wrap_posix_sh`、超时与 `kill_on_drop`。
- **MUST（远端包完整性与升级一致性）**：远端 / WSL 下载的每一个安装包必须强制通过 `SHA256SUMS.txt` 校验；缓存文件名必须严格使用实际下载到的 `target_ver`；WSL / Linux 升级替换 `~/.local/bin/tokenpulse` 时若已有 `systemd --user` 单元必须检查并更新 `ExecStart=`；`.deb` 解压统一支持 `dpkg-deb` / `bsdtar` / `ar`。
- **MUST（前后端远端状态契约）**：前端统一消费后端权威字段 `outdatedPeerCount` 与 `updateAvailable`。

### 5.5 桌面端、NSIS 自动更新与发布门禁

- **MUST（Windows 静默自动更新五条铁律）**：
  1. 外部更新 PowerShell 进程使用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`，**禁** `DETACHED_PROCESS`。
  2. 传入 `TOKENPULSE_UPDATER_RELAUNCH=1` 让 NSIS `.onInstSuccess` 跳过重复拉起，由更新脚本统一通过 `explorer.exe` + `Start-Process -WindowStyle Normal` 前台重启。
  3. NSIS 宏 `StopRunningTokenPulse` 必须先按 `ParentProcessId` 终止子 `ssh.exe` 隧道进程，再停止 `TokenPulse.exe` / `tokenpulse-cli.exe`；`taskkill` **禁**用 `/T`。
  4. 安装前等待主程序文件独占锁释放，并保留 `rename-on-lock`（`.old` + `Delete /REBOOTOK`）兜底；默认关闭自动创建桌面快捷方式。
  5. 重启校验区分 GUI 进程名 `TokenPulse` 与 CLI 进程名 `tokenpulse-cli`。
- **MUST（单一版本源与 CI 发布门禁）**：所有打包脚本（`scripts/build-*.sh`、`build-setup-windows.ps1`、`installer.nsi`）从根 `Cargo.toml` 解析版本，解析失败必须**快速失败报错**，禁止静默回退到固定版本号；`release.yml` 的 `publish-checksums` 任务要求所有启用平台构建成功后再发布 `SHA256SUMS.txt`；`build-appimage-linux.sh` 必须固定 `appimagetool` 版本与 SHA-256 校验和。

---

## 6. 文档治理与测试规范

### 6.1 绝对红线：零第三方开源致谢与来源引用

- **MUST NOT**：在 `README.md`、`README.en.md`、`CHANGELOG.md`、`docs/*`、关于页面及界面文案中出现任何第三方开源项目致谢、灵感来源或同构归属声明。仅可客观陈述本软件实际支持采集的 AI 工具名称与本地配置文件协议。

### 6.2 文档-代码同步契约

- **MUST**：文档描述必须与当前真实代码一致，禁止凭记忆编造 crate 名称、CLI 命令、依赖库、HTTP 头、CSS 类名或容器断点。
- **MUST**：任何新增 / 修改以下内容的代码提交，必须在同一提交中同步更新对应文档：
  - `routes.rs` / `remote_node.rs` / 各 handler → `docs/api.md`、`docs/privacy.md`、`docs/sync.md`
  - `app_settings.rs` → `docs/configuration.md`、`docs/privacy.md`
  - `dm-cli/src/main.rs` → `docs/cli.md`、`README.md`、`README.en.md`
  - `frontend/src/styles.css` / `usageLayout.css` / `tailwind.config.cjs` 变量与断点 → `docs/design-colors.md`、`docs/frontend-design-system.md`
  - 页面信息架构、组件原语或动效规则变化 → `docs/frontend-design-system.md`、`docs/features.md`
  - 采集器 / 额度重大能力变化 → `docs/tools.md`、`docs/features.md`
- **MUST**：仓库行尾规范统一在 `.gitattributes`（代码 / Markdown / Shell 一律 `eol=lf`，Windows `.bat/.cmd/.ps1` 明确 `eol=crlf`）；根目录 `AGENTS.md` 保存高频红线供 AI 协作自动遵循。

### 6.3 测试门禁

- **MUST**：前端纯逻辑测试统一放在 `frontend/src/**/*.test.ts`（当前 12 个文件、74 个用例），通过 `node --experimental-strip-types --test "frontend/src/**/*.test.ts"` 执行；提交前至少运行 `routing.test.ts`、`quotaPresentation.test.ts`、`heatmapStats.test.ts`，并随每次改动保持 100% 通过。
- **MUST**：所有涉及安全校验、计价算法、布局 / 额度展示纯函数、破坏性文件 / DB 写操作、数据格式解析的模块，每次改逻辑必须附带单测（`dm-core` 计价 / 模型解析、`routes.rs` 安全中间件、`remote_node.rs` 同步校验、`dm-collect` / `dm-store` 解析与分页、`quota` 采样归因与重置检测）。

---

## 7. 待办事项

| 类别 | 说明 |
| --- | --- |
| CI / 发布脚本预检 | `release.yml` 尚缺版本一致性预检（`git tag == v<Cargo.toml> == tauri.conf.json == frontend/package.json`，且 `CHANGELOG.md` 存在对应章节）；Windows 作业解析版本失败时仍回退到固定值 `2.8.0`，应改为快速失败；`appimagetool` 版本固定待补齐 |
| 巨石文件拆分 | 逐步拆分 `remote_provision.rs`、`remote_node.rs`、`usage_query.rs`、`sync/summary.rs`、`dm-store/src/lib.rs`、`RemoteNodePanel.tsx`、`ExtensionsPage.tsx`、`QuotaPage.tsx`，并将现存 21 处 `#[allow(clippy::too_many_lines)]` 收敛为 `#[expect]` |
| 伪调用清理 | 移除 `src-tauri/src/autostart.rs` 的 `_keep_pathbuf` 与 `crates/dm-server/src/http_download.rs` 的 `let _ = has_env_proxy();`，改为精确 `#[cfg]` 门控 |
| 测试补齐 | 继续扩充 `routes.rs`、`remote_node.rs`、`SafeMarkdown.tsx` 的覆盖；CI 当前只运行 `routing.test.ts`，应改为全量前端测试 |
| 仓库治理 | 补充 `rust-toolchain.toml`；`tsconfig.json` 开启未使用检查 |
| 旧 `localStorage` 键 | `dm_*` 前缀键平滑迁移到 `tp_*` 前缀 |
