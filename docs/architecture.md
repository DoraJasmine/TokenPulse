# 架构总览与数据流

本文描述 **TokenPulse**（Rust 2024 + Tauri v2 + React 19）的整体架构：数据从各 AI 编程工具的本地日志/数据库出发，经增量采集、SQLite WAL 行存账本、实时文件系统监听与多设备远程摘要合并，最终呈现在跨平台 Tauri 桌面客户端、本地 Web 仪表盘和原生 CLI 中。

## 1. 一图看懂

```text
 ┌────────────────────────── 本机数据源（只读） ──────────────────────────┐
 │  Kimi Code        ~/.kimi-code/sessions/**/wire.jsonl                 │
 │  ZCode            ~/.zcode/cli/db/db.sqlite          (SQLite 只读)     │
 │  Codex            ~/.codex/{sessions,archived_sessions}/** (.zst)     │
 │  Claude Code      ~/.claude/projects/**/*.jsonl                       │
 │  Oh My Pi (omp)   ~/.omp/agent/sessions/** (兼容旧 ~/.pi/agent)        │
 │  Antigravity      ~/.gemini/{antigravity,antigravity-cli}/conversations│
 │  dsh              ~/.dsh/sessions/**  (.jsonl.zstd 多帧)               │
 │  Grok Build       ~/.grok/agent-host/sessions/*/usage.json + cursor   │
 │  + 可选 Windows 侧直接读取 WSL2 发行版路径（按需探测，支持被对端覆盖）   │
 └──────────────────────────────┬────────────────────────────────────────┘
                                │ dm-collect (增量文件戳 + 故障隔离)
                                ▼
 ┌─────────────────── 存储与后台引擎 (dm-store + dm-server) ──────────────┐
 │  ~/.tokenpulse/usage.sqlite3 (SQLite WAL, bundled rusqlite)           │
 │  ├─ 增量入库 + 跨文件去重 + 工作区归一化 + 逐笔记录/会话索引            │
 │  ├─ watcher.rs (原生 FS 监听 + 轮询回退 + CancellationToken 优雅重载)   │
 │  ├─ pricing (CNY 单一内部账本，查询时按最新价目现算费用)                │
 │  ├─ quota (Kimi / Codex / Antigravity 额度采样)                          │
 │  ├─ remote_node + remote_provision                                     │
 │  │   ├─ 只读节点 (/api/remote/{health,summary,sessions,extensions,quota})│
 │  │   ├─ 后台按配置间隔(默认15s)并发拉取远端摘要汇入 remote-cache/        │
 │  │   ├─ SSH 一键免 sudo 部署/升级 + TunnelManager 内置加密隧道         │
 │  ├─ sync (可选 Local / WebDAV / SSH 共享目录摘要与脱敏清单同步)         │
 │  ├─ updater + http_download (SHA-256 校验自更新 + 系统代理/断点续传)    │
 │  └─ ccswitch (时间水位线幂等桥接 cc-switch.db)                         │
 └──────────────────────────────┬────────────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────────┐
        ▼                       ▼                           ▼
 ┌───────────────────┐   ┌─────────────────┐        ┌───────────────────┐
 │ TokenPulse 桌面端  │   │ tokenpulse CLI  │        │ 浏览器 Web 访问    │
 │ (Win / Linux)     │   │ (dm-cli)        │        │ 127.0.0.1:3847    │
 │ 内嵌 Axum + 托盘   │   │ web/status/sync │        │ SSE /api/events   │
 │ 窗口记忆 + 单实例  │   │ tools/usage/ccs │        │ 内嵌 frontend/dist│
 └───────────────────┘   └─────────────────┘        └───────────────────┘
```

## 2. 技术栈与 Workspace 分层

项目采用标准 Cargo Workspace（Rust Edition 2024，MSRV `1.85`）：

| Crate / 目录 | 职责 |
| --- | --- |
| `crates/dm-core` | 核心领域模型（`Tool`、`UsageRecord`、定价引擎、CNY 账本、模型身份解析、Token 四分项与安全脱敏工具） |
| `crates/dm-collect` | 8 款 AI 工具的只读采集器、共享只读 SQLite 快照封装（`sqlite.rs`）、多帧 zstd 解压、16 MiB 单行防 OOM 守卫、会话扫描与安全文本预览重建 |
| `crates/dm-store` | 基于 `rusqlite`（bundled SQLite WAL，受控页缓存与双读连接池）的行存账本 `usage.sqlite3`、独立额度仓储 `quota.sqlite3`（`quota_db/`，原子 Lane 状态机 + 幂等迁移 + 异常隔离表）、Schema 迁移、CTE 先分页后关联查询与对端合并 |
| `crates/dm-server` | Axum HTTP/SSE 服务、内嵌静态资源（`rust-embed`）、原生文件监听（`watcher.rs`）、额度采样、多设备目录同步、`remote_node.rs`（只读节点与共享连接池并发摘要拉取）、`remote_provision.rs`（SSH 一键免 sudo 部署/升级与 `TunnelManager`）、`updater.rs` + `http_download.rs`（软件内自更新）、9 工具 MCP/Skills 托管与 CC Switch 桥接 |
| `crates/dm-cli` | 原生 CLI 入口（有界 Tokio 运行时；Windows 为 `tokenpulse-cli.exe` / `tokenpulse.cmd`，Linux 为 `tokenpulse`，兼容 `doramonitor` 别名）：Web 启停、状态行、离线账本查询、同步与 CC Switch 子命令 |
| `src-tauri` | Tauri v2 桌面壳（Windows `TokenPulse.exe` / Linux `TokenPulse`）：内置 `dm-server`、轻量缓存系统托盘（实时显示今日消费与快捷跳转）、关闭最小化到托盘、窗口几何记忆（`window_state.rs`）、开机自启（`autostart.rs`）、Windows 单实例互斥锁唤醒与 WebView2 内存/休眠管理（`webview_memory.rs`） |
| `frontend/` | React 19 + TypeScript + Vite 6 + Tailwind CSS 3 SPA（路由级 `React.lazy` 按需分包，版本从根 `Cargo.toml` 注入），构建产物 `frontend/dist` 编译期直接嵌入 `dm-server` |

## 3. 核心数据流与设计不变量

### 3.1 增量采集与实时文件监听

- **文件监听 + 轮询混合**：`watcher.rs` 对本地目录启用原生文件系统事件监听（防抖批处理），对轮询型数据源（如 SQLite/WSL UNC 路径）自动启用定时轮询（30 秒）与可配置的兜底全量巡检（默认 300 秒）；修改数据源或 WSL 设置触发 `ReloadSources` 时，通过独立子 `CancellationToken` 安全停止旧监听线程再重建。
- **增量文件戳与故障隔离**：单个工具目录缺失或某行日志损坏仅记入诊断信息，不影响其余工具采集。
- **全量行存 SQLite 账本**：`~/.tokenpulse/usage.sqlite3`（启动时若存在历史 `~/.doramonitor-rewrite/` 会自动原子迁移）持久化逐请求记录与索引；不持久化静态费用，所有费用在查询阶段按当前官方价目 + `pricing.json` 自定义覆盖实时计算——修改价格或汇率即时回溯全部历史，无需清空数据库。

#### 平均 TTFT 预聚合

V12 迁移从已有 `usage_records` 重建 `usage_daily_rollups`，无需重扫日志。每个分组保存有效首字延迟总毫秒数 `ttft_sum_ms`、有效样本数 `ttft_count` 和其中的估算样本数 `ttft_approx_count`。后续增量更新沿用同一套[样本规则](./tools.md#首字延迟采样)。

查询先在 `Totals` 中分别累加三项，再用延迟总和除以有效样本数，避免给采样量不同的日期或设备相同权重。若日汇总分组跨越 `[from, to)` 边界，该日回查逐笔记录。只读旧库缺少这三列时，日汇总按零样本处理。查询结果通过 `avgTtftMs`、`avgTtftApprox` 和 `ttftSampleCount` 暴露[均值与采样信息](./api.md#平均-ttft)。

### 3.2 内部 CNY 单一账本

- 所有厂商价格在计算层统一换算为内部 CNY 账本（`costCny`）；美元计价模型在计价时按用户配置的 `fxRate` 换算一次。
- 前端与托盘可在 CNY / USD 之间即时切换，变更持久化到 `PUT /api/settings/app`，保证桌面端、Web 界面与 `tokenpulse status` 币种一致。

### 3.3 双源隔离的多设备缓存与 RemoteNode

TokenPulse 的 `PeerCache`（`sync/cache.rs`）维护两份独立持久化且自动合并去重的对端缓存，互不覆盖：

1. **RemoteNode 实时直连与 SSH 隧道（推荐，`remote-cache/remote-peers-v7.json`）**：
   - 在「设置 → 多设备与远程」通过 **SSH 一键部署**（免 `sudo`，支持直连模式与内置 `ssh -N -L` 加密隧道，远端服务器无需访问 GitHub）或配对码接入远程设备。
   - 本地后台任务按配置间隔（默认 **15 秒**，以及配对、编辑、手动刷新时）经共享 `reqwest::Client` 连接池以受控并发（`buffer_unordered(3)`）拉取对端 `GET /api/remote/summary` 与 `GET /api/remote/health`，基于确定性内容哈希去重写入缓存（排除 AES-GCM 随机密文避免无效落盘）并经 SSE 推送刷新——**无需配置任何共享目录或网盘**，远程设备即自动汇入统一「用量」页（趋势、90 天热力图、工作区、近 7 天逐笔请求日志）与实时官方额度观测。
   - 同时通过点对点代理实时查看对端的会话全文预览、官方额度与 MCP/Skills，并自动比对远端版本号支持一键升级远端服务。
2. **目录摘要同步（可选，`remote-cache/peers-v7.json`）**：
   - 适合离线或单向共享存储场景，通过本地共享目录、SSH/SCP 或 WebDAV 交换 `<device>.json` 聚合摘要与 `<device>.mcp-skills.json` 脱敏清单，支持标准 / 严格隐私 / 自定义 7 项隐私开关和工作区 `scrypt + AES-256-GCM` 加密。

`sync/summary` 在聚合单元的 `ft`（首字延迟总毫秒数）之外增加可选的 `fc`（有效样本数）和 `fa`（估算样本数）。合并时只有 `ft` 和 `fc` 均为正的单元才贡献平均 TTFT。旧摘要缺少 `fc` 仍可同步其他用量，缺少 `fa` 时估算样本数按零处理。

### 3.4 前端路由与实时推送

- 前端通过 `/api/events` 建立 SSE 长连接，后端在采集入库、远程摘要更新、同步进度、扩展修改与设置保存后推送轻量事件，前端按需刷新视图；窗口从长期隐藏或系统休眠恢复可见时（`visibilitychange`），自动按需重连 SSE 并派发 `dm:wake` 补刷状态（额度快照/倒计时、扩展清单、同步状态）。
- URL 路由与跨页筛选由 `frontend/src/lib/routing.ts` 统一编解码，支持深链直达 `/`、`/usage`、`/quota`、`/sessions`、`/sessions/:tool/:id`、`/extensions`、`/settings?section=general|prices|tools|sync|integrations|about` 及兼容旧路径 `/mcp`、`/skills`、`/tools`、`/sync`。

### 3.5 性能、内存与安装包体控制

- **Windows WebView2 内存与休眠生命周期（不销毁窗口）**：`src-tauri/src/webview_memory.rs` 在创建主窗口时通过 `additional_browser_args` 保留默认特性禁用（`msWebOOUI`、`msPdfOOUI`、`msSmartScreenProtection`）并关闭本地仪表盘无需的后台浏览器子系统，同时限制 `--renderer-process-limit=1`、`--disk-cache-size=10485760` 与 `--js-flags=--max-old-space-size=128`。最小化时将 WebView2 设为低内存模式（`SetMemoryUsageTargetLevel(LOW)`）；关闭/点击托盘退至后台时保留窗口现场，先设为不可见与低内存模式，在持续隐藏 2 秒后调用 `ICoreWebView2_3::TrySuspend` 冻结渲染进程，唤醒时优先 `Resume` 恢复，实现 0ms 秒开且不丢页面状态。
- **SQLite 内存与查询优化**：`dm-store` 将 Writer 页缓存限制为 `-8192`（8 MiB）、Reader 页缓存限制为 `-4096`（4 MiB）且读连接池上限为 `2`（总页缓存预算约 16 MiB）；会话列表查询采用 CTE 先分页再关联详情并按批定价，避免大库全表扫描。
- **采集器与缓存有界化**：第三方工具 SQLite（`zcode` / `antigravity`）共享 `dm-collect/src/sqlite.rs` 只读快照封装（`busy_timeout(5s)` + 锁/WSL 9P 临时副本回退）；文本/JSONL 读取强制 16 MiB 单行防 OOM 守卫与惰性游标解码；后端缓存统一采用 `Arc<Summary>` / `Arc<Value>` 零拷贝共享、`UsageCache` 上限 `32`、远端会话缓存 LRU 上限 `16` 与 `BufWriter` 流式落盘；WSL 发行版列表与托盘今日摘要均走短 TTL 缓存。
- **前端按需加载与隐藏态缓存释放**：5 个主页面（用量 / 额度 / 会话 / 扩展中心 / 设置）均通过 `React.lazy` + `Suspense` 实现路由级代码分割（首屏入口 JS 压缩至 ~322 KB）；额度页前端缓存限制为 12 份快照 / 24 份采样；用量页热力图使用 90 天专用轻查询（纯逻辑抽离于 `heatmapStats.ts`），避免全量拉取；页面各卡片网格采用按内容定高的 CSS `@container` 响应式容器（`usage`、`sum`、`quota`、`accounts`、`qcard`、`acard`、`tl`）适配 1920 / 1440 / 1280 / 960 / 390px 视口；当页面隐藏超过 1.5 秒时自动通过 `dm:prune-caches` 释放非当前页的模块级快照及大列表采样缓存（保留当前页视图状态与新请求高亮基线 `seenLogsByScope`），便于挂起前由 V8 回收。
- **产物体积控制**：根目录 `Cargo.toml` 统一启用 `[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`codegen-units = 1`、`strip = "symbols"`），Windows NSIS 安装包启用 `SetCompressorDictSize 64`。

## 4. 目录结构速查

```text
TokenPulse/
├─ Cargo.toml                # Rust Workspace 配置（Edition 2024）
├─ assets/                   # 品牌图标（tokenpulse.svg / .png / .ico）与 README 界面截图
├─ crates/
│  ├─ dm-core/               # 领域模型、价目表、CNY 账本、模型身份解析
│  ├─ dm-collect/            # 8 款 AI 工具增量采集器与会话解析/脱敏预览
│  ├─ dm-store/              # usage.sqlite3 账本 + quota.sqlite3 独立额度仓储、迁移与游标分页
│  ├─ dm-server/             # Axum HTTP/SSE、Watcher、模块化 quota/*（identity/probe/index/consumption/capacity/project/collect/store/legacy）、Sync、RemoteNode、RemoteProvision、Updater、MCP/Skills、Kimi/CCSwitch
│  └─ dm-cli/                # tokenpulse CLI 入口
├─ src-tauri/                # Tauri v2 桌面端（Windows / Linux、托盘、窗口记忆、自启）
├─ frontend/                 # React 19 + TypeScript + Vite 6 + Tailwind CSS SPA
│  ├─ src/App.tsx            # 应用壳、桌面侧栏/顶栏、SSE 订阅、路由同步
│  ├─ src/pages/             # UsagePage / QuotaPage / SessionsPage / ExtensionsPage / SettingsPage + usageLayout.css
│  ├─ src/components/        # DesktopShell / CommandPalette / TrendAreaChart / ActivityHeatmap / InsightTables / usage/* / quota/{QuotaConsumptionSection,QuotaIdleTile,QuotaLinearMeter,QuotaResetTimeline,QuotaDetails} / RemoteNodePanel / SyncSettingsPanel / UpdatePanel / AboutPanel 等
│  └─ src/lib/               # api.ts / routing.ts / format.ts / quota.ts / quotaPresentation.ts / heatmapStats.ts / updater.ts / desktop.ts
├─ scripts/                  # Windows (NSIS/安装/启动) 与 Linux (.deb/.rpm/.AppImage/.tar.gz/安装/启动) 脚本
└─ docs/                     # 本文档中心
```
