# 开发指南

以下命令从仓库根目录执行。第一次运行的目标是：**构建前端，启动一个本地服务，确认采集状态，再查询已有账本**。仅修改领域计算或采集器时，可以直接运行对应 Rust 包的定向测试，不必启动桌面窗口。

先读[架构总览](./architecture.md)了解数据流，提交前对照[工程规范](./engineering-spec.md)。路由字段见 [HTTP API](./api.md)，控件、布局和界面验收见[前端设计系统](./frontend-design-system.md)。

## 1. 建立可重复的开发环境

### 1.1 工具链与平台依赖

- Rust 使用当前稳定工具链，安装 `rustfmt` 和 `clippy`。根 [Cargo.toml](../Cargo.toml) 声明 Edition 2024、`rust-version = "1.85"`；[CI](../.github/workflows/ci.yml) 使用 `stable`，没有单独验证 1.85。不要把清单值当成当前锁定依赖和全部源码已在该版本通过的保证。
- [frontend/package.json](../frontend/package.json) 要求 Node.js `>=22.13.0`，CI 使用 Node.js 22。用 npm 和已提交的 `frontend/package-lock.json` 安装依赖。运行编译好的应用不需要单独启动 Node.js。
- 构建桌面包或检查整个工作空间需要 Tauri 对应的平台工具链和 WebView。Windows 使用 MSVC 构建工具和 WebView2；生成安装程序还需 NSIS 的 `makensis.exe`。macOS 需安装命令行开发工具。只构建 `dm-cli` 不会编译 `dm-desktop`，但仍需前端产物。

Ubuntu 上可按 CI 安装桌面构建依赖：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

### 1.2 先隔离开发数据

首次启动服务可能迁移旧数据目录、升级账本并启动后台任务。调试采集、迁移、同步或更新时，建议在独立终端指定新的空目录。以下两段任选一段；后续终端要使用**同一个目录值**。

```powershell
# PowerShell
$env:TOKENPULSE_DATA_DIR = Join-Path $env:TEMP ("tokenpulse-dev-" + [guid]::NewGuid())
$env:TOKENPULSE_DATA_DIR
```

```bash
# Bash
export TOKENPULSE_DATA_DIR="$(mktemp -d)"
printf '%s\n' "$TOKENPULSE_DATA_DIR"
```

`TOKENPULSE_DATA_DIR` 只改变应用数据目录，不会隔离工具主目录、登录凭据或对外网络。检查当前终端是否继承了 `TOKENPULSE_CONFIG`、`TOKENPULSE_PRICING`、`DORAMONITOR_REWRITE_LEGACY_DB` 或工具目录覆盖变量。不要用真实会话、凭据或生产数据库演练删除、桥接、远程配置和更新。

例如，只想把 Codex 来源指向测试目录，可在开发数据目录的 `config.json` 中写入：

```json
{
  "sources": { "codex": "fixtures/codex" },
  "includeWsl": false
}
```

相对路径以该配置文件所在目录为基准，指向工具主目录而非某个日志文件；本例在 `fixtures/codex/sessions` 或 `fixtures/codex/archived_sessions` 下发现日志。**未列出的工具仍按默认规则发现**，单个工具的专用覆盖环境变量优先于 `sources`。需要完全隔离时，逐项配置来源并使用独立测试账号或环境。显式指定的配置文件必须存在，顶层须为 JSON 对象且不接受未知字段。详见[配置与设置](./configuration.md)。

### 1.3 构建并选择一个入口

```bash
npm --prefix frontend ci
npm --prefix frontend run build
```

`build` 先执行 `tsc --noEmit`，再由 Vite 生成 `frontend/dist`。`npm --prefix frontend run check` 只检查类型，不生成资源。[dm-server 的依赖配置](../crates/dm-server/Cargo.toml) 启用了 `rust-embed` 的 `debug-embed`；[routes.rs](../crates/dm-server/src/routes.rs) 从 `../../frontend/dist/` 嵌入页面和资源。直接运行 Cargo 时不要依赖 `tauri.conf.json` 中的前置命令替你构建前端。

**优先调试 Web 服务**，便于在浏览器里检查请求：

```bash
cargo run --locked -p dm-cli -- web --no-open
```

前台进程打印实际 URL，默认是 `http://127.0.0.1:3847`。`--no-open` 不会关闭页面服务。端口被其他应用占用时可追加 `--port 0` 让系统分配端口。使用 Ctrl+C 停止前台服务。

**需要验证托盘、窗口、外链或桌面生命周期时**，退出上述服务，再运行：

```bash
cargo run --locked -p dm-desktop --bin TokenPulse
```

桌面端启动时会尝试停止同一数据目录中的已有服务，再申请动态端口。不要用两个进程同时写同一账本。修改前端后重新执行 `npm --prefix frontend run build`，再重新编译并启动所选入口。当前 `package.json` 没有 `dev` 脚本，[vite.config.ts](../frontend/vite.config.ts) 没有为本地服务配置 API 代理；单独运行 Vite 不能验证真实的同源 API、SSE 和桌面导航。

### 1.4 验证一次完整的数据流

在另一个终端复用相同的数据目录和配置变量。运行中的服务不要退出：

```bash
cargo run --locked -p dm-cli -- status
cargo run --locked -p dm-cli -- tools
```

1. `status` 默认返回 JSON。核对 `dataDir`、`running`、`pid`、`url` 和 `ledgerPresent`。`running` 要求健康响应中的 PID 与 `server.json` 匹配；`ledgerPresent` 仅表示文件存在。`tools` 的 `usageTools[].installed` 表示至少一个来源根存在，不等于已采集到记录；它也不复现服务运行时的 WSL 选择。
2. 浏览器使用 `status.url` 或服务打印的地址。下例假定默认端口；若实际不同，替换整个地址前缀。PowerShell 可使用 `curl.exe` 避免命令别名差异。

```bash
curl -i "http://127.0.0.1:3847/api/health"
curl -sS "http://127.0.0.1:3847/api/usage/meta"
curl -sS "http://127.0.0.1:3847/api/usage/query?range=7d&view=daily"
curl -sS "http://127.0.0.1:3847/api/usage/records?range=7d&limit=5"
```

3. `/api/health` 只检查服务；接着看 `meta.readOnly`、`scannedAt`、`revision` 和 `tools[].status`。`pending` 表示尚未完成相应扫描，`unavailable` 表示未发现可用来源，`error` 要结合服务端扫描错误定位。空目录或近七天没有数据时，不应要求返回非零统计。
4. 验证变更通知时，先在一个终端保持事件流打开，再从另一个终端发起刷新。事件流可用 Ctrl+C 结束。

```bash
curl -N "http://127.0.0.1:3847/api/events"
```

```bash
curl -sS -X POST -H "Origin: http://127.0.0.1:3847" "http://127.0.0.1:3847/api/usage/refresh"
```

连接后应先收到 `hello`。刷新响应的 `queued` 仅表示采集命令是否入队；用 `scannedAt` 检查是否有扫描完成，不能用刷新响应判断本轮已写入。无数据变化时可以没有新的 `usage-updated`；同步也可能推进 `revision`。验证增量解析时，应向隔离来源追加一条符合该工具格式的完整记录，并核对明细、汇总和重启后结果。

5. 正常模式创建账本后，可在服务停止时继续运行以下查询。它们读取已有数据，不触发采集，也不走 `DORAMONITOR_REWRITE_LEGACY_DB` 指定的服务旧库路径。

```bash
cargo run --locked -p dm-cli -- usage summary --range 7d
cargo run --locked -p dm-cli -- usage records --range 7d --limit 5
```

后台启动、停止和其他子命令见 [CLI 指南](./cli.md)。

## 2. 选择验证范围

### 2.1 日常定向检查

根据改动选择最短的验证路径。以下测试过滤词取自现有用例，运行时确认实际选中了目标测试，不能把零匹配当成通过。

```bash
# 来源发现：目录监听范围、SQLite 附属文件和缺失根目录
cargo test --locked -p dm-collect optional_database_discovery_tracks_wal_changes_and_missing_roots

# 账本：冲突记录删除后能否重新确定来源
cargo test --locked -p dm-store delta_conflict_deletion_returns_runner_up_for_rescan

# 汇总：按日投影与完整投影一致，但不共享缓存项
cargo test --locked -p dm-server daily_view_matches_full_daily_and_never_shares_its_cache

# 页面地址解析与序列化
node --experimental-strip-types --test frontend/src/lib/routing.test.ts
```

改动跨越多个层次时，除单层测试外还应验证调用方。例如计价变更同时核对逐笔、按日和完整汇总；采集变更验证增量、重启恢复、删除及去重；权限变更验证拒绝请求后没有落盘或启动后台任务。

### 2.2 提交前检查与 CI 的区别

[仓库协作规则](../AGENTS.md) 要求前端构建、三组前端逻辑测试及 Rust 工作空间检查。以下同时包含 CI 的独立 CLI 构建步骤；首次安装或锁文件变化后先运行 `npm --prefix frontend ci`。

```bash
npm --prefix frontend run build
node --experimental-strip-types --test frontend/src/lib/routing.test.ts frontend/src/lib/quotaPresentation.test.ts frontend/src/lib/heatmapStats.test.ts
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked -p dm-cli
```

[ci.yml](../.github/workflows/ci.yml) 在 Ubuntu、Windows 和 macOS 上运行；其 Node 测试步骤当前只指定 `routing.test.ts`，不会自动覆盖全部前端测试。修改其他纯逻辑时运行对应文件；需要覆盖 `lib` 和 `components` 等目录的全部 TypeScript 测试时，可使用：

```bash
node --experimental-strip-types --test "frontend/src/**/*.test.ts"
```

类型检查和纯逻辑测试不验证 WebView 的导航、键盘交互、隐藏恢复或多视口布局。界面变更另按[前端设计系统](./frontend-design-system.md)走查。打包与发布使用[发布指南](./release.md)，不属于每次页面修改的开发循环。

## 3. 按变更类型定位代码

### 3.1 增加采集器或修改解析规则

1. **确定稳定标识。** 在 [dm-core/src/lib.rs](../crates/dm-core/src/lib.rs) 核对 `Tool`、`ALL`、`id()`、`label()` 和序列化名称。`from_id()` 通过 `ALL` 查找。不要根据显示名称改已有 ID，例如 Grok Build 的 ID 是 `cursor`。`tool` 是工具分类，`modelProvider` 是可选的上游厂商。
2. **选择采集方式。** 在 [dm-collect/src/source.rs](../crates/dm-collect/src/source.rs) 的 `SOURCES` 中定义覆盖变量、默认目录、`Layout` 和 `Parser`。可续读的日志参考 `Parser::Transcript`，整体重读的快照参考 `Parser::Snapshot`。新布局要同时覆盖 `discover`、`watch_roots`、`classify_dirty_path` 和目录判断；只补首次发现会漏掉运行中新建的会话。
3. **生成领域数据。** 在 [dm-collect/src/lib.rs](../crates/dm-collect/src/lib.rs) 注册解析模块，按来源填充 `ParsedFile` 的记录、事件和会话观测。明确原生 ID、时间、工作区和去重依据。四个 Token 分项互斥，缓存读取与创建不能再次算入普通输入；缺失或近似时延不能伪装成零。外部 SQLite 复用 [sqlite.rs](../crates/dm-collect/src/sqlite.rs)。
4. **检查增量兼容性。** 评估旧游标、文件依赖、压缩格式及 `PARSER_VERSION` 是否仍可复用。若旧检查点不能表示新规则，明确失效范围并验证重建。通过 [usage.rs](../crates/dm-server/src/usage.rs) 的 `build_collectors` 和 `Worker::execute_plan` 查看提交顺序；新增普通来源一般随 `SOURCES` 遍历，不要再写一套定时任务。只有改变存储结构时才另做 [dm-store](../crates/dm-store/src/lib.rs) 迁移。
5. **核对来源与消费方。** [usage_paths.rs](../crates/dm-server/src/usage_paths.rs) 负责工具主目录、WSL 设备范围和覆盖去重。通过 `tools`、`GET /api/settings` 的 `sources`、`GET /api/usage/meta` 逐步核对根目录、可用性和实际结果。检查会话预览、工具筛选、模型展示与对应文档，不要默认新增用量来源就支持额度或会话写操作。
6. **构造回归场景。** 至少覆盖空目录、正常记录、重复扫描不重复计数、追加后重启、截断替换、删除和格式损坏；涉及数据库时补充未合并 WAL，涉及多设备时验证同一工具不会被重复计入。更新[工具说明](./tools.md)、[功能说明](./features.md)和中英文 README。

### 3.2 修改查询、写接口或设置

1. 先确定调用者。浏览器、桌面和本机管理 API 在 [routes.rs](../crates/dm-server/src/routes.rs) 注册；独立的 `/api/remote/*` 由 [remote_node.rs](../crates/dm-server/src/remote_node.rs) 单独注册并鉴权。不要把本地写接口直接复制到远程监听器。
2. 查询参数在提取后做语义校验。以 [usage_query.rs](../crates/dm-server/src/usage_query.rs) 为例，增加筛选项时同时检查 `filter_at`、设备选择、本地 SQL、对端摘要、缓存键和分页。比较默认完整视图与 `view=daily` 的公共字段，不要求轻量投影提供完整排行。离线 CLI 共用 `LocalUsage`，还要核对 [Filters 转换](../crates/dm-cli/src/main.rs)。
3. 写入前校验只读模式、输入范围和目标权限。同步磁盘或 SQLite 操作移到阻塞线程，提交成功后再更新内存、失效缓存并通知订阅者。新增异步任务应能查询状态、取消和退出。业务错误使用稳定错误码；验证非法请求既返回预期状态，也没有副作用。
4. 启动路径配置在 `usage_paths.rs`，可变应用设置在 [app_settings.rs](../crates/dm-server/src/app_settings.rs)。新增字段要核对默认值、反序列化、局部更新、清除语义、持久化和 `redacted_json`；判断是否需要重载来源、重新采样或重建查询缓存。不要把运行时设置直接加进拒绝未知字段的 `config.json`。
5. 更新 [types.ts](../frontend/src/types.ts) 和 [api.ts](../frontend/src/lib/api.ts) 的请求与响应类型、参数编码、取消信号和错误处理。`fetchJson` 优先读取业务错误码，非 JSON 错误回退为 HTTP 状态。同步修订 [API](./api.md)、[配置](./configuration.md)、[隐私](./privacy.md)及受影响的命令说明。

### 3.3 新增页面、分区或深链接

- 先判断是否只需要现有页面的 `section`。主路径为 `/usage`、`/quota`、`/sessions`、`/extensions` 和 `/settings`，会话详情为 `/sessions/{tool}/{id}`。例如同步设置的规范地址是 `/settings?section=sync`，`/sync` 是兼容入口；`/tools` 指向扩展的 MCP 分区，不是设置的工具分区。
- 新主页面同时修改 `types.ts` 的 `AppTab`、[routing.ts](../frontend/src/lib/routing.ts) 的解析与序列化、[App.tsx](../frontend/src/App.tsx) 的按需加载和导航，以及服务端 `routes.rs` 的页面入口。新设置分区还需同步 `SettingsSection` 和允许值集合。避免只验证应用内跳转而遗漏刷新、直接访问和历史导航。
- 在 [routing.test.ts](../frontend/src/lib/routing.test.ts) 覆盖 URL 往返、旧入口、非法编码和共享筛选。会话地址中的 `scope` 对应预览请求的 `sessionScope`；`peerDevice` 不等于用量筛选 `device`。外链、控件复用、可访问性和页面隐藏后的资源处理遵循[前端设计系统](./frontend-design-system.md)。

### 3.4 变更触及安装包时

- Windows 使用 [build-setup-windows.ps1](../scripts/build-setup-windows.ps1)，正常路径先构建前端，再编译桌面和 CLI 发布二进制，最后调用 NSIS。安装脚本和应用更新器共享重启约定，不能只验证生成了安装文件。
- Linux 可按目标选择 [Debian](../scripts/build-deb-linux.sh)、[RPM](../scripts/build-rpm-linux.sh)、[AppImage](../scripts/build-appimage-linux.sh) 或 [tar 包](../scripts/build-tarball-linux.sh)脚本。`--headless` 不代表省略前端；tar 包脚本默认构建 CLI，发现已有可执行的桌面二进制时还会打桌面包。使用 `--skip-build` 或 Windows 的 `-SkipBuild` 前必须核对现有产物与目标版本及前端构建一致。

## 4. 按症状排障

| 现象 | 先检查 | 处置 |
| --- | --- | --- |
| Rust 编译找不到资源，或桌面仍显示旧页面 | `frontend/dist` 是否由当前源码生成；实际访问的 PID、端口是否还是旧进程 | 先运行前端 `build`，再重新编译、启动正确入口；仅运行 `check` 或刷新浏览器不能更新嵌入资源 |
| `421` 或写请求返回 `403 forbidden_origin` | 请求的 `Host`、实际端口和存在的 `Origin`；是否从独立 Vite 地址访问 | 用服务打印的 `127.0.0.1` 地址；动态端口改变时同步替换请求 URL 与 `Origin`，不要关闭中间件 |
| 启动时报 `usage directory is already in use` | 相同环境变量下的 `status`、`server.json` 与 `/api/health` 的 PID | 确认目标进程后正常退出或执行 `cargo run --locked -p dm-cli -- stop`；并行调试另设数据目录，不要删除锁文件或数据库 |
| 第二个桌面实例退出，或原 Web 服务停止 | [单实例检查](../src-tauri/src/single_instance.rs)及桌面启动前对同目录服务的接管 | 使用已有窗口；需要切换入口时先退出原进程，再用 `status` 重新取得 URL |
| 配置无法加载或工具目录与预期不同 | 显式配置文件是否存在、字段拼写、相对路径基准、工具覆盖变量和 `GET /api/settings` 的 `sources` | 修正配置并重启；WSL 再核对 `includeWsl`、`wslDistros`、`skipSyncedDistros` 及工具覆盖，不把 `tools` 当作运行时快照 |
| 刷新返回 `queued: false` 或设置写入返回 `403 read_only` | `meta.readOnly`、旧库环境变量；可写模式下检查采集工作线程是否仍在运行 | 需要写入时退出服务，取消旧库变量并在独立目录启动正常模式。不要将旧库直接改名覆盖新账本 |
| 查询返回 `400 invalid_view`、`invalid_bounds` 或 `conflicting_pagination` | `view` 是否为 `full` 或 `daily`，起止顺序是否正确，`after` 与 `offset` 是否同时存在 | 去掉冲突参数；使用响应的 `nextCursor`，变更筛选或出现 `invalid_cursor` 时从第一页重新查 |
| 总量与小时趋势、明细不一致 | 完整查询的 `coverage`、`peerHourlyLimited`、时间范围和设备选择 | 先限定本机并统一范围，再逐台加入对端；仅有日汇总的对端不能补出逐笔记录。参见[同步说明](./sync.md) |
| 页面内跳转正常，刷新深链接却返回 404 | 服务端页面路由和前端解析器是否都注册了路径 | 补齐 `routes.rs` 的入口及 URL 往返测试，重新构建并直接访问该地址 |
| Windows 更新后没有重新显示窗口 | `GET /api/update/status`，以及数据目录下的 `updates/last-update.log`、`apply-update-<PID>.ps1` | 区分下载校验、安装、重启和窗口激活阶段；核对更新脚本与 NSIS 的重启责任，不要绕过校验重装 |

提交排障信息时只提供必要的状态码、脱敏字段、平台和复现步骤。不要粘贴完整设置、凭据、用户主目录或会话正文。
