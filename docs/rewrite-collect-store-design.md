# DoraMonitor 新版底层架构与采集存储设计（定稿）

> **历史归档**：本文为 Rust 重写阶段的设计定稿，项目现已更名为 **TokenPulse** 并取代旧版（归档于 `legacy-node-v1`）。最新架构说明见 [docs/architecture.md](./architecture.md)。

> 本文为 `工作分支` 新版底层（`dm-core` / `dm-collect` / `dm-store` / `dm-server`）的定稿架构方案。
> 它基于 v6 实测基线中暴露的结构性瓶颈，并结合对 `farion1231/cc-switch` 与 `zuoliangyu/AI-Session-Viewer` 两个开源项目底层源码的调研取舍，确立一套**事件驱动、增量下沉存储、无金额日桶加速、防撕裂缓存且严格保留 DoraMonitor 核心口径**的底层实现方案。

---

## 1. 现状诊断（基于 v6 实测基线）与定稿目标

当前工作区已建立良好的正确性底座（单目录写锁、SQLite WAL 读写隔离、游标与数据同事务提交、行/帧级断点续读、七源原生会话元数据索引、查询时现算金额）。但在 Windows 基准测试（10,000 个 JSONL 文件、40,000 条请求，见 [rewrite-development.md](rewrite-development.md#采集与查询性能基线)）下，过渡实现暴露出四个结构性瓶颈：

| 瓶颈 | 当前实现根因 | v6 实测表现 |
| :--- | :--- | :--- |
| **全量快照驻留与写入放大** | `Collector.cache` 与 `scan_files` JSON BLOB 保存所有文件的全量 `ParsedFile.records`；任意 1 个文件变动都会触发 `usage_snapshot()` 全量排序克隆及 `sync_usage()` 全表 `UPSERT` + `delete_absent` | 追加 16 条提交耗时 **0.97 s**（v5 为 1.99 s）；重启需反序列化 10,000 份大 JSON；内存与耗时随历史线性增长 |
| **纯定时全盘扫盘与稳态开销** | 每 15 秒单线程串行 `WalkDir` 8 个工具；Windows 虽已引入 `listing_file_stamp`，但 8 分片每轮仍对 1/8 文件强制 live `stat`，并重复执行 `canonicalize()`、`kimi::Metadata::load()` 与大 `BTreeMap`/`BTreeSet` 集合差 | 无变化扫描中位数 **702 ms**（同轮 Node 为 472 ms），且新对话最长需等待 15 秒才可见 |
| **查询连接重建与明细表全扫** | `Reader::usage` / `Reader::records` 每次请求重新 `Connection::open_with_flags`；缺少 `synchronous`/`temp_store`/`cache_size` PRAGMA；聚合直接对 `usage_records` 跑 10 维度 `GROUP BY`；无服务端结果缓存，每次翻页重复 `SELECT COUNT(*)` | 30 天未缓存聚合 p95 **100.1 ms**，重复查询 **93.0 ms**（Node 缓存命中 0.19 ms） |
| **解析状态无界膨胀与 M3 缺底座** | `claude::State` / `codex::State` 等随 `CachedFile` 以 JSON 落盘且缺少窗口裁剪；尚未建立面向 M3（会话浏览、多设备同步）的按需正文缓存与并发安全读缓存 | 长会话续读状态体积不可控，不利于压低稳态 RSS（候选目标 ≤ 25 MB） |

### 定稿目标与不可妥协的业务红线

1. **红线不退化**：
   - **保留全历史逐请求明细**（不裁剪旧明细）；
   - **金额绝不固化入库**（查询时按当前价目、汇率、自定义价格与模型别名现算，改价零重扫全历史回溯）；
   - **精确跨文件语义**：支持跨文件去重与删除主副本后次副本自动补位、支持多文件合并会话元数据并回填工作区、支持 Cursor 账号日汇总扣除本地 Grok CLI 明细、支持只读 CLI 不抢写锁独立查库。
2. **性能与资源目标**：
   - **稳态无变化**：平时走文件系统事件驱动，15 秒窗口稳态 CPU 趋近 **0%**，新请求 **< 1 s** 触发 SSE 刷新；兜底并行全扫显著低于同轮 Node（≤ 400 ms）；
   - **增量提交**：追加 16 条从 **0.97 s 降至 < 50 ms**（复杂度从 $O(N_{\text{total}})$ 降至 $O(N_{\text{new}})$）；
   - **查询延迟**：30 天无缓存聚合 p95 **< 15 ms**，服务端缓存命中 **< 1 ms**；
   - **内存与扩展**：移除全量 `ParsedFile` 内存驻留，稳态 RSS 逼近 **≤ 25 MB**；新增请求属性支持零迁移扩展或单工具局部回填。

---

## 2. 参考实现源码取舍（`cc-switch` 与 `AI-Session-Viewer`）

| 能力维度 | 借鉴来源与采纳方案 | 明确不照搬的部分与原因 |
| :--- | :--- | :--- |
| **轻量游标下沉与并行扫描** | **`cc-switch`**（`session_log_sync` + `run_sync_steps`）：游标（文件戳、字节偏移、尾部指纹、极小解析状态）直接落 SQLite；兜底扫描先一次性预取全部游标，再用 `std::thread::scope` 按工具并行执行 IO 与解析，串行提交事务。 | 不照搬采集器直接持 `&Database` 写库——DoraMonitor 保持 `dm-collect` 严格零 DB 依赖。 |
| **事件驱动文件监听与自愈** | **`AI-Session-Viewer`**（`watcher_batch.rs` + `fs_watcher.rs`）：`notify::RecommendedWatcher` 监听各工具根目录 + `collect_until_quiet` 尾部防抖（300ms / 1s）+ `RootWatchState` 周期性自愈目录晚创建与删除重建 + 按脏路径精确增量更新。 | 不照搬仅靠 Watcher 而不设兜底——WSL（`\\wsl$\...`）、硬链接或 OS 事件队列溢出可能丢事件，必须保留低频并行兜底巡检。 |
| **日聚合表与 SQLite 调优** | **`cc-switch`**（`database/mod.rs` + `usage_rollup.rs`）：采用 `WAL`、`synchronous=NORMAL`、`temp_store=MEMORY`、`cache_size=-16000`、`auto_vacuum=INCREMENTAL`；建立 `usage_daily_rollups` 加速按日统计。 | 绝不照搬 `rollup_and_prune` 删除 30 天前明细及把美元金额固化入日桶——DoraMonitor 日桶表**只存无金额聚合量**，明细全量保留。 |
| **并发防撕裂与计数缓存** | **`cc-switch`**（`read_cache.rs` + `LogCountCache`）：`ReadCache` 在锁外查库前捕获 `generation` 代次，写回前再次核对代次防止并发写污染缓存；分页复用 `LogCountCache` 避免反复 `COUNT(*)`。 | 结合 DoraMonitor 自身的 `revision + pricing_stamp` 作为代次源，CLI 只读模式仍直读 SQLite。 |
| **写中防撕裂与细粒度并发** | **`AI-Session-Viewer`**（`codex/usage_cache.rs`）：单文件解析前后双检 `FileSignature(mtime_ns, len)`，拒绝缓存正在写入中的半截快照。 | 不照搬单文件 JSON 盘镜像缓存（`codex-usage-cache.json`），所有持久化状态统一归口到 SQLite 事务。 |
| **M3 会话正文内存控制** | **`cc-switch`**（`TranscriptCache` 条数 + 字节预算双上限 LRU）+ **`AI-Session-Viewer`**（`CachedMessages` `Arc<[DisplayMessage]>` 尾部热窗分页）。 | 正文、工具参数与凭据绝不进入用量 SQLite 或同步摘要，仅按需解码并在内存中受字节上限约束。 |

---

## 3. 目标架构与严格分层边界

本方案严格遵守 [rewrite-plan.md](rewrite-plan.md) 确立的 Workspace 边界，**不引入任何跨层反向依赖**：

```mermaid
flowchart TB
    subgraph Trigger["变更触发与调度（dm-server）"]
        watcher["notify FS Watcher · 尾部防抖 + RootWatchState"]
        fallback["启动首扫 / 低频并行兜底全扫"]
        sched["单写者调度器"]
        watcher -->|"脏路径批次"| sched
        fallback -->|"全量核对"| sched
    end

    subgraph Collect["增量解析层（dm-collect · 零 DB 依赖）"]
        view["轻量 SourceCheckpointView"]
        parsers["8 工具并行发现与续读 · 有界 ParserState"]
        delta["按文件 SourceDelta（Append / Replace / TouchStamp / Remove）"]
        view --> parsers --> delta
    end

    subgraph Store["事务存储与只读层（dm-store · SQLite WAL）"]
        writer["Writer 单写者事务（source_files / usage_records / conflicts / sessions / rollups）"]
        reader["Reader 复用只读连接（日桶 / 明细双轨路由）"]
    end

    subgraph Serve["服务与缓存层（dm-server / dm-cli / dm-desktop）"]
        cache["Generation-Guarded ReadCache + LogCountCache"]
        api["Axum HTTP / SSE 与 CLI 只读查询"]
        cache --> api
    end

    sched -->|"传入轻量检查点"| view
    delta -->|"提交增量"| writer
    writer -->|"rescan_paths（仅删档补位）"| sched
    writer -->|"推进 generation + SSE"| cache
    reader --> cache
```

### 各 Crate 职责边界

| Crate | 职责 | 明确不负责 |
| :--- | :--- | :--- |
| **`dm-core`** | 共享领域模型（`Tool`、`Record`、`RecordMetadata`、`SessionKey`、`Pricer`、工作区与身份规则），预留可选扁平扩展属性容器 | 文件 IO、SQLite、并发调度 |
| **`dm-collect`** | 来源目录解析、单路径/全量发现、行/帧级断点续读、有界 `ParserState`；只读输入轻量检查点视图，输出按文件划分的 `SourceDelta` | 访问 SQLite、持有全量历史 `ParsedFile`、全局去重裁决 |
| **`dm-store`** | SQLite 迁移、单写者事务、冲突裁决与补位路径计算、多文件会话合并与工作区回填、Cursor 按日局部对账、无金额日桶局部重算、复用只读连接与双轨查询 | 启动文件系统监听、HTTP/SSE 推送、应用层 LRU 缓存 |
| **`dm-server`** | `notify` Watcher 与低频并行兜底调度、串行事务提交与 `rescan_paths` 回流、Generation-Guarded `ReadCache` 与 `LogCountCache`、HTTP/SSE 与设置管理 | 自行解析源日志、绕过 `dm-store` 读写 SQLite |
| **`dm-cli` / `dm-desktop`** | 双入口外壳；CLI 直接复用 `dm-store::Reader` 只读查库，永不抢写锁 | 各自维护独立查询口径 |

### 两个跨层零耦合约束

1. **删档补位不让 `dm-collect` 查库**：删除某 `source_file_id` 时，若该文件在 `record_conflicts` 中是去重赢家，`dm-store` 在事务提交后返回受影响的候选备胎文件路径集合 `rescan_paths`（常态为空，删档时通常 0~数个文件）；由 `dm-server` 调度器立即下发给 `dm-collect` 重读这极少数文件并补提交。
2. **Cursor 账号对账不让 `dm-collect` 查库**：`dm-collect` 仅解析 `cursor-usage.json`（账号级日汇总）和变动过的本地 Grok `usage.json`；`dm-store` 在事务内读取受影响 `day` 的本地 `grok:*` 汇总，调用共享纯函数 `cursor::reconcile_day` 完成扣除与估算差额入库。

---

## 4. 变更发现与混合调度设计（`dm-server` + `dm-collect`）

### 4.1 主路径：事件驱动 `notify` FS Watcher

借鉴 `AI-Session-Viewer` 的 `watcher_batch.rs` 与 `fs_watcher.rs`，在 `dm-server` 后台任务中运行文件系统监听线程：

1. **只监听已配置的工具根目录，绝不监听父目录**：通过 `RootWatchState` 跟踪每个根目录的 `(present, watched)` 状态；每 5~10 秒核对一次 `root.is_dir()`：
   - 原本不存在的目录在运行期间创建（例如用户刚安装某 CLI）→ 自动 `watch` 并触发该工具一次兜底全扫；
   - 目录收到 `Remove` / `Modify(Name)` 事件导致 OS watch 失效或目录被重建 → 先 `unwatch` 忘掉旧句柄，再重新 `watch` 并触发该工具全扫。
2. **尾部防抖批处理（`collect_until_quiet`）**：收到首个事件后，等待 `quiet_period = 300ms`（总上限 `max_wait = 1s`）收集同一次爆发写入的全部路径，合并去重后交由调度器处理。
3. **路径归一化与按路径增量更新**：
   - 将脏路径按所属工具与根目录过滤；
   - SQLite 伴生文件（`*-wal` / `*-shm`）映射到对应 `.db`/`.sqlite` 主文件，Grok `meta.json` 映射到同目录 `usage.json`，过滤掉无关临时文件；
   - 调用 `dm-collect::scan_paths(&checkpoints, &dirty_paths)` 只对变动文件做 `stat`、续读或标记 `Remove`，**完全跳过全盘 `WalkDir`**。
4. **事件溢出降级**：当 `notify` 返回 `Rescan` 标志或队列溢出错误时，标记对应工具执行一次兜底全扫，保证最终一致。

### 4.2 兜底路径：启动首扫 + 低频并行全盘核对

由于 WSL 跨文件系统（`\\wsl$\...`）、硬链接以及部分文件系统通知限制可能丢失个别事件，保留低频兜底全扫（默认每 **5 分钟**一次；对位于 WSL UNC 路径或无法注册 OS watch 的来源可缩短至 30~60 秒）：

1. **8 工具并行发现与解析**：调度器从 `dm-store` 一次性预取轻量 `SourceCheckpointView`（参考 `cc-switch` 的 `load_sync_cursors`），在 `spawn_blocking` 中通过 `std::thread::scope` 并行执行各工具的发现与只读解析，最终在主写者线程按工具顺序提交 SQLite 事务。
2. **消除无谓重复 IO**：
   - `Locations` 的 `canonicalize()` 结果仅在初始化或配置变更时计算并缓存；
   - `kimi::Metadata` 对 `config.toml` 与 `workspaces.json` 先比对 `FileStamp`，未变时复用缓存；
   - 目录枚举继续复用 Windows `DirEntry::metadata()`（`WIN32_FIND_DATA`），取消每 15 秒一次的 1/8 分片强制 live `stat`；仅对上次处于 `RACY_WINDOW`（2 秒内）的少数活跃文件以及兜底全扫周期做实时 `stat` 复核。

---

## 5. 增量解析契约与状态裁剪（`dm-collect`）

`dm-collect` 不再持有全量 `ParsedFile` 内存表，只针对变动路径输出增量动作：

```rust
pub struct FileCheckpoint {
    pub stamp: Stamp,
    pub cursor: Option<CursorHeader>, // offset + FileIdentity + sample fingerprint
    pub parser_state: Option<Vec<u8>>, // postcard 二进制编码的有界状态
}

pub enum FileAction {
    /// 仅追加完整新行 / 完整 Zstd 帧（Codex JSONL / Kimi / Claude / DSH / OMP）
    Append {
        path: PathBuf,
        stamp: Stamp,
        cursor: CursorHeader,
        parser_state: Option<Vec<u8>>,
        new_rows: Vec<ParsedRecord>,
        new_events: Vec<ToolEvent>,
        observations: Vec<SessionObservation>,
    },
    /// 整文件重读（快照 / Zstd 归档 / 截断重写 / 删档补位）
    Replace {
        path: PathBuf,
        stamp: Stamp,
        cursor: Option<CursorHeader>,
        parser_state: Option<Vec<u8>>,
        rows: Vec<ParsedRecord>,
        events: Vec<ToolEvent>,
        observations: Vec<SessionObservation>,
    },
    /// 文件戳已变但未产出新完整记录（如 racy 复检或仅写了半行/无关事件）
    TouchStamp {
        path: PathBuf,
        stamp: Stamp,
        cursor: Option<CursorHeader>,
        parser_state: Option<Vec<u8>>,
    },
    /// 磁盘文件已删除
    Remove { path: PathBuf },
}
```

### 关键解析不变量

- **写中防撕裂**：每次读文件前后校验 `Stamp`（含依赖文件 `-wal` / `meta.json`）；若读取期间文件变化，丢弃本次结果并在下一次防抖/巡检重试，不污染游标。
- **`ParserState` 二进制化与滑动窗口裁剪**：使用 `postcard` 替代 `serde_json` 编码 `ParserState`；对 `Claude`（`chain` / `windows` / `api_requests`）与 `Codex`（`turns` / `timing`）的跨行引用表设置滑动容量上限，已结算且超出回看窗口的节点及时淘汰。
- **Claude 流式多块原地更新**：同一 `message.id` 后续分块追加导致 token 或估算耗时更新时，产出携带同一 `Signature::Native(msg_id)` 的 `ParsedRecord`，由 `dm-store` 通过 `ON CONFLICT(tool, record_key) DO UPDATE` 原地更新该行，保留原有行 `id` 不破坏游标分页。

---

## 6. 存储层详细设计（`dm-store` · SQLite WAL）

### 6.1 PRAGMA 与连接复用策略

- **写连接（`Writer::open`）**：
  - 新建库建表前设置 `PRAGMA auto_vacuum = INCREMENTAL;`；
  - 每次打开统一配置：`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;`。
- **读连接（`Reader`）**：
  - 不再每次查询调用 `Connection::open_with_flags`；内部维护轻量只读连接复用（如 `thread_local!` 或小容量连接池），连接打开时配置：`PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;`。
  - CLI 与 HTTP 共享 `Reader`，自动获得连接复用与双轨查询加速。

### 6.2 表关系总览

```text
source_config_state (工具级全局配置签名与 parser_version)

source_files (轻量文件戳、续读游标、二进制有界 ParserState，不含历史 records)
   ├── 1:N ──▶ usage_records (全历史明细，按 source_file_id 归属，无金额，含 extra 扩展列)
   ├── 1:N ──▶ file_event_counts ──(局部汇总)──▶ event_counts
   └── 1:N ──▶ session_observations ──(局部合并)──▶ session_index
                                                        │
usage_records ──(按旧日 ∪ 新日局部重算)──▶ usage_daily_rollups (无金额预聚合日桶)
                                                        │
record_conflicts (稀疏表：仅存跨文件同 key 冲突的备胎 file_id，常态近乎为空)
```

### 6.3 核心表结构

#### ① `source_config_state` 与 `source_files`（替代 `scan_state` / `scan_files`）

```sql
CREATE TABLE source_config_state (
  tool           TEXT PRIMARY KEY NOT NULL,
  parser_version INTEGER NOT NULL,
  config_hash    BLOB NOT NULL  -- homes/scopes/timezone/Kimi 元数据指纹
);

CREATE TABLE source_files (
  file_id            INTEGER PRIMARY KEY,
  tool               TEXT NOT NULL,
  path               BLOB NOT NULL,
  priority           INTEGER NOT NULL,
  mtime_ns           INTEGER NOT NULL,
  size               INTEGER NOT NULL,
  deps_hash          BLOB,             -- 依赖文件 (-wal / meta.json) 的时间戳与大小哈希
  format             INTEGER NOT NULL, -- 0:Jsonl 1:ZstdFrames 2:ZstdSnapshot 3:JsonSnapshot 4:Sqlite
  cursor_offset      INTEGER,          -- NULL 表示整文件快照
  cursor_identity    BLOB,             -- FileIdentity (created + unix dev/ino)
  cursor_fingerprint INTEGER,          -- 游标边界前抽样指纹
  parser_state       BLOB,             -- postcard 编码的有界续读状态
  has_contributions  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tool, path)
);
CREATE INDEX idx_source_files_tool ON source_files(tool);
```

#### ② `usage_records`（全历史账本，增加归属与扩展列）

在现有 `usage_records` 基础上新增：

```sql
ALTER TABLE usage_records ADD COLUMN source_file_id INTEGER REFERENCES source_files(file_id) ON DELETE CASCADE;
ALTER TABLE usage_records ADD COLUMN row_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_records ADD COLUMN extra TEXT; -- 低频/明细扩展属性 JSON 袋（无扩展时为 NULL）

CREATE INDEX idx_usage_source_file ON usage_records(source_file_id);
CREATE INDEX idx_usage_time_id     ON usage_records(time DESC, id DESC);
```

> `rate_key` 仍仅由请求客观特征（时间特征与 Token 结构）决定；金额字段绝不入库。

#### ③ `record_conflicts`（稀疏跨文件冲突表）

仅在多个文件产出相同 `(tool, record_key)` 时写入（如 Codex 活跃/归档双份 rollout、Kimi fork 复制父会话），**99%+ 无重复请求不进此表**：

```sql
CREATE TABLE record_conflicts (
  tool           TEXT NOT NULL,
  record_key     BLOB NOT NULL,
  source_file_id INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  priority       INTEGER NOT NULL,
  mtime_ns       INTEGER NOT NULL,
  PRIMARY KEY (tool, record_key, source_file_id)
);
CREATE INDEX idx_conflicts_file ON record_conflicts(source_file_id);
```

- **冲突裁决**：入库发生 `(tool, record_key)` 冲突且来源 `source_file_id` 不同时，将当前赢家与挑战者记入 `record_conflicts`，按该工具既有顺序规则（`priority ASC`，启用 `order_by_mtime` 时再按 `mtime_ns ASC`，最后按 `path ASC`）决定是否覆写 `usage_records`。
- **删档补位**：删除某 `source_file_id` 前，记录其原本归属的 `usage_records` 所属 `day` 集合，并查出因该文件消失而失去赢家的冲突备胎 `source_file_id` 对应路径，事务提交后以 `rescan_paths` 返回给调度器重读。

#### ④ `session_observations` & `session_index`（多文件会话合并与工作区联动）

```sql
CREATE TABLE session_observations (
  source_file_id  INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  tool            TEXT NOT NULL,
  scope           BLOB NOT NULL,
  session_id      TEXT NOT NULL,
  workspace_key   TEXT NOT NULL,
  workspace_name  TEXT NOT NULL,
  title           TEXT,
  created_at      INTEGER,
  updated_at      INTEGER,
  archived        INTEGER NOT NULL,
  from_state      INTEGER NOT NULL,
  PRIMARY KEY (source_file_id, scope, session_id)
);
CREATE INDEX idx_session_obs_identity ON session_observations(tool, scope, session_id);
```

- 单文件变动只更新该 `source_file_id` 的观测行，收集受影响的 `(tool, scope, session_id)`，仅针对这些会话拉取观测行运行 `merge_session` 更新 `session_index`。
- 若 `KimiCode` / `Antigravity` 合并后的工作区发生变更，同事务内更新关联 `usage_records` 的 `workspace_key` / `workspace_name`，并把受影响行的 `day` 并入本轮日桶重算队列。

#### ⑤ `file_event_counts` & `event_counts`

```sql
CREATE TABLE file_event_counts (
  source_file_id INTEGER NOT NULL REFERENCES source_files(file_id) ON DELETE CASCADE,
  day            TEXT NOT NULL,
  name           TEXT NOT NULL,
  count          INTEGER NOT NULL,
  PRIMARY KEY (source_file_id, day, name)
);
```

文件更新或删除时只改写该 `source_file_id` 的事件切片，并仅对受影响的 `(tool, day, name)` 重算写回 `event_counts`。

#### ⑥ `usage_daily_rollups`（无金额预聚合日桶表）

严格对齐现有 `usage_group!(credits)` 的分组不变量，保证与明细表全量聚合结果 **bit-for-bit 一致**：

```sql
CREATE TABLE usage_daily_rollups (
  device           TEXT NOT NULL DEFAULT 'local',
  day              TEXT NOT NULL,
  tool             TEXT NOT NULL,
  workspace_key    TEXT NOT NULL,
  workspace_name   TEXT NOT NULL,
  model            TEXT NOT NULL,
  model_display    TEXT NOT NULL,
  model_resolved   TEXT NOT NULL,
  rate_key         TEXT NOT NULL, -- NULL 归一化为 '' 且配合 anomaly_row_id 保真
  has_credits      INTEGER NOT NULL DEFAULT 0,
  anomaly_row_id   INTEGER NOT NULL DEFAULT 0, -- 常规为 0；仅对 rate_key IS NULL 或 cs + cl > cc 的行填原 row id
  requests         INTEGER NOT NULL,
  i                INTEGER NOT NULL,
  o                INTEGER NOT NULL,
  cr               INTEGER NOT NULL,
  cc               INTEGER NOT NULL,
  cs               INTEGER NOT NULL,
  cl               INTEGER NOT NULL,
  credits          REAL NOT NULL DEFAULT 0.0,
  PRIMARY KEY (
    device, day, tool, workspace_key, workspace_name,
    model, model_display, model_resolved, rate_key, has_credits, anomaly_row_id
  )
);
CREATE INDEX idx_rollups_day_tool ON usage_daily_rollups(day, tool);
CREATE INDEX idx_rollups_workspace_day ON usage_daily_rollups(workspace_key, day);
```

- **事务内局部重算（旧日 ∪ 新日双集合）**：每笔写事务追踪所有**变更前**（被删除、被覆写、工作区被回填前）和**变更后**（新增、更新、对账后）涉及的 `(device, day, tool)`；提交前仅删除这些受影响日桶并从 `usage_records` 重新 `INSERT ... SELECT ... GROUP BY` 生成（常规追加仅重算当天 1 个工具，耗时毫秒级）。
- **天然适配 M3 多设备同步**：表主键自带 `device` 列，对端同步摘要落库后即可直接参与统一日聚合与筛选。

---

## 7. 双轨查询与代次防撕裂缓存（`dm-store::Reader` + `dm-server`）

1. **双轨查询路由（CLI 与 HTTP 共用）**：
   - 未传入毫秒级边界 `from` / `to`（覆盖 `all`、`today`、`7d`、`14d`、`30d`、`90d`、`start`、`end`、`day`）→ 查询 **`usage_daily_rollups`** 再经 `Pricer` 现算金额，扫表行数从数万降至数百；
   - 传入 `from` / `to`（如 `24h` 滚动窗）或查询逐请求分页明细 `/api/usage/records` → 查询 `usage_records`。
2. **Generation-Guarded `ReadCache`（借鉴 `cc-switch`）**：
   - `UsageState` 维护单调递增 `generation: AtomicU64`（每次 `Writer` 提交改变用量或 `pricing.json` 的 `FileStamp` 变化时递增）；
   - 查询缓存命中判定逻辑：读缓存前捕获 `gen`，未命中时在**锁外**执行 SQLite 查询，写回缓存前重新比对当前 `generation == gen` 才允许入库，彻底消除“并发提交期间，旧查询结果污染新版本缓存”的竞态问题；缓存设置容量上限（如 128 项 LRU/清槽）。
3. **分页总数 `LogCountCache`（借鉴 `cc-switch`）**：
   - 对 `/api/usage/records` 的 `SELECT COUNT(*)` 按 `(generation, normalized_filter)` 缓存；用户在同筛选条件下翻页或页面静默刷新时直接复用 `total`，省去全表计数开销。

---

## 8. 可扩展性与 M3 底座预留

### 8.1 未来为每条请求新增属性的三级演进策略

| 属性类型 | 典型示例 | 做法 | 迁移与重扫代价 |
| :--- | :--- | :--- | :--- |
| **明细/展示/低频属性** | `finish_reason`、`error_code`、`agent_name` | 写入 `usage_records.extra` JSON 列，`RecordMetadata` 用 `#[serde(flatten)]` 承接 | **零 Schema 迁移、不影响日桶**、旧行 `extra IS NULL` 天然兼容 |
| **核心累加数值指标** | `reasoning_tokens`、`tool_call_count` | `ALTER TABLE` 为 `usage_records` 与 `usage_daily_rollups` 加列（`DEFAULT 0`）并更新 `SUM(...)` | 不触碰游标、去重索引与会话索引 |
| **新聚合/筛选分组维度** | `service_tier`、`provider_channel` | `usage_records` 加列并建索引；迁移事务内重建纯派生表 `usage_daily_rollups` 并从明细表一键回填 | **无需重扫原始日志文件**（10 万行约百毫秒） |

- **历史旧日志按需回填**：若希望历史已扫请求也补出新提取字段，仅需提升对应单个工具的 `source_config_state.parser_version`，触发该工具重扫并通过 `ON CONFLICT(tool, record_key) DO UPDATE` **原地补字段**，保留行 `id`（不破坏分页游标）且其余 7 个工具游标完全不受影响。

### 8.2 M3 会话正文按需解码与内存预算

- 会话正文、工具入参和凭据**绝不写入 `usage.sqlite3` 或 `session_index`**；
- M3 接入会话浏览时，独立的正文读取服务复用 `dm-collect` 的路径安全校验与解码器，内存中采用：
  - **字节 + 条数双上限 LRU**（借鉴 `cc-switch::TranscriptCache`，如上限 24 条 / 32 MB，超限单个巨型会话不缓存，支持一键清空释放内存）；
  - **尾部热窗分页**（借鉴 `AI-Session-Viewer::CachedMessages`，`Arc<[DisplayMessage]>` 零拷贝共享，打开长会话先加载末尾若干页，向上翻页再按需扩展）。

### 8.3 开发与测试编译优化

参考 `cc-switch` 实践，后续可在根 [Cargo.toml](../Cargo.toml) 为开发与测试配置 `[profile.dev] debug = "line-tables-only"` 并对 `rusqlite`、`regex`、`zstd` 等重型底层依赖启用 `opt-level = 2`，在保持业务 crate 快速增量编译的同时加速本地测试与基准执行。

---

## 9. 分阶段实施路线与验收门禁

为控制重构风险，按以下 4 个阶段推进。**每个阶段完成后均须通过** `cargo fmt --all --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`、`node scripts/rewrite-parity.cjs` 与 `node scripts/rewrite-benchmark.cjs` 验收：

| 阶段 | 实施范围 | 验收指标 |
| :--- | :--- | :--- |
| **Phase 1 · 查询提速与防撕裂缓存** | 1. 补齐 `Writer` / `Reader` SQLite PRAGMA 与 `Reader` 只读连接复用；<br>2. 新增无金额 `usage_daily_rollups` 及事务内（旧日 ∪ 新日）局部重算，接入 `Reader::usage` 双轨路由；<br>3. `dm-server` 接入 Generation-Guarded `ReadCache` 与分页 `LogCountCache`。 | • 30 天无缓存查询 p95 **< 15 ms**（当前 100.1 ms）；<br>• 重复查询 **< 1 ms**（当前 93.0 ms）；<br>• `rewrite-parity.cjs` 全量零差异（含改价/汇率/别名重查）。 |
| **Phase 2 · 事件驱动监听与并行兜底扫描** | 1. `dm-server` 接入 `notify` FS Watcher、300ms/1s 尾部防抖、`RootWatchState` 目录自愈与脏路径映射；<br>2. 兜底全扫改为低频 + `std::thread::scope` 8 工具并行；<br>3. 缓存 `canonicalize()` 路径与 `kimi::Metadata` 文件戳，取消 15 秒 1/8 分片强制 live `stat`。 | • 平时无变化稳态 CPU 趋近 **0%**，新请求 **< 1 s** 触发 SSE；<br>• 1 万文件兜底无变化扫描 **≤ 400 ms**（当前 702 ms）；<br>• 目录晚创建、目录删除重建、WAL 更新、WSL 兜底用例全通过。 |
| **Phase 3 · 增量存储下沉与跨文件闭环** | 1. 引入 `source_files`、`source_config_state`、`record_conflicts`、`session_observations`、`file_event_counts`、`usage_records.source_file_id/row_seq/extra`；<br>2. 实现 `FileAction` 按文件增量提交、删档 `rescan_paths` 补位、Kimi/Antigravity 会话工作区联动回填及 Cursor 按日局部对账。 | • 追加 16 条扫描提交从 **0.97 s 降至 < 50 ms**；<br>• 主副本删除自动补位、截断重扫、Claude 多块原地更新、零用量会话、单工具失败隔离测试全通过。 |
| **Phase 4 · 清理全量驻留与状态裁剪** | 1. 彻底移除 `Collector` 全量 `ParsedFile` 内存表与旧 `scan_files` JSON BLOB；<br>2. `ParserState` 改为 `postcard` 二进制编码并施加滑动窗口上限裁剪；<br>3. 清理旧迁移过渡状态并补测空闲 RSS 与跨平台性能基线。 | • 已有缓存重启首扫耗时大幅下降（无需反序列化历史明细）；<br>• 空闲后端 RSS 逼近 **≤ 25 MB**；<br>• 1 万文件全项基准全面超越旧版 Node。 |
