# 架构总览与数据流

本文描述 **TokenPulse**（Rust 2024 + Tauri v2 + React 19）的整体架构：数据从各 AI 编程工具的本地日志/数据库出发，经增量采集、SQLite WAL 行存账本、实时文件系统监听与多设备远程摘要合并，最终呈现在跨平台 Tauri 桌面客户端、本地 Web 仪表盘和原生 CLI 中。HTTP 契约见 [HTTP API](./api.md)，前端结构与设计规范见 [前端设计系统](./frontend-design-system.md)。

## 1. 一图看懂

```text
 ┌────────────────────────── 本机数据源（只读） ──────────────────────────┐
 │  Kimi Code        ~/.kimi-code/sessions/**/wire.jsonl                 │
 │  ZCode            ~/.zcode/cli/db/db.sqlite          (SQLite 只读)     │
 │  Codex            ~/.codex/{sessions,archived_sessions}** (.zst)     │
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
 │  ├─ 13 版 Schema 迁移 + 跨文件去重 + 工作区归一化 + 逐笔记录/会话索引    │
 │  ├─ usage_daily_rollups 日汇总（含 TTFT / 速度预聚合）                  │
 │  ~/.tokenpulse/quota.sqlite3 (独立额度仓储，WAL 读写分离)               │
 │  ├─ quota_db/：账号、Lane、迁移、采样、别名、隔离表                      │
 │  ├─ watcher.rs (原生 FS 监听 + 300ms/1s 防抖 + 轮询回退 + 取消令牌)     │
 │  ├─ pricing (CNY 单一内部账本，查询时按最新价目现算费用)                │
 │  ├─ quota/* (identity / probe / index / consumption / project / …)     │
 │  ├─ remote_node + remote_provision                                     │
 │  │   ├─ 只读节点 (/api/remote/{health,summary,sessions,extensions,quota…})│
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
 │ 内嵌 Axum + 托盘   │   │ web/status/     │        │ SSE /api/events   │
 │ 窗口记忆 + 单实例  │   │ sync/tools/     │        │ 内嵌 frontend/dist│
 │                   │   │ usage/ccswitch  │                        │
 └───────────────────┘   └─────────────────┘        └───────────────────┘
```

## 2. 技术栈与 Workspace 分层

项目采用标准 Cargo Workspace（Rust Edition 2024，`rust-version = "1.85"`，`resolver = "3"`）；版本号唯一来源为根 `Cargo.toml` 的 `[workspace.package].version`。全部 6 个成员 crate 继承 `[lints] workspace = true`（`unsafe_code = "warn"`、`clippy::all = "warn"`、`clippy::pedantic = "warn"`）。

| Crate / 目录 | 依赖 | 职责 |
| --- | --- | --- |
| `crates/dm-core` | 无内部依赖 | 核心领域模型（`Tool`、`UsageRecord`）、定价引擎（`pricing.rs`）、CNY 账本、模型身份解析、Token 四分项与安全脱敏工具。零 I/O、零数据库、零异步。 |
| `crates/dm-collect` | `dm-core` | 8 款 AI 工具的只读采集器（`claude` / `codex` / `cursor` / `kimi` / `omp` / `zcode` / `antigravity` / `dsh`）、数据源注册表 `source.rs`（`SOURCES`：默认目录、环境变量覆盖、`Layout`、解析器类型）、流式转录游标 `transcript.rs`、共享只读 SQLite 快照封装（`sqlite.rs`）、多帧 zstd 解压（`codec.rs`）、16 MiB 单行防 OOM 守卫、模型身份归一（`identity.rs`）。 |
| `crates/dm-store` | `dm-core` | 基于 `rusqlite`（bundled SQLite）的行存账本 `usage.sqlite3`（1 条写连接 + 最多 2 条只读连接）、独立额度仓储 `quota.sqlite3`（`quota_db/`：`quota_accounts` / `quota_lanes` / `quota_transitions` / `quota_samples` / `quota_aliases` / `quota_quarantine` / `quota_migrations` / `quota_settings`）、13 版 Schema 迁移、日汇总 `usage_daily_rollups`、会话索引（`sessions.rs`、`sessions/aliases.rs`、`sessions/host_links.rs`）、外部桌面宿主只读适配（`desktop_host.rs`）与流式用量归因（`quota_usage.rs`）。 |
| `crates/dm-server` | `dm-collect`、`dm-core`、`dm-store` | Axum HTTP/SSE 服务、内嵌静态资源（`rust-embed`，`frontend/dist`）、原生文件监听（`watcher.rs`）、用量查询与缓存（`usage.rs`、`usage_query.rs`、`usage_cache.rs`、`usage_paths.rs`）、额度模块 `quota/*`、多设备目录同步 `sync/*`、`remote_node.rs`（只读节点、对端代理、共享连接池并发摘要拉取）、`remote_provision.rs`（SSH 一键免 sudo 部署/升级、`TunnelManager`、WSL 升级）、`updater.rs` + `http_download.rs`（软件内自更新）、9 工具 MCP/Skills 托管 `extensions/*`、Kimi 配置与会话写操作、CC Switch 桥接。 |
| `crates/dm-cli` | `dm-server` | 原生 CLI 入口 `tokenpulse-cli`（子命令 `web` / `status` / `stop` / `tools` / `sync` / `ccswitch` / `usage`；有界 Tokio 运行时）。 |
| `src-tauri`（包名 `dm-desktop`，二进制 `TokenPulse`） | `dm-server` | Tauri v2 桌面壳：内置 `LocalServer`、系统托盘、关闭最小化到托盘、窗口几何记忆（`window_state.rs`，最小 `960×620`）、开机自启（`autostart.rs`）、单实例（`single_instance.rs`：Windows 命名互斥锁 `Local\TokenPulseSingleInstance`，其他平台 `tokenpulse-desktop.lock` 文件锁）、Windows WebView2 内存/休眠管理（`webview_memory.rs`）。 |
| `frontend/` | — | React 19 + TypeScript + Vite + Tailwind CSS 3 SPA（路由级 `React.lazy` 按需分包，版本从根 `Cargo.toml` 经 `vite.config.ts` 以 `__APP_VERSION__` 注入），构建产物 `frontend/dist` 编译期直接嵌入 `dm-server`。 |

### 2.1 `dm-server/src/quota/*` 模块拆分

| 文件 | 职责 |
| --- | --- |
| `mod.rs` | 子模块装配、共享 DTO（`ProviderQuota`、`QuotaWindow`、`ResetCredits`、`ResetCreditExpiry`、`ResetCreditDetailState`）、`QuotaService` 结构体与 handler 再导出；常量 `SAMPLE_INTERVAL = 60s`、`FETCH_CACHE_TTL = 60s`、`PEER_QUOTAS_STALE_SECS = 30`。 |
| `service.rs` | `QuotaService` 生命周期：`run_sampler` 定时采样、`sample_once`、`current_providers`、远端对端额度/采样缓存。 |
| `store.rs` | 对 `dm_store::quota_db::QuotaStore` 的 DTO 适配层（`apply_provider`、`archive_provider`、`read_cached_provider`、`query_providers`、`samples_since`、隐藏卡同步）。 |
| `identity.rs` | 账号身份编解码与入库闸门：`Provider`、`AccountIdentity`、`AccountRef`、`IdentityError`、`source_requires_verified`、`ingest_account`。 |
| `probe.rs` | 探测结果类型：`LaneId`、`Origin`、`ValidProbe`、`SignedOutEvidence`、`ProbeFailure`、`ProbeOutcome`。 |
| `collect.rs` | 各来源 HTTP/rollout 采集器（`fetch_codex`、`fetch_kimi`、`fetch_named_kimi_account` 等）。 |
| `antigravity.rs`、`antigravity/acp.rs`、`antigravity/identity.rs` | Antigravity Hub RPC / WSL IDE 转发 / `agy` CLI 采集、沙箱化 JSON-RPC 成员等级探测、只读账号身份提取。 |
| `kimi_auth.rs` | Kimi OAuth JWT 解码与串行化令牌刷新（`ResolvedKimiAuth`）。 |
| `index.rs` | 采样归一化、去重、隔离过滤与查找：`SampleBucket`、`ResolvedSample`、`ResolvedSampleIndex`。 |
| `samples.rs` | 自动采样滞回规则（变化 `>= 0.05%`、重置时刻变化或距上次写入 `>= 10 分钟` 时落盘）与同步导出。 |
| `estimator.rs` | 已观测额度消耗增量计算：`QuotaSample`、`UsageEntry`、`QuotaConsumptionQuery`、`QuotaConsumptionItem`、`compute_quota_consumption`。仅服务于 `/api/quota/consumption` 与 `/api/quota/samples`，不包含任何容量预测逻辑。 |
| `consumption.rs` | `quota_consumption_get` / `quota_samples_get` handler、`ConsumptionQuery`、`SamplesQuery`、`SampleIndexCache`（容量 1）与 `AttributionCache`（容量 8）。 |
| `project.rs` | `quota_get` / `quota_refresh_post` / `quota_historical_remove_post` handler、历史切换账号归档收集（`collect_historical_providers`）、`peer-quotas-cache.json` 持久化与跨设备合并（`build_quota_response`）。 |
| `legacy.rs` | 一次性迁移：把 SQLite 之前的 JSON/JSONL 额度数据导入 `QuotaStore`。 |

三个核心类型定义（以源码为准）：

```rust
// crates/dm-server/src/quota/identity.rs
pub(crate) enum AccountIdentity {
    Verified { provider: Provider, subject: SubjectHash },
    Named { provider: Provider, slug: AccountSlug },
    Credential { provider: Provider, fingerprint: CredentialFingerprint },
    DeviceLocal { provider: Provider, namespace: LocalNamespace },
}
// crates/dm-server/src/quota/probe.rs
pub(crate) enum ProbeOutcome {
    Valid(ValidProbe),
    SignedOut(SignedOutEvidence),
    Unavailable(ProbeFailure),
}
// crates/dm-server/src/quota/index.rs
pub(crate) struct ResolvedSampleIndex {
    samples: Vec<ResolvedSample>,
    by_bucket: BTreeMap<SampleBucket, Vec<usize>>,
    series_heads: Vec<usize>,
    by_key: BTreeMap<String, BTreeMap<String, BTreeSet<SampleBucket>>>,
}
```

## 3. 核心数据流与设计不变量

### 3.1 增量采集与实时文件监听

- **文件监听 + 轮询混合**（`crates/dm-server/src/watcher.rs`、`usage.rs`）：
  - 原生文件系统事件按 `DEBOUNCE_QUIET = 300ms`（静默窗口）与 `DEBOUNCE_MAX_WAIT = 1s`（自首事件起最长等待）合并成批后触发增量重扫；`ROOT_SYNC_INTERVAL = 5s` 周期性自愈监听根目录。
  - 不支持原生监听或根路径为 `\\wsl$\` / `\\wsl.localhost\` UNC 的来源按 `POLLED_TOOL_INTERVAL = 10s` 轮询；另有可配置的兜底全量巡检 `fallback_interval_sec`（默认 300 秒，夹取到 `15..=3600`）。
  - 修改数据源或 WSL 设置触发 `ReloadSources` 时，通过独立子 `CancellationToken` 安全停止旧监听线程再重建。
- **增量文件戳与故障隔离**：单个工具目录缺失或某行日志损坏仅记入诊断信息（`SourceUnavailable`），不影响其余工具采集。
- **全量行存 SQLite 账本**：`~/.tokenpulse/usage.sqlite3`（启动时若存在历史 `~/.doramonitor-rewrite/` 且未设置环境变量覆盖时会一次性迁移）持久化逐请求记录与索引；不持久化静态费用，所有费用在查询阶段按当前官方价目 + `pricing.json` 自定义覆盖实时计算——修改价格或汇率即时回溯全部历史，无需清空数据库。
- **写连接与读连接分离**：1 条 `Writer` 连接（`journal_mode = WAL`、`synchronous = NORMAL`、`cache_size = -8192`）承担全部写入；`Reader` 池上限 `READER_POOL_CAPACITY = 2`（`SQLITE_OPEN_READ_ONLY`、`query_only = ON`、`cache_size = -4096`）。所有连接均设置 `busy_timeout(5s)`。账本目录由 `usage.lock` 独占保护。

#### Schema 迁移序列（`crates/dm-store/src/lib.rs` `MIGRATIONS`）

| 版本 | 名称 | 内容 |
| --- | --- | --- |
| V1 | `SCHEMA_V1` | `usage_records`、`idx_usage_day`、`idx_usage_time`、`event_counts` |
| V2 | `COLLECTOR_CACHE_V2` | `scan_state`、`scan_files` |
| V3 | `RECORD_METADATA_V3` | 元数据/计时/积分列、`idx_usage_workspace_day`、`idx_usage_session` |
| V4 | `KEYED_USAGE_V4` | `record_key`、`latency_approx`、`idx_usage_record_key` |
| V5 | `sessions::MIGRATION` | `session_scope`、`session_id`、`session_index` |
| V6 | `USAGE_GROUP_V6` | 以 `usage_group!(credits)` 重建 `idx_usage_day` |
| V7 | `ROLLUPS_V7` | 创建并回填 `usage_daily_rollups` 及 3 个索引 |
| V8 | `delta::MIGRATION` | `source_config_state`、`source_files`、`record_conflicts`、`session_observations`、`file_event_counts`、`cursor_account_cells` |
| V9 | `SPEED_AND_EFFORT_V9` | `reasoning_effort`、`speed_output`、`speed_duration_ms` |
| V10 | `sessions::SESSION_IDENTITIES_V10` | `session_aliases`、`visible_sessions` 视图、会话关系列 |
| V11 | `sessions::SESSION_LINKS_V11` | `session_links` 及查询索引 |
| V12 | `TTFT_ROLLUP_V12` | `ttft_sum_ms`、`ttft_count`、`ttft_approx_count` |
| V13 | `READ_INDEXES_V13` | 只读查询索引：`idx_usage_day_sessions`（部分索引）、`idx_rollups_device`、`idx_session_native_id`、`idx_session_updated`、`idx_session_links_parent` |

#### 平均 TTFT 预聚合

V12 迁移从已有 `usage_records` 重建 `usage_daily_rollups`，无需重扫日志。每个分组保存有效首字延迟总毫秒数 `ttft_sum_ms`、有效样本数 `ttft_count` 和其中的估算样本数 `ttft_approx_count`。后续增量更新沿用同一套[样本规则](./tools.md#首字延迟采样)。

查询先在 `Totals` 中分别累加三项，再用延迟总和除以有效样本数，避免给采样量不同的日期或设备相同权重。若日汇总分组跨越 `[from, to)` 边界，该日回查逐笔记录。只读旧库缺少这三列时，日汇总按零样本处理。查询结果通过 `avgTtftMs`、`avgTtftApprox` 和 `ttftSampleCount` 暴露[均值与采样信息](./api.md#平均-ttft)。

### 3.2 内部 CNY 单一账本

- 所有厂商价格在计算层统一换算为内部 CNY 账本（`costCny`）；美元计价模型在计价时按用户配置的 `fxRate` 换算一次。
- 前端与托盘可在 CNY / USD 之间即时切换，变更持久化到 `PUT /api/settings/app`，保证桌面端、Web 界面与 `tokenpulse status` 币种一致。
- **额度消耗的流式归因**：`Reader::stream_quota_usage`（`crates/dm-store/src/quota_usage.rs`）只读取 `tool, time, model, model_resolved, i, o, cr, cc, cs, cl, req, rate_key, credits, device` 等最小列集，逐行调用 `Pricer::quote` 计算费用并通过 `visit(item, cost)` 回调输出，不经分页、不解析元数据 JSON；`Reader::usage_span` 将 `[from, to]` 夹取到账本中实际存在的最早/最晚时间。

### 3.3 查询投影与缓存隔离

- `UsageQuery::summary_view`（`crates/dm-server/src/usage_query.rs`）把 `view` 参数映射为 `SummaryView::Full`（省略或 `"full"`）或 `SummaryView::Daily`（`"daily"`），其他取值返回 `invalid_view`（HTTP 400）。
- `view=daily` 只计算 `daily[]`（`date`、`totalTokens`、`requests`、`costCny`、`inputOther`、`inputCacheRead`、`inputCacheCreation`），并为 `tools`、`models`、`workspaces`、`dailyByTool`、`dailyByModel`、`toolEvents` 返回空占位；用量页 90 天热力图使用该投影避免全量聚合。
- 缓存键 `SummaryKey { sql_filter: Filter, view: SummaryView }` 包含 `view`，因此完整聚合与日投影永不互相覆盖。`UsageCache`（`usage_cache.rs`）由 `summary`（`LoadCache`，容量 `SUMMARY_CAPACITY = 32`）、`counts`（容量 `COUNT_CAPACITY = 256`）与 `baselines`（容量 `BASELINE_CAPACITY = 16`）组成；`LoadCache` 按 `(key, generation)` 单飞合并并发请求，`pricing.json` 的 mtime/长度变化时整代失效。

### 3.4 双源隔离的多设备缓存与 RemoteNode

`PeerCache`（`sync/cache.rs`）维护两份独立持久化且自动合并去重的对端缓存，互不覆盖：

1. **RemoteNode 实时直连与 SSH 隧道**（`remote-cache/remote-peers-v7.json`）：
   - 在「设置 → 多设备与远程」通过 **SSH 一键部署**（免 `sudo`，支持直连模式与内置 `ssh -N -L` 加密隧道，远端服务器无需访问 GitHub）或配对码接入远程设备。
   - 本地后台任务按配置间隔（`remote_poll_interval_sec` 默认 **15 秒**，夹取到 `5..=3600`；配对、编辑、手动刷新时立即触发）经共享 `reqwest::Client` 连接池以受控并发（`buffer_unordered(3)`）拉取对端 `GET /api/remote/summary` 与 `GET /api/remote/health`，基于确定性内容哈希去重写入缓存并经 SSE 推送刷新——无需配置任何共享目录或网盘，远程设备即自动汇入统一「用量」页与官方额度观测。
   - 对端额度（`GET /api/remote/quota`）单独缓存在 `peer-quotas-cache.json`，`PEER_QUOTAS_STALE_SECS = 30` 秒内视为新鲜。
   - 同时通过点对点代理实时查看对端的会话预览、官方额度与 MCP/Skills，并自动比对远端版本号支持一键升级远端服务。
2. **目录摘要同步**（可选，`remote-cache/peers-v7.json`）：
   - 适合离线或单向共享存储场景。`SyncService` 每 10 秒滴答一次并与 `sync_interval_sec`（默认 300 秒）比较决定是否执行，通过本地共享目录、SSH/SCP 或 WebDAV 交换 `<device>.json` 聚合摘要与 `<device>.mcp-skills.json` 脱敏清单，支持标准 / 严格隐私 / 自定义 7 项隐私开关和工作区 `scrypt + AES-256-GCM` 加密（`ws_crypt.rs`）。

**跨设备额度合并口径**（`quota/project.rs` `build_quota_response`）：合并本机卡片、RemoteNode 实时对端（`remote_peers`）与可见的目录同步摘要（`visibility.visible_summaries()`）；若 RemoteNode 已为某设备返回实时 Antigravity 卡片，则跳过目录同步中同设备的 Antigravity 摘要。额度消耗查询（`quota/consumption.rs`）把本机采样与各对端 `peer_quota_samples()` 合并为 `ResolvedSampleIndex`（跨设备聚合 `Verified` / `Credential` 桶），并把本机 `stream_quota_usage` 与对端 `peer_quota_usage_entries()` 串联归因。

`sync/summary` 的 `Summary` 为 v7 格式，聚合单元在 `ft`（首字延迟总毫秒数）之外携带可选的 `fc`（有效样本数）与 `fa`（估算样本数），以及速度字段 `so` / `sd`。合并时只有 `ft` 和 `fc` 均为正的单元才贡献平均 TTFT。

### 3.5 前端路由与实时推送

- 前端通过 `/api/events` 建立 SSE 长连接（25 秒 KeepAlive），后端推送的事件名为 `hello`、`usage-updated`、`sync-progress`、`sync-updated`（携带 `deviceStateChanged`）与 `extensions-updated`（携带 `kind: "mcp" | "skills"`）；前端按需刷新视图。窗口从长期隐藏或系统休眠恢复可见时（`visibilitychange`），自动按需重连 SSE 并派发 `dm:wake` 补刷状态（额度快照/倒计时、扩展清单、同步状态）。
- URL 路由与跨页筛选由 `frontend/src/lib/routing.ts` 统一编解码，支持深链直达 `/usage`（`/` 规范跳转至此）、`/quota`、`/sessions`、`/sessions/:tool/:id`、`/extensions`、`/settings?section=…` 及兼容旧路径 `/mcp`、`/skills`、`/tools`、`/sync`。
- 5 个主页面（用量 / 额度 / 会话 / 扩展中心 / 设置）与命令面板、更新弹窗均通过 `React.lazy` + `Suspense` 实现路由级代码分割；页面把长-running 状态保存在模块级 store（如 `quotaSamplesCache`），路由切换不丢进度。页面各卡片网格采用按内容定高的 CSS 容器查询（`usage`、`sum`、`accounts`、`acard`、`qwin`、`qcard`、`tl`、`qdetail`、`qconfig`、`settings`）适配不同视口，断点表见[前端设计系统 §4](./frontend-design-system.md#4-外壳架构页面骨架与响应式容器查询系统)。

### 3.6 性能、内存与安装包体控制

- **Windows WebView2 内存与休眠生命周期（不销毁窗口）**：`src-tauri/src/webview_memory.rs` 在创建主窗口时通过 `additional_browser_args` 禁用本地仪表盘不需要的浏览器特性与后台子系统，并限制 `--renderer-process-limit=1`、`--disk-cache-size=10485760` 与 `--js-flags=--max-old-space-size=128`。最小化时仅将内存目标设为 `LOW`；关闭/点击托盘退至后台时保留窗口现场，先设为不可见与低内存模式，持续隐藏 2 秒后调用 `ICoreWebView2_3::TrySuspend` 冻结渲染进程，唤醒时优先 `Resume` 恢复，不丢页面状态。
- **SQLite 内存与查询优化**：`dm-store` 将 Writer 页缓存限制为 `-8192`（8 MiB）、Reader 页缓存限制为 `-4096`（4 MiB）且读连接池上限为 `2`；会话列表查询采用 CTE 先分页再关联详情并按批定价；V13 补齐只读查询索引。
- **采集器与缓存有界化**：第三方工具 SQLite（`zcode` / `antigravity`）共享 `dm-collect/src/sqlite.rs` 只读快照封装（`busy_timeout(5s)` + 锁/WSL 9P 临时副本回退）；文本/JSONL 读取强制 16 MiB 单行防 OOM 守卫与惰性游标解码；后端缓存统一采用 `Arc` 零拷贝共享（`UsageCache` 摘要上限 32、`SampleIndexCache` 容量 1、`AttributionCache` 容量 8）；目录同步传输限制单文件 32 MiB、128 个文件、对端总量 128 MiB、运行超时 120 秒；WSL 发行版列表与托盘今日摘要均走短 TTL 缓存。
- **前端隐藏态缓存释放**：页面隐藏超过 1.5 秒（`HIDDEN_PRUNE_DELAY_MS`）后通过 `dm:prune-caches` 事件调用各页注册的 `registerHiddenCachePruner` 回调，释放非当前页的模块级快照与采样缓存（保留当前页视图状态），便于挂起前由 V8 回收。
- **桌面端端口与接管**：桌面壳以端口 `0` 启动 `LocalServer`（由系统分配回环临时端口）；若启动时数据目录存在 `server.json`（无头服务正在运行），桌面端先调用 `/api/admin/shutdown` 并等待 180ms 接管 `usage.lock`。运行中的 PID、端口、URL 写入 `<数据目录>/server.json`。
- **产物体积控制**：根目录 `Cargo.toml` 统一启用 `[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`codegen-units = 1`、`strip = "symbols"`）。

## 4. 目录结构速查

```text
TokenPulse/
├─ Cargo.toml                # Rust Workspace 配置（Edition 2024，版本唯一来源）
├─ assets/                   # 品牌图标与 README 界面截图
├─ crates/
│  ├─ dm-core/               # 领域模型、价目表、CNY 账本、模型身份解析
│  ├─ dm-collect/            # 8 款 AI 工具增量采集器、数据源注册表与游标
│  ├─ dm-store/              # usage.sqlite3 账本 + quota.sqlite3 额度仓储、迁移、会话索引、流式归因
│  ├─ dm-server/             # Axum HTTP/SSE、Watcher、quota/*、sync/*、extensions/*、RemoteNode、RemoteProvision、Updater、Kimi/CCSwitch
│  └─ dm-cli/                # tokenpulse-cli 入口
├─ src-tauri/                # Tauri v2 桌面端（Windows / Linux、托盘、窗口记忆、自启、单实例、WebView2 内存管理）
├─ frontend/
│  ├─ tailwind.config.cjs    # 语义色 → CSS 变量映射、字体栈、阴影令牌
│  ├─ src/App.tsx            # 应用壳、桌面侧栏/顶栏、SSE 订阅、路由同步
│  ├─ src/pages/             # UsagePage / QuotaPage / SessionsPage / ExtensionsPage / SettingsPage + usageLayout.css
│  ├─ src/components/        # 基础控件（Button / Switch / SegmentedControl / FilterDropdown / HoverCard / Modal …）、
│  │                         # usage/*（筛选栏、概况、趋势排行、次要面板）、quota/*（消耗区、详情、补位卡、线性条、重置时间线、趋势）、
│  │                         # settings/SettingsLayout、DesktopShell / ShellHeader、图表与热力图
│  ├─ src/lib/               # api.ts / routing.ts / format.ts / quota.ts / quotaPresentation.ts / quotaTrend.ts /
│  │                         # visualStats.ts / heatmapStats.ts / requestActivity.ts / tokenComposition.ts / tableSort.ts /
│  │                         # scrollHoverGuard.ts / modelIdentity.ts / quotaIdentity.ts / updater.ts / desktop.ts / i18n.tsx
│  └─ dist/                  # 构建产物，编译期嵌入 dm-server
├─ scripts/                  # Windows（NSIS/安装/启动/自启）与 Linux（.deb/.rpm/.AppImage/.tar.gz/安装/启动）脚本
└─ docs/                     # 本文档中心
```
