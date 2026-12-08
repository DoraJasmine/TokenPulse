# 架构总览与数据流

本文描述 DoraMonitor 的整体架构：数据从各工具的本地文件出发，经过采集、聚合、计价，
最终呈现在 Web 仪表盘、CLI 状态行与守护进程缓存中的完整链路。

## 1. 一图看懂

```
 ┌────────────────────────── 本机数据源（只读） ──────────────────────────┐
 │  Kimi Code        ~/.kimi-code/sessions/**/wire.jsonl                  │
 │  ZCode            ~/.zcode/cli/db/db.sqlite          (SQLite, 只读)     │
 │  Codex            ~/.codex/sessions/** + archived_sessions/** (.zst)  │
 │  Claude Code      ~/.claude/projects/**/*.jsonl                       │
 │  Oh My Pi (omp)   ~/.omp/agent/sessions/** (兼容旧 ~/.pi/agent)        │
 │  Antigravity      ~/.gemini/{antigravity,antigravity-cli}/conversations │
 │  dsh              ~/.dsh/sessions/**  (.jsonl.zstd 多帧)               │
 │  Grok Build       ~/.grok/agent-host/sessions/*/usage.json + cursor.com  │
 └──────────────────────────────┬────────────────────────────────────────┘
                                │ tools/*.scan(home)  只读元数据
                                ▼
 ┌─────────────────── 采集层 collect.js（15s 增量缓存）───────────────────┐
 │  文件戳探测(mtime+size) → 未变则复用旧 records → 变了才重扫              │
 │  产出: records[](time 降序) + events[](tool.call) + quota 快照          │
 └──────────────────────────────┬────────────────────────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────────┐
        ▼                       ▼                           ▼
 ┌─────────────┐        ┌──────────────┐            ┌────────────────┐
 │ aggregate.js │        │ pricing.js   │            │ sync.js        │
 │ 按范围/模型  │        │ 每条记录     │            │ 日粒度摘要     │
 │ 聚合/热力图  │        │ costForUsage │            │ 上传/拉取 peer │
 └──────┬──────┘        └──────┬───────┘            └───────┬────────┘
        │                      │  内部一律 CNY 账本           │
        ▼                      ▼                            ▼
 ┌──────────────────────────────────────────────────────────────────────┐
 │  store.js（SQLite 行存） + usage-merge.js（对端合并,数据整理层）         │
 └──────────────────────────────┬───────────────────────────────────────┘
                                ▼
 ┌──────────────────────────────────────────────────────────────────────┐
 │                    server.js  http://127.0.0.1:3847                   │
 │   /api/summary  /api/prices  /api/sessions  /api/config  /api/quota   │
 │   静态托管 dist/（Vite 构建的 React SPA，含 SPA 回退与 gzip）            │
 └──────────────────────────────┬───────────────────────────────────────┘
                                ▼
                    浏览器 / Tauri 桌面壳（同一套前端）

 旁路：cli.js status/daemon → 写 ~/.doramonitor/status.cache（tmux 状态栏）
      外网只读调用共四类：quota.js → Kimi 在线 usages API（额度）、
      codex-quota.js → Codex 额度快照、catalog.js → models.dev 目录（仅查询/导入，
      失败回退本地缓存）、cursor-usage.js → cursor.com 账号每日用量接口。均只发送必要鉴权并受对应节流控制（见 privacy.md §3）。
```

## 2. 技术栈与运行形态

| 层 | 技术 | 说明 |
| --- | --- | --- |
| 后端 | 纯 Node.js（无 Express），`src/server.js` | 原生 `http.createServer`，路由手写 |
| 前端 | React 19 + Vite 6 + Tailwind 3 | 源码在 `web/`，构建产物 `dist/` |
| UI 基建 | Radix UI（Dialog/Select/Tabs/Popover/Tooltip/Slot）+ CVA + cmdk（可搜索筛选框）+ lucide 图标 + Kubai Icons（`components/icons.jsx`，导航/操作按钮的悬停动画图标，MIT）+ Motion（仅 `CountUp` 数字过渡，动态 import，不进主包） | shadcn 风格；其余动效为纯 CSS（`pop-in` / `page-in`），尊重 `prefers-reduced-motion` |
| TOML | `smol-toml` | 读写 Kimi Code 的 `config.toml` |
| 解压 | `zlib.zstd*`（Node 原生）→ `fzstd`（纯 JS 回退） | Codex `.zst` / dsh `.zstd` |
| SQLite | `node:sqlite`（**Node 22.13+** 免实验 flag；更早 22.5+ 需 flag）→ `sqlite3` CLI shim 回退 | ZCode 等只读查询 |
| 测试 | Node 内置 test runner（`node --test`） | `npm test`，无第三方框架 |

**默认单进程**：`node src/server.js` 与 `doramonitor web` 都在主线程提供 HTTP，并把采集、`status.cache`、会话预热、额度采样、多设备同步和 CC Switch 桥接放进 `scheduler-worker.js`（`worker_threads`）。`--no-scheduler` 可关掉这套后台循环。Worker 完成后用 `parentPort` 通知主线程失效缓存，并通过 `GET /api/events`（SSE）推给浏览器。仍有独立 `doramonitor daemon` 时，Web 侧调度会让出，避免两套进程同时扫盘。

**两种运行形态，同一套前端**：

1. **Web 形态**：Node 服务托管 `dist/` 并提供 `/api/*`；浏览器访问。
2. **Tauri 桌面形态**（预留）：前端通过 `web/src/lib/backend.js` 透明切换到
   `invoke()` 调用 Rust 命令，payload 形状与 `/api/*` 完全一致。当前仓库不含
   Tauri 壳源码，但前端与配置为其保留了兼容（`base: "./"`、`@tauri-apps/api`
   chunk 等）。

## 3. 模块地图（src/）

| 模块 | 行数级 | 职责 |
| --- | --- | --- |
| `server.js` | ~730 | HTTP 服务：全部 `/api/*` 端点（契约清单见 [api.md](./api.md)）、静态托管、SPA 回退、gzip、安全防护 |
| `collect.js` | ~130 | 采集调度：15s TTL 增量缓存、文件戳探测、单 provider 故障隔离 |
| `tools/index.js` | ~140 | 工具注册表、可用性探测、增量缓存用的源文件清单 |
| `tools/base.js` | ~155 | 共享基础：记录形状、工具元数据、home 展开、SQLite 后端 |
| `tool-roots.js` | ~220 | 纯底层工具目录探测、锁库副本只读打开、多帧 zstd 解压、时间戳归一化与 Antigravity 内置/禁用插件判断（供采集、会话与 Hub 向下复用） |
| `tools/kimi-code.js` | ~240 | Kimi Code：wire.jsonl 解析、fork 去重、tool.call 事件 |
| `tools/zcode.js` | ~140 | ZCode：SQLite `model_usage` 表 → 记录 |
| `tools/codex.js` | ~310 | Codex：rollout 文件（含 zst）、response_id 去重、rate_limits 快照 |
| `tools/claude-code.js` | ~170 | Claude Code：projects/*.jsonl、message.id 去重 |
| `tools/dsh.js` | ~230 | dsh：多帧 zstd、session 头、message.id 去重 |
| `tools/omp.js` | ~270 | Oh My Pi：`~/.omp/agent/sessions/**` JSONL 解析 |
| `tools/cursor.js` / `cursor-usage.js` / `grok-usage.js` | ~780 | Grok Build (Cursor)：本地 `~/.grok/agent-host/sessions/*/usage.json` 精确解析、`state.vscdb` DPAPI / `~/.grok/auth.json` 解密、`cursor.com` 每日账号接口与防双算残余对账 |
| `tools/antigravity.js` / `protobuf-lite.js` | ~530 | Antigravity：SQLite 只读/锁库副本、protobuf 解码、App/CLI/WSL 聚合与对端去重 |
| `mcp-hub.js` / `mcp/*` | ~1100 | MCP 中心注册表（SSOT）、9 工具全局/项目级配置适配器、实时状态对账、`projectDrafts` 全关保留与 JSON-RPC 握手探活 |
| `skills-hub.js` / `skills/*` | ~950 | Skills 中心库（SSOT）、9 工具全局/项目级同步、目录状态对账、多行 YAML 解析、嵌套子技能与内置/`.system` 过滤 |
| `session-sources/*` | ~1300 | 7 工具统一会话列表/预览、持久化磁盘元数据缓存（`meta-cache.js` 按 mtime/size 免解压命中）、占位记录过滤、120s 快照缓存与行存 Token 附带 |
| `config-manifest-sync.js` / `session-peer.js` | ~700 | 跨设备 MCP/Skills 脱敏清单同步、会话只读代理与经 `authorizeConfigWrite` 鉴权的对端配置实时写代理 |
| `antigravity-quota.js` | ~280 | Antigravity 本机 hub RPC 额度（CSRF + GetUserStatus / RetrieveUserQuotaSummary）与跨端同步快照回退；Gemini 窗供估算 |
| `aggregate.js` | ~420 | 范围过滤、模型分组、每日趋势（top6+others）、热力图、工具聚合 |
| `summary-service.js` | ~90 | `/api/summary` 聚合服务（整理层）：`ensureAggregates` + 价目指纹缓存；`server.js` 只编排 |
| `store.js` | ~960 | SQLite 行存端口（`node:sqlite`）：入库、bucketView 适配、usage 查询（含按工具聚合 / 每工具日序列 / 会话去重 / 缓存节省 / 24h 滚动窗口）、逐请求分页、`sessionTokenLookup()`（带 `(tool,session)` 索引与 `PRAGMA data_version` 缓存）、legacy 导入、版本化迁移。**费用在查询时按 `pricing.cellCostCny` 计算**；采集器写入的 `costCny` 仅兼容旧 summary/peer 路径 |
| `usage-merge.js` | ~750 | 对端用量合并（数据整理层）：`mergePeerUsage`/`mergePeerWorkspaces`/`mergePeerRequestDetail`/`mergeRecordsPage` 把同步摘要并入 store 查询骨架；支持 `hiddenTools` 按 `(device, tool)` 过滤。`server.js` 只做路由编排与显示货币转换 |
| `list-filter.js` | ~60 | 逗号多值筛选解析、`sqlIn`、`resolveDeviceScope`（本机/peer 合并范围） |
| `tool-visibility.js` | ~170 | UI 默认排除：键 `local:`/`<peer>:`；`resolveRequestToolParam`、按设备过滤记录/日桶；采集与同步不读此模块 |
| `workspaces.js` | ~150 | 工作区归一化：cwd / kimi `wd_*` → workDir / 未知时回退，别名展示 |
| `pricing.js` | ~790 | 八张价目表、匹配、峰谷/节假日、长上下文、自定义价、CNY 账本、`cellCostCny` 单一费用计算 |
| `model-map.js` | ~155 | Kimi 专属：config.toml 别名 + 环境变量模型 → 展示/计价身份 |
| `model-identity.js` | ~175 | 通用模型身份：dsh 插件路由码等 → 显示名 + 计价键 |
| `sessions.js` | ~710 | 会话枚举、归档/恢复/删除、安全预览（重建 + 脱敏） |
| `config-store.js` | ~550 | Kimi `config.toml` 读写（smol-toml）、掩码视图、目录导入持久化 |
| `catalog.js` | ~450 | models.dev 目录：在线 → 磁盘缓存 → 内置快照三级回退 |
| `settings.js` | ~175 | 全局设置 `~/.doramonitor/config.json`：默认值、校验、原子写 |
| `sync.js` | ~460 | 多设备同步：SSH / WebDAV 后端、摘要构建/还原、对端缓存 |
| `quota.js` | ~290 | Kimi 额度在线客户端：token 刷新、usages 解析、60s 缓存 |
| `scheduler-worker.js` | ~250 | 单进程后台循环：采集、状态缓存、会话预热、额度采样、同步、CC Switch |
| `cli.js` | ~380 | 状态行渲染；旧的独立 daemon 仍可手动启动，调度已默认并入 Web 进程 |
| `doramonitor.js` | ~190 | 统一 CLI 入口（web/status/daemon/stop/tools/sync） |
| `paths.js` | ~75 | Kimi 数据目录解析（override → env → 默认） |
| `i18n.js` | ~120 | 后端侧 zh/en 文案与语言探测（Accept-Language → env → Intl） |
| `data/builtin-catalog.json` | 2.0MB | models.dev 完整镜像（193 provider / 7243 模型），离线回退 |

## 4. 数据流详解

### 4.0 存储端口（store port）——唯一的存储边界

`src/store.js` 是 SQLite 行存（`node:sqlite`,WAL,`~/.doramonitor/doramonitor.db`）的**唯一入口**。
上层（server.js、collect.js、未来的任何功能）只允许通过以下五个方法访问存储,
不允许绕过它直接写 SQL、直接读桶文件或复制它的内部逻辑:

| 方法 | 职责 |
| --- | --- |
| `ingestTool({ tool, home, records, events })` | 一个工具的扫描产物整体入库(指纹未变则跳过);工作区归一化、rateKey、去重 sig 都发生在这里 |
| `bucketView({ tool? })` | **防腐层**:把行存(含 legacy 导入)还原成 buckets.js 的 `usageDays/eventDays` 形状,使 `aggregateFromBuckets` 等既有聚合/计价代码零改动消费 |
| `usageQuery({ startDay, endDay, tool, workspace, model, resolved, singleDay, perRange })` | 多维聚合(FR-10/11/12):日/小时/模型/工作区分项、四区间 totals,费用按查询时价目计算 |
| `recordsPage({ fromMs, toMs, tool, workspace, model, resolved, limit, offset })` | 全历史逐请求分页 |
| `workspaceOptions()` | 工作区下拉选项 |
| `importLegacyBuckets(entries)` | 旧按日聚合桶一次性导入(仅源文件已删除的桶) |
| `sessionTokenLookup()` | 返回 `(tool, sessionId)` Token 合计 O(1) 查询器（基于 `idx_rec_tool_session` 索引与 `PRAGMA data_version` 内存缓存），供 `/api/sessions` 零磁盘扫描附带各会话 Token |
| `stats()` / `schemaVersion()` / `open()` / `close()` / `isAvailable()` | 生命周期与诊断 |

配套纪律:

1. **schema 演进只经由迁移**:`MIGRATIONS` 数组 + `PRAGMA user_version`,启动时自动应用;禁止编辑已发布的迁移,只允许追加;
2. **费用不持久化**:行存只存 token 与 rate_key,费用查询时经 `pricing.cellCostCny` 现算——调价回溯全部历史,零失效;
3. **旧桶目录**(`~/.doramonitor/buckets/`)只有两个合法读者:`store.importLegacyBuckets`(仅导入源文件已删除的桶)和 store 不可用时的回退聚合路径;其余功能一律经由 store;
4. 存储不可用(模块缺失/DB 损坏)时系统整体降级回桶路径,不允许半工作状态。

### 4.1 采集（collect.js）

- `collect({force})` 是唯一入口，带 **15 秒内存 TTL**（`COLLECT_TTL_MS`）：
  - TTL 内且未强制 → 直接返回快照并标记 `fromCache: true`；
  - 否则对每个 provider 做**文件戳探测**（路径+mtimeMs+size，stat-only）：
    戳未变 → 复用上次 records（不重扫）；变了 → 重扫。
- **按文件增量缓存**（kimi-code / codex / dsh 三个大头 provider）：解析结果按
  文件缓存（key = 路径 + mtimeMs + size）。JSONL/rollout 是追加型文件，重扫时
  只有真正变化的文件会被重读重解析，跨文件去重与配额挑选在低成本的后处理中执行
  （对已解析记录做一次哈希 + 排序）。缓存按 home 命名空间隔离；
  `collect.invalidate()` 会同时清空 provider 的文件缓存——费用设置变更后
  成本必须重算。
- **按日聚合桶（简称日桶；阶段 3，已实施）**：每个源文件折算为 `日期×工具×模型×计价档`
  的整数 token 计数并持久化到 `~/.doramonitor/buckets/<toolId>/`（原子写，
  stamp/tzOffset/version 三重校验）。桶**不存费用**——聚合时用当前价目表
  现算（`priceForCell`），厂商调价零失效。窗口内文件的"去重后贡献明细"
  也随桶持久化并在加载后按现行价目重算，因此**冷启动零文件解析**
  （实测 6s → ~300ms）。跨文件去重签名集随桶持久化，配合 mtime 序
  first-wins 与传播窗口保证增量结果与全量一致。回滚开关：
  `DORAMONITOR_DISABLE_BUCKETS=1`。
  原始记录仅保留近 30 天（`RECORD_WINDOW_DAYS`，次级上限 2 万条）供
  "最近请求"表使用；桶层的 7d/30d 聚合与对应的最近请求过滤均按**日历日窗口**计算
  （见 `calendarStartDay`），`aggregate()` 回退路径的**滚动窗口**语义维持不变。
  估算标记分两层：折算只记**时间性**估算（无时间戳 DeepSeek，桶 v2 起），
  表行级估算（无价格行时的回退）由查询时 `priceForCell` 现算——因此**价格表
  新增行后，新价格与"官方价"标记自动回溯全部历史，无需清桶**。
  - 单个 provider 抛异常 → 用空结果占位（`meta.errors`），**绝不影响其他工具**。
- 快照（records 合并 + 全局排序）按扫描代数缓存一次，TTL 命中路径零重排。
- 快照形状：`{ byTool, records, events, tools, scannedAt }`；`records` 全局按
  `time` 降序。`events` 目前只有 kimi-code 的 `tool.call` 事件（WebSearch、
  FetchURL 等工具调用计数）。
- 会话归档/删除、设置保存后都会调用 `invalidate()` 强制下次全量重扫。

### 4.2 聚合（aggregate.js）

- 范围（`range`）：`today` = 本地当天 0 点起；`7d` / `30d` = 滚动窗口
  （`now - N*86400000`）；`all` 不过滤。CLI 的 `status` 另支持 `month`
  （当月 1 日 0 点，日历口径）。
- 分组键是 `tool + "\0" + model`：同名模型在不同工具下**不合并**。
- `dailyByModel`：取 token 前 6 的模型各成一条序列，其余归入"其他模型"；
  跨度 ≤93 天时补齐日历缺口形成连续曲线，更长则只保留有活动的日期。
- 热力图：53 周、GitHub 风格，单元格按日 token 占最大日比例分 0–4 五档。
- 缓存命中率 = `inputCacheRead / (inputOther + inputCacheRead + inputCacheCreation)`。

### 4.3 计价（pricing.js，详见[计价体系](./pricing.md)）

- **内部账本一律人民币**（`costCny`）：人民币厂商直接用官方 CNY 价；美元厂商
  （OpenAI、Claude、Qwen/MiniMax/hy3）在入账时按 `fxRate` 一次性换算成 CNY。
  展示层要美元时再除回去（`toDisplay`）——**换算只发生一次**，缓存值不改写。
- 服务端在 `/api/summary` 响应层用 `displayCost` 把 CNY 转成用户所选币种。

### 4.4 展示（server.js + web/）

- `/api/summary` 的聚合缓存 key 含 `scannedAt|deviceKey|tool|hiddenTools`，一次算齐 4 个
  范围 + 热力图；同时返回 7d/30d/1y 热力图与 7d/30d 趋势数据，超过 32 条整体清空。
- **筛选 / 工具显示（QuerySpec）**：
  - 会话筛选：`web/src/lib/filter-prefs.js`（`doramonitor_filters_v1`）共享 range/tools/devices/workspaces/models（自定义区间另存 `customFrom`/`customTo`/`customLiveEnd`，仅洞察页使用）；筛选菜单里各选项的用量数字由 `use-facet-usage.js` 按"忽略自身选择"的口径单独取数；
  - 持久默认排除：`settings.dashboard.hiddenTools`；前端 `buildUsageQueryParams` 与服务端 `resolveRequestToolParam` 对齐；
  - **单设备** `tool=all` → 排除该设备键下隐藏工具；**合并/多设备** → `tool=all` 保留，按 `(device, tool)` 过滤本机与 peer（不可把 `wsl:codex` 误当成全局去掉 Codex）；
  - 显式 `tool=` 覆盖排除；空/`__hidden__` 禁止回落全库。详见 [功能说明 · 工具页](./features.md)。
- **总览首页**（`/`，`HomePage.jsx`）为默认入口；URL `/` 不恢复上次标签。单次拉取 `/api/usage/query`（tools/dailyByTool/hourlyByTool/sessions 等，多设备经 `usage-merge.js`）。洞察 `/usage` 复用同一 QuerySpec。多值筛选经 `list-filter.js` → `store.js` / `usage-merge.js`。同步摘要 v7 起 `requests[].w` 与 `wsDaily` 同槽哈希（见 [多设备同步](./sync.md)）。
- 前端用 `@tanstack/react-query` 读 `/api/usage/query`、`/api/usage/records` 和轻量 `/api/usage/meta`，不再靠 `/api/summary` 驱动总览和洞察。`GET /api/events` 推送后只刷新当前可见页。已访问的菜单保持挂载。
  页脚显示"上次扫描 N 前"。额度卡内部有 60s 的本地倒计时 tick。
  `settings.dashboard` 存 `hiddenQuotaCards` / `hiddenTools` 等，切换图表不触发重扫。
- 首页「限制」只保留官方额度与高置信度测算摘要；`/quota` 为账号级官方条 + 按 deviceScope/usageScope 的测算详情；
  统一「设置」页（`/settings#prices|tools|sync|privacy`）承接价目、工具、同步、隐私；MCP / Skills 为顶栏独立页（`/mcp` `/skills`），设置内仅保留入口卡片。
- 静态托管：Vite 内容哈希 → `Cache-Control: immutable`；>1KB 的 js/css/html/svg/json 自动 gzip；
  `/usage`、`/quota`、`/settings`、`/sessions`、`/mcp`、`/skills`、`/models` 等 SPA 回退到 `index.html`。
  会话走 `session-sources`（7 工具工作区→会话 + 行存缓存 Token，支持按修改时间/创建时间/Token 排序与详情 `full=1` 完整对话 + Markdown 安全渲染）；MCP/Skills 已独立为顶栏页面（设置页精简为「模型定价 / 工具管理 / 同步与隐私」，并在同步内支持按类别细粒度控制 `sync.privacy` 与对端直连配对），对端在 `live` 模式下经 `authorizeConfigWrite` 支持跨端写操作，在 `manifest` 模式下维持只读。

### 4.5 等效额度测算（quota-*.js）

- `tool-quota-service.js` 接收公开 `tool`，通过 `quota-tool.js` 映射内部额度账户族，统一编排官方额度、
  估算、历史、采样与校准；`server.js` 不再直接依赖估算仓储或校准实现。
- `quota-sampler.js` 在 Web 进程的 Worker 里每 60 秒采样 Kimi/Codex/Antigravity。若检测到仍在运行的旧 daemon，采样让给那个进程。Codex 首次启动时回补 rollout 中的全部历史 `rate_limits`。5h/7d 标准调度分别按 1 小时 +4% 或 +10% 触发；
  每次结算上次锚点到本次样本的连续区间，成功后推进锚点；容量估算使用截至终点的历史有效样本以降低短区间波动，
  历史只保留本段展示明细，不把全量观测重复写入四个缓存档，且定期结果不覆盖看板缓存。
  长程定期调度已停用，旧长程锚点不会再触发计算。
- `quota-models.js` 只纳入目标厂商的模型：GPT 可来自 Codex/OMP，Kimi 可来自 Kimi Code/OMP；
  DeepSeek 等无关模型和未知模型默认排除。Kimi 可选择仅使用 Kimi Code 用量，Codex 也可选择仅使用
  Codex 客户端用量；开关只出现在 `/quota` 详情页。
- `sync.js` 在原日摘要之外增加 `quotaUsage` 一分钟桶与 `usageWaterMark`，并携带额度样本；
  本机与 WSL 的用量因此能在同一时间区间对齐。旧格式或超过 24 小时的 peer 数据只产生
  低置信度临时估算，新鲜 peer 水位未覆盖区间时则不测算。
- `quota-estimator.js` 从同一窗口内严格增长的百分比构造区间，以 Token 组成和缓存命中率
  做带时间衰减的稳健回归，输出 85% / 90% / 95% / 98% 四档等效 Token 与人民币容量；重置、
  百分比下降及待同步区间不参与计算。费用密度异常区间会被剔除并降低质量评分；人民币主值按
  加权总费用与加权总额度消耗之比计算，避免短区间中位数跳档。样本不足时使用 API 刊例价弱先验
  推算并明确标记外推，不能把 0–100 数据质量评分解释为统计概率。
- 长程功能已退役，不再展示或定期执行；`longTermTargets` 计算和 `estimateKind=long-term`
  历史查询仅为兼容旧客户端与既有数据保留，不删除或改写历史。
- `quota-calibration.js` 支持手动设置测算起点、结束和取消；结束强制校验 5 分钟、10K 有效
  Token、1 个百分点增量、窗口未重置及 peer 覆盖，失败保留起点。没有显式起点时直接结束会
  从上次测算终点续算；重设起点会先结算可用的上一段并以 `reanchor` 记录原因。
- `quota-estimator-store.js` 在 `~/.doramonitor/quota-estimator/` 保存 90 天样本、6 小时
  测算缓存和最高有效纪录；`quota-schema.js` 双读 v1/v2，`quota-migration.js` 提供备份、原子迁移和恢复。
  算法版本由应用层传入，仓储不再导入估算器。样本每天原子压缩一次，算法版本变化使旧缓存失效。只有手动或独立调度
  明确触发且带新观测终点的结果才追加到 `history.jsonl`，普通页面重算不写历史。所有结果都是推测值，
  与官方剩余百分比分开展示；当前仅 Web 服务调度采样，daemon 不另行轮询。

## 5. 关键设计决策

| 决策 | 原因 |
| --- | --- |
| 运行时依赖只有 2 个 | 支持离线 tar 包分发（Windows 安装器只额外带 `node_modules/smol-toml`） |
| 内部 CNY 单一账本 | 多币种厂商混算时只换算一次，避免汇率被乘除多次；显示层随意切换 |
| `usageScope === "turn"` 才计数 | Kimi wire 里同时有 turn 级与 session 级汇总，只取 turn 防双算 |
| 值元组签名去重（kimi） | fork 会话逐字节复制父 wire.jsonl，实测重复 ~15% 记录 / ~26% token |
| stat-only 文件戳增量 | 大会话树（数千 wire.jsonl）下避免每 15s 全量读文件 |
| 单 provider 故障隔离 | 一个工具的数据损坏不能让整个看板 500 |
| 未映射模型码原样透传 | 新路由码出现时记录绝不消失或抛错，只是以原始 id 显示 |
| 默认只绑 127.0.0.1、无 CORS 头 | 纯本机工具的设计前提；任何跨源请求都会被浏览器拦截 |
| records 按 time 降序 | 最近请求表、去重、配额快照都依赖最新优先 |

## 6. 目录结构速查

```
DoraMonitor/
├─ src/                    # Node 后端（见上表）
│  ├─ data/builtin-catalog.json   # models.dev 离线快照
│  └─ tools/                 # 11 个工具的数据采集器
├─ web/                      # 前端源码（Vite root）
│  ├─ src/App.jsx            # SPA 壳：导航、主题/语言、SSE、路由
│  ├─ src/pages/             # HomePage / UsageInsightsPage / QuotaDetailsPage / SessionsPage / McpPage / SkillsPage / PricesPage / SyncSettingsPage
│  ├─ src/components/        # Heatmap / QuotaCard / MarkdownBody / quota/QuotaWindowBar + usage/* + settings/* + ui/
│  ├─ src/_archive/          # 已淘汰组件（勿再 import）
│  ├─ src/lib/backend.js     # HTTP ↔ Tauri 双通道数据层
│  └─ public-assets/         # favicon
├─ dist/                     # 构建产物（随 npm 包分发）
├─ test/                     # Node 内置测试
├─ scripts/                  # 跨平台部署、Windows 安装器 / 静默启动 / 自启注册
├─ docs/                     # 本文档集
├─ start-doramonitor.bat     # （生成物）后台启动
└─ web-hidden.vbs            # （生成物）隐藏启动单个 Web 进程
```
