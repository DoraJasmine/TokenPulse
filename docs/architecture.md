# 架构总览与数据流

本文描述 **TokenPulse**（Rust 2024 + Tauri v2 + React 19）的整体架构：数据从各 AI 编程工具的本地日志/数据库出发，经增量采集、SQLite 行存账本、实时文件系统监听与对端同步合并，最终呈现在 Tauri 桌面客户端、本地 Web 仪表盘和 CLI 中。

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
 │  usage.sqlite3 (SQLite WAL, bundled rusqlite)                         │
 │  ├─ 增量入库 + 跨文件去重 + 工作区归一化 + 原始记录/会话索引            │
 │  ├─ watcher.rs (原生 FS 监听 + 轮询回退 + CancellationToken 优雅重载)   │
 │  ├─ pricing (CNY 单一内部账本，查询时按最新价目现算费用)                │
 │  ├─ quota (Kimi / Codex / Antigravity 额度采样 + 等效容量测算)          │
 │  ├─ sync (SSH / WebDAV / Local 摘要同步 + 脱敏 MCP/Skills 清单)         │
 │  ├─ remote_node (独立回环/局域网只读节点 + HMAC Token 跨端会话/扩展)    │
 │  └─ ccswitch (时间水位线幂等桥接 cc-switch.db)                         │
 └──────────────────────────────┬────────────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────────┐
        ▼                       ▼                           ▼
 ┌───────────────────┐   ┌─────────────────┐        ┌───────────────────┐
 │ TokenPulse.exe    │   │ tokenpulse-cli  │        │ 浏览器 Web 访问    │
 │ (src-tauri v2)    │   │ (dm-cli)        │        │ 127.0.0.1:3847    │
 │ 内嵌 Axum + 托盘  │   │ web/status/sync │        │ SSE /api/events   │
 │ 单实例互斥锁      │   │ tools/usage/ccs │        │ 内嵌 frontend/dist│
 └───────────────────┘   └─────────────────┘        └───────────────────┘
```

## 2. 技术栈与 Workspace 分层

项目采用标准 Cargo Workspace（Rust Edition 2024，MSRV `1.85`）：

| Crate / 目录 | 职责 |
| --- | --- |
| `crates/dm-core` | 核心领域模型（`Tool`、`UsageRecord`、定价引擎、CNY 账本、模型身份解析、Token 四分项与安全脱敏工具） |
| `crates/dm-collect` | 8 款 AI 工具的只读采集器、多帧 zstd 解压、Protobuf/SQLite 读取、会话扫描与安全文本预览重建 |
| `crates/dm-store` | 基于 `rusqlite`（bundled SQLite WAL）的行存账本 `usage.sqlite3`、Schema 迁移、多维聚合查询、增量游标与对端记录合并 |
| `crates/dm-server` | Axum HTTP/SSE 服务、内嵌静态资源（`rust-embed`）、原生文件监听（`watcher.rs`）、额度采样、多设备同步、RemoteNode、9 工具 MCP/Skills 托管、Kimi `config.toml` 管理与 CC Switch 桥接 |
| `crates/dm-cli` | 原生 CLI 入口（二进制 `tokenpulse-cli` / Linux 上安装为 `tokenpulse`，兼容 `doramonitor` 别名）：Web 启停、状态行、离线账本查询、同步与 CC Switch 子命令 |
| `src-tauri` | Tauri v2 桌面壳（二进制 `TokenPulse.exe`）：内置 `dm-server`、系统托盘（显示今日费用/Token 与快捷跳转）、关闭窗口最小化到托盘、Windows 单实例 Mutex 唤醒 |
| `frontend/` | React 19 + TypeScript + Vite 6 + Tailwind CSS 3 + `@tanstack/react-query` SPA，构建产物 `frontend/dist` 编译期直接嵌入 `dm-server` |

## 3. 核心数据流与设计不变量

### 3.1 增量采集与实时文件监听

- **文件监听 + 轮询混合**：`watcher.rs` 对本地目录启用原生文件系统事件监听（防抖批处理），对不支持原生监听或 WSL UNC 路径自动降级为定时轮询；修改数据源或 WSL 设置触发 `ReloadSources` 时，通过独立子 `CancellationToken` 安全停止旧监听线程再重建，避免死锁或泄漏。
- **增量文件戳与故障隔离**：单个工具目录缺失或某行日志损坏只记入诊断信息，不影响其余工具采集。
- **全量行存 SQLite 账本**：`~/.doramonitor-rewrite/usage.sqlite3` 持久化逐请求记录与索引；不持久化静态费用，所有费用在查询阶段按当前官方价目 + `pricing.json` 自定义覆盖实时计算——修改价格或汇率即时回溯全部历史，无需清空数据库。

### 3.2 内部 CNY 单一账本

- 所有厂商价格在计算层统一换算为内部 CNY 账本（`costCny`）；美元计价模型在计价时按用户配置的 `fxRate` 换算一次。
- 前端与托盘可在 CNY / USD 之间即时切换，变更自动持久化到 `PUT /api/settings/app`，保证 Web 界面、桌面托盘与 `tokenpulse status` 币种始终一致。

### 3.3 多设备同步与 RemoteNode 跨端直连

TokenPulse 提供两条互补的多设备能力：

1. **摘要同步（`sync/`）**：经由本地共享目录、SSH/SCP 或 WebDAV 交换 `<device>.json` 聚合摘要与 `<device>.mcp-skills.json` 脱敏清单，支持标准 / 严格隐私 / 自定义 7 项隐私开关和可选工作区 AES 加密；普通看板请求只读本地 `remote-cache/`，永不阻塞网络。
2. **RemoteNode 实时直连（`remote_node.rs`）**：在本机或 WSL2 上显式开启独立只读 HTTP 节点（如 `127.0.0.1:3849`）与 256-bit HMAC 令牌，支持对端经代理实时浏览会话列表、完整脱敏对话预览与 MCP/Skills 清单；出站代理禁止重定向（`Policy::none()`）并强制响应体积上限，且对端返回永远剥离宿主机 `sourcePath`。

### 3.4 前端路由与实时推送

- 前端通过 `/api/events` 建立 SSE 长连接，后端在采集入库、同步进度/完成、扩展修改、设置保存后推送轻量事件，前端按需失效对应 React Query 缓存，不再无脑全页轮询。
- URL 路由与跨页筛选由 `frontend/src/lib/routing.ts` 统一编解码，支持深链直达 `/usage`、`/quota`、`/sessions`、`/sessions/:tool/:id`、`/extensions`、`/settings?section=general|prices|tools|sync|integrations` 及兼容旧路径 `/mcp`、`/skills`、`/tools`、`/sync`。

## 4. 关键设计决策

| 决策 | 原因 |
| --- | --- |
| Rust 单二进制 + `rust-embed` 内嵌前端 | 彻底消除 Node.js 运行时依赖、冷启动更快、内存更低，Windows/WSL/Linux 部署一致 |
| SQLite WAL 行存 + 查询时实时计价 | 任意时间窗/工作区/设备组合秒级切片；调价或新增自定义价格立即回溯全历史 |
| 内部 CNY 单一账本 | 多币种厂商混算只换算一次，展示层可无损切换 CNY/USD |
| 仅回环监听 + `Origin` 强校验 + GET 零明文密钥 | 本地无账号体系下的安全硬边界；所有外发敏感令牌禁用 HTTP 重定向 |
| 保留 `~/.doramonitor` 与 `doramonitor` 兼容层 | 从历史 Node.js 版（`legacy-node-v1`）平滑升级，保留历史设备身份与脚本习惯 |

## 5. 目录结构速查

```text
TokenPulse/
├─ Cargo.toml                # Rust Workspace 配置（Edition 2024）
├─ assets/                   # 品牌矢量图标（tokenpulse.svg / .png / .ico）
├─ crates/
│  ├─ dm-core/               # 领域模型、价目表、CNY 账本、模型身份解析
│  ├─ dm-collect/            # 8 款 AI 工具增量采集器与会话解析/预览
│  ├─ dm-store/              # SQLite WAL 账本、聚合查询、迁移与对端合并
│  ├─ dm-server/             # Axum HTTP/SSE、Watcher、Quota、Sync、RemoteNode、MCP/Skills、Kimi/CCSwitch
│  └─ dm-cli/                # tokenpulse-cli 命令行入口
├─ src-tauri/                # Tauri v2 桌面客户端（TokenPulse.exe、托盘、图标）
├─ frontend/                 # React 19 + TypeScript + Vite + Tailwind 前端
│  ├─ src/App.tsx            # 应用壳、桌面侧栏/顶栏、SSE 订阅、路由同步
│  ├─ src/pages/             # OverviewPage / InsightsPage / QuotaPage / SessionsPage / ExtensionsPage / SettingsPage
│  ├─ src/components/        # TrendAreaChart / Heatmap / SessionDetailView / SyncSettingsPanel / RemoteNodePanel / KimiAndBridgePanel 等
│  └─ src/lib/               # api.ts / routing.ts / format.ts / quota.ts / desktop.ts
├─ scripts/                  # Windows & Linux/WSL 编译安装、启动与自启脚本
└─ docs/                     # 本文档中心
```
