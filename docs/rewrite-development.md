# DoraMonitor 桌面 + Web 重构开发

> **历史归档**：Rust + Tauri v2 重写已全面完成并更名为 **TokenPulse**。最新开发、构建与测试指南请查阅 [docs/development.md](./development.md)。

新版架构复核与执行顺序见 [新版架构复核与剩余迁移实施方案](rewrite-next-architecture-and-roadmap.md)。本文保留底层采集、同步协议和底层优化基线；功能缺口以该方案为准。

从仓库根目录执行。Windows 桌面开发需要 Rust MSVC 工具链、Visual Studio C++ Build Tools 和 WebView2。前端需要 Node.js 22.13 或更新版本。

```powershell
npm ci
npm --prefix frontend ci
npm --prefix frontend run build
cargo build --workspace --locked
```

## 启动 Web

```powershell
cargo run --locked -p dm-cli -- web
```

默认监听 `127.0.0.1:3847` 并打开浏览器。若旧版已占用端口，使用 `web --port 0` 让系统分配端口。加 `--no-open` 只输出地址，按 Ctrl+C 停止服务。

## 启动桌面

```powershell
cargo run --locked -p dm-desktop
```

桌面应用在进程内启动 Axum 并使用系统分配的回环端口。将窗口中的服务地址复制到浏览器，可以同时连接桌面启动的实例。两端应显示同一个 PID，实时事件栏应显示收到 `hello`。关闭桌面窗口会结束事件流并释放监听端口。

`dm-server` 在编译时嵌入 `frontend/dist`。迁移期的 TypeScript 页面复用 `web/src` 下的旧版共享组件和主题，根目录的 `npm ci` 会安装这些组件使用的依赖。改前端后，先重新运行 `npm --prefix frontend run build`，再运行 Cargo。

## 本地用量采集

桌面和 Web 共用配置。默认每 15 秒检查本地日志，SQLite 提交后通过 SSE 的 `usage-updated` 通知两端刷新。总览、明细和 CLI 查询共用筛选规则，费用在查询时计算。

可在新版数据目录创建 `config.json`，或用 `DORAMONITOR_REWRITE_CONFIG` 指定文件。文件里的相对路径以配置文件目录为基准；新版环境变量优先于文件，文件优先于工具自己的环境变量和自动发现。示例：

```json
{
  "dataDir": "data",
  "pricingFile": "pricing.json",
  "sources": {
    "codex": "~/fixtures/codex",
    "kimi-code": "~/fixtures/kimi"
  }
}
```

修改 `sources` 后重启；只有路径改变的工具重扫，其他工具复用已提交的采集缓存。新版可从空目录直接扫描原始来源，不需要旧库或旧版数据目录。

| 环境变量 | 用途 |
| --- | --- |
| `DORAMONITOR_REWRITE_DATA_DIR` | 新版写入目录，默认 `~/.doramonitor-rewrite`。同一目录只能有一个采集进程。 |
| `DORAMONITOR_REWRITE_CONFIG` | 指定新版 JSON 配置文件；默认在新版数据目录查找可选的 `config.json`。 |
| `DORAMONITOR_REWRITE_CODEX_HOME` | Codex 源目录。省略时使用 `CODEX_HOME`，再回退到 `~/.codex`。 |
| `DORAMONITOR_REWRITE_KIMI_HOME` | Kimi Code 源目录。省略时使用 `KIMI_CODE_HOME`，再回退到 `~/.kimi-code`。 |
| `DORAMONITOR_REWRITE_CLAUDE_HOME` | Claude Code，省略时使用 `CLAUDE_CONFIG_DIR` 或 `~/.claude`。 |
| `DORAMONITOR_REWRITE_DSH_HOME` | DeepSeek Harness，省略时使用 `DSH_HOME` 或 `~/.dsh`。 |
| `DORAMONITOR_REWRITE_OMP_HOME` | Oh My Pi，省略时使用 `PI_CODING_AGENT_DIR` 或 `~/.omp/agent`，兼容旧目录。 |
| `DORAMONITOR_REWRITE_ZCODE_HOME` | ZCode，省略时使用 `ZCODE_HOME` 或 `~/.zcode`。 |
| `DORAMONITOR_REWRITE_GROK_HOME` | Grok Build CLI，省略时使用 `GROK_HOME` 或 `~/.grok`。 |
| `DORAMONITOR_REWRITE_CURSOR_CACHE` | Cursor 账号日汇总缓存；默认在新版数据目录读取 `cursor-usage.json`，也可用配置项 `cursorCache` 指定。先按日期和模型扣除本地 CLI 明细，剩余用量标为估算。Rust 不读取账号凭据，也不主动刷新该缓存。 |
| `DORAMONITOR_REWRITE_ANTIGRAVITY_HOME` | 直接指定一个含 `conversations/` 的数据目录；也支持旧 `ANTIGRAVITY_HOME`、`ANTIGRAVITY_CLI_HOME` 和 `GEMINI_CLI_HOME`。未指定时发现默认 App/CLI 和 Orca 会话目录。 |
| `DORAMONITOR_REWRITE_PRICING` | 价目覆盖 JSON；默认新版数据目录的 `pricing.json`。支持 `fxRate`、`customPrices`，以及 `modelAliases`（原始模型名到显示名的精确映射）；修改文件后下一次查询即生效，不重扫。显示别名不改变模型筛选键或计费身份。 |
| `DORAMONITOR_REWRITE_LEGACY_DB` | 旧库副本的路径。设置后使用只读查询模式。八种工具的 `usage_daily_legacy` 进入按日聚合，逐请求明细仍从 `usage_records` 读取。 |

旧版价目和模型显示别名变化后，运行 `node scripts/rewrite-price-catalog.cjs` 生成 Rust 使用的静态价目。已验证的编解码差异是 Codex 拼接的 Zstandard 归档。Rust 读取每一帧，某些 Node 版本的旧解压路径只返回第一帧。

Codex、Kimi Code、Claude Code、dsh 和 Oh My Pi 读取各自的会话日志；ZCode 和 Antigravity 以只读方式查询源 SQLite，Antigravity 只解码使用量、模型、时间和工作区等元数据；Grok Build CLI 读取 `usage.json` 与 `meta.json`。Windows 自动发现还可读取 WSL 中已可访问的 Grok 和 Antigravity 目录。未找到的数据源标为 `unavailable`，不清除上次已提交的用量。

### 只读查询和分页

先用任一启动入口完成采集，再运行下面的命令。CLI 可与采集进程同时使用，也可在停服后查询已提交的用量；不会获取写锁或启动扫描。

```powershell
cargo run --locked -p dm-cli -- usage summary --range 30d --tool codex,kimi-code
cargo run --locked -p dm-cli -- usage records --tool codex --limit 20
```

HTTP `/api/usage/query`、`/api/usage/records` 和 CLI 默认查全部历史。`start`、`end` 是含首尾的本地日，`day` 进一步取交集；`from`、`to` 是 UTC 毫秒的半开区间 `[from, to)`。显式日期或毫秒边界优先于预设范围；仅选 `24h` 时按滚动的 24 小时查询。

明细按时间和行 ID 从新到旧排列。下一页使用上次返回的 `nextCursor`，通过 HTTP `after` 或 CLI `--after` 传入，并沿用原筛选；不要和 `offset` 混用。新追加到游标之前的记录不会挤动后续页面。分页并不锁住跨请求的数据库快照；若要看最新结果，或采集修正了已有记录的时间，应清掉游标从第一页重查。

### 采集缓存与迁移

- `dm-collect` 的来源注册表集中管理工具目录、文件发现和解析。SQLite 的 `scan_state` / `scan_files` 保存已提交的、去重前的文件贡献。重启复用文件戳未变的缓存，主副本删除时可由仍存在的重复记录补位。近期修改的文件会再次检查，避免文件戳精度不足导致漏采。
- 普通 JSONL 日志支持从上次确认的完整行续读，覆盖 Codex、Kimi Code、Claude Code、dsh 和 Oh My Pi。dsh 的 Zstandard 日志只在完整帧与行边界提交进度；不完整尾部在下次扫描重试。游标、校验指纹和各适配器的解析状态与用量同事务保存，不保存原始日志正文。
- 文件缩短、已探测到替换或改写、配置变化时重读。增长时核对文件身份，并抽样核对历史内容；这不是整文件完整性校验。Codex 压缩归档、SQLite 源库和 Grok / Cursor JSON 快照仍只重读发生变化的文件。
- 一个工具扫描成功后，SQLite 按请求键插入新行、更新变化行并删除已消失的行。仍存在的重复副本沿用同一个键；没有稳定身份的记录按源文件与文件内顺序区分。只更新到游标时不会改写明细或触发 `usage-updated`。用量、工具事件和文件缓存同事务提交，失败仍可读取上次成功的数据。
- 新版 schema v4 保留 v3 的现有用量，增加内部请求键和 `latencyApprox`。每个工具首次成功扫描后才用带键的结果替换该工具的旧记录；源暂时不可用时仍显示已存用量。SQLite 源的 WAL、Antigravity 工作区库和 Grok 的 `meta.json` 变化都会使对应缓存失效。金额仍按查询时的价目计算。
- Codex 的 `latencyMs` 由 rollout 事件估算；只有看到可信的输出开始时间才估算 `firstTokenMs`。两者分别标记 `latencyApprox` 和 `ttftApprox`。无法确定时留空，不改变请求数或 Token。

### 工作区与会话元数据

SQLite 会话索引覆盖七个来源。`Grok Build / Cursor` 的请求标识和日汇总不会生成会话。

| 来源 | 身份与元数据 |
| --- | --- |
| Codex | rollout 的 `session_meta`；用量只关联可信头部之后的同身份记录。活动、归档副本共享身份。 |
| Kimi Code | 来源根、原生工作区、会话目录；`state.json` 提供标题、工作目录和时间，活动与归档目录共享身份。 |
| Claude Code | 日志的原生 `sessionId` 与文件名互相确认，避免把 fork 复制的父会话归给子会话；只取显式标题。 |
| DeepSeek Harness | `session` 头和 `session/title`；普通和压缩日志使用同一解析规则。 |
| Oh My Pi | `session` 头和固定标题槽；不引用消息正文。 |
| ZCode | 源 SQLite 的 `session.id`，按同一数据库里的身份关联请求；已删除会话不进入索引。 |
| Antigravity | `conversation_summaries.db`、`conversations/<id>.db` 与原生 `brain` 转录路径按同一来源根和 ID 合并。不读摘要 `preview` 或转录正文；只剩转录路径时，工作区和标题留空。 |

索引允许零用量，缺少可信会话身份的请求仍保留在用量账本。会话元数据、用量关联和游标同事务提交，不把正文、工具参数或 `lastPrompt` 入库。v5 升级保留 v4 用量；新增索引来源通过缓存格式更新重扫自己的原始数据，不迁移旧版数据库。

差量写入仍比较该工具本轮的完整去重结果，并不等于只计算新增记录。针对当前全量快照驻留、纯定时全盘扫盘与明细表直扫的定稿底层重构方案（事件驱动监听、增量下沉存储、无金额日桶与防撕裂缓存）见 [底层采集与存储定稿设计](rewrite-collect-store-design.md)。

### 采集与查询性能基线

```powershell
cargo build --locked --release -p dm-server --example rewrite_benchmark
node scripts/rewrite-benchmark.cjs 10000 20
```

参数是日志数和查询采样次数。快速验证可用 `512 7`。脚本生成隔离的 Codex 和 Kimi Code 样本，新旧版顺序读取同一批文件，分别使用新建的数据库和采集缓存。每次首扫前预读源文件，不清理操作系统文件缓存；首扫计时包含开库、扫描和提交，不包含进程启动、HTTP、轮询等待或浏览器。增量阶段测 9 次未修改扫描（覆盖 Windows 的 8 个复核分组；v5 基线测了 5 次），再往 16 个已有文件各追加 1 条请求。查询使用相同的 30 天范围、3 次预热、单并发。绕过结果缓存的查询使用等效的截止时间条件；重复查询保留各自的结果缓存行为。

Windows 11（build 26200）、Ryzen 9 7950X、Node 24.15.0、Rust 1.100.1 release。单次基准：1 万个 JSONL 文件，首扫 4 万条，追加后 40,016 条。两边的请求数、Token 分项和费用相同，重启均复用全部 1 万份缓存。

| 指标 | 旧版 Node（本轮） | Rust v5（优化前） | Rust v6（本轮） |
| --- | ---: | ---: | ---: |
| 空库首扫 | 29.18 s | 5.65 s | 6.08 s |
| 已有缓存重启后首扫 | 4.93 s | 1.77 s | 1.00 s |
| 无变化扫描，中位数 | 472 ms | 1,580 ms | 702 ms |
| 追加 16 条后扫描并提交 | 1.62 s | 1.99 s | 0.97 s |
| 30 天聚合 p95，绕过结果缓存 | 251.9 ms | 172.5 ms | 100.1 ms |
| 30 天聚合 p95，重复同一查询 | 0.19 ms | 155.8 ms | 93.0 ms |

本轮空库首扫约为同轮 Node 的 21%，30 天未缓存查询 p95 低于 150 ms；无变化扫描比 v5 快 56%，仍比同轮 Node 慢。新索引沿用 `(tool, day)` 前缀并匹配用量分组，避免代表性查询的临时排序；v5→v6 保留原有用量和采集缓存。Rust 没有加入查询结果缓存。

Windows 优先比较目录枚举携带的文件属性，发现新文件、变化或近期写入时仍查询实时属性；解析前后继续验证文件戳。正常关闭句柄的写入走常规更新；若打开的写入句柄导致目录属性暂时不刷新，连续正常扫描最多 8 轮会实时复核一次该文件。WAL 和 `meta.json` 等依赖照常检查。

上表是墙钟耗时，不能判定单核 CPU 门槛；也不覆盖其他六种来源、空闲 RSS 或桌面安装包。后续四阶段底层重构与对应性能目标见 [底层采集与存储定稿设计](rewrite-collect-store-design.md#9-分阶段实施路线与验收门禁)。

## 本地检查

```powershell
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
node scripts/rewrite-price-catalog.cjs --check
node scripts/rewrite-parity.cjs
```

对账脚本为八种工具生成隔离样本，对照旧版 Node 和新版 Rust 的用量、汇总及金额；另查验新版七源会话索引、零用量、精确归属、归档、重启与元数据隐私。它也覆盖价目重查、WAL 追加时已有行 ID 不变、单工具失败隔离、SSE 和旧库只读回放。运行前先用 `cargo build --locked -p dm-cli` 构建新版 CLI。
