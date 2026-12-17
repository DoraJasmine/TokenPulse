# 开发指南

本文面向 TokenPulse 的贡献者与维护者，介绍 Rust + React + Tauri v2 的本地开发、质量门禁与扩展规范。前端界面开发请同时阅读 [前端设计系统与 UI 工程规范](./frontend-design-system.md)。

## 1. 本地开发

### 1.1 前置环境

- Rust `1.85+`（Edition 2024）
- Node.js `>= 22.13.0`（`frontend/package.json` `engines`；仅用于构建与测试前端，运行时无需 Node）

### 1.2 日常开发循环

1. 安装前端依赖：

```bash
npm --prefix frontend ci
```

2. 启动前端热重载开发服务器（`frontend/package.json` 没有 `dev` 脚本，直接调用 Vite）：

```bash
npx --prefix frontend vite
```

3. 启动 Rust 后端。`dm-server` 通过 `rust-embed` 在**编译期**打包 `frontend/dist`，因此要验证内嵌静态资源或运行完整 Rust 测试，必须先构建前端：

```bash
# 方式 A：仅运行原生 Web 后端（默认 127.0.0.1:3847）
npm --prefix frontend run build
cargo run -p dm-cli -- web --no-open

# 方式 B：运行桌面客户端（需先构建 frontend/dist）
npm --prefix frontend run build
cargo run -p dm-desktop --bin TokenPulse
```

桌面端由系统分配回环端口，实际地址写入 `<数据目录>/server.json`；若此时已有无头 `tokenpulse web` 在运行，桌面端会先调用 `/api/admin/shutdown` 再接管账本锁。

## 2. 质量门禁（提交前必跑）

以下命令与 CI（`.github/workflows/ci.yml`，`ubuntu-latest` / `windows-latest` / `macos-latest` 三平台）保持一致；第 2 步为全量前端单测（12 个测试文件、74 个用例），CI 当前只运行其中的 `routing.test.ts`：

```bash
# 1. 前端类型检查与生产构建（tsc --noEmit && vite build）
npm --prefix frontend run build

# 2. 前端纯逻辑单元测试（全量；引号让 Node 自行展开 ** 通配，跨 shell 一致）
node --experimental-strip-types --test "frontend/src/**/*.test.ts"

# 3. Rust 代码格式检查
cargo fmt --all --check

# 4. Rust 全 Workspace 零警告 Clippy（含 pedantic）
cargo clippy --workspace --all-targets --locked -- -D warnings

# 5. Rust 全 Workspace 单元测试与集成测试
cargo test --workspace --locked

# 6. 独立 CLI 编译校验
cargo build --locked -p dm-cli
```

前端测试文件分布：`frontend/src/lib/` 下 `routing`、`quotaPresentation`、`heatmapStats`、`quotaTrend`、`tokenComposition`、`modelIdentity`、`tableSort`、`visualStats`、`quotaIdentity`、`requestActivity` 的 `*.test.ts`，以及 `frontend/src/components/` 下 `SafeMarkdown.test.ts`、`dropdown.test.ts`。仅做类型检查可运行 `npm --prefix frontend run check`。

> Windows PowerShell 环境下请使用 `npm.cmd --prefix frontend run build` 并检查 `$LASTEXITCODE`。

## 3. 代码结构与核心约束

### 3.1 Workspace 分层

```text
crates/dm-core/      领域类型、价目表（data/prices.json）、CNY 账本、模型身份与安全脱敏（零 IO / 零网络）
crates/dm-collect/   8 款 AI 工具只读采集器、数据源注册表 source.rs、游标 transcript.rs、zstd/SQLite 解析
crates/dm-store/     usage.sqlite3（WAL、13 版迁移、日汇总、会话索引）与 quota.sqlite3（quota_db/）、流式用量归因
crates/dm-server/    Axum HTTP/SSE、Watcher、usage_query/usage_cache、quota/*、sync/*、extensions/*、RemoteNode、RemoteProvision、Updater、Kimi/CCSwitch
crates/dm-cli/       tokenpulse-cli（web / status / stop / tools / sync / ccswitch / usage）
src-tauri/           Tauri v2 桌面壳（package dm-desktop：托盘、窗口记忆、开机自启、单实例、WebView2 内存管理）
frontend/src/        React 19 + TypeScript + Tailwind CSS 3 SPA（pages / components / lib）
```

详见 [架构总览](./architecture.md)。

### 3.2 术语与设计纪律

- **`tool` / `modelProvider` 不混用**：用户侧主分类统一为 `tool`；模型上游厂商为 `modelProvider`。
- **内部 CNY 单一账本**：所有费用在计价时按 CNY 计算，仅在输出或展示层转换显示货币。
- **前端 UI 与设计约定**：所有视觉、表面层次、控件原语、容器断点、热力图与额度卡片规范以 [前端设计系统与 UI 工程规范](./frontend-design-system.md) 及 [配色方案](./design-colors.md) 为准。
- **隐私与安全硬红线**：
  - 采集器只读用量元数据，绝不读取提示词、回复、代码正文或任意明文密钥；会话正文仅在用户打开预览时由 `dm-server/src/session_preview.rs` 按需读取并脱敏。
  - 所有 HTTP GET 接口永不返回明文密码、API Key 或 RemoteNode Token（一律脱敏为布尔位或掩码）。
  - 所有携带密钥 / Token 的出站 HTTP 客户端（`reqwest`）必须设置 `.redirect(reqwest::redirect::Policy::none())` 并施加合理的超时与响应体积上限。
  - 所有变更配置文件或用户数据的写入操作必须先原子写（临时文件 + rename）并视情况保留备份。

## 4. 新增一个 AI 工具采集器

1. **注册工具**：在 `crates/dm-core/src/lib.rs` 的 `pub enum Tool` 增加变体，并同步 `Tool::ALL`、`Tool::id()`、`Tool::label()`（`crates/dm-server/src/sync/summary.rs` 以 `Tool::ALL.len()` 作为数组长度）。
2. **实现解析器**：在 `crates/dm-collect/src/` 新建 `<tool>.rs` 并在 `lib.rs` 声明 `mod`。按数据形态实现流式转录解析 `resume(reader, path, parsed, state)`（参照 `codex.rs`）或快照解析 `parse(path) -> ParsedFile`（参照 `source.rs`）。需要断点状态时定义可序列化 `State` 并加入 `enum ParserState`（经 `codec.rs` 编解码）；改变检查点或输出格式时递增 `PARSER_VERSION`。
3. **填充记录**：向 `ParsedFile.records` 写入记录——丢弃全零 Token 占位、附加 `Signature` 或 `nativeId` 供 `usage_key()` 去重、用 `identity::apply` 归一模型 / 厂商。
4. **注册数据源**：在 `crates/dm-collect/src/source.rs` 的 `SOURCES` 追加 `Source::new(Tool::…, override_env, legacy_env, default_directory, layout, parse)`，选择 `Layout`（`Transcripts` / `UsageDb` / `Conversations` / `Grok`）与 `Parser`。`watch_roots`、`discover`、`classify_dirty_path` 等由 `Source` 自动驱动；`crates/dm-server/src/usage_paths.rs` 的 `native_locations` 会读取默认目录与环境变量覆盖，仅在需要多环境 / XDG 发现时补充 `match` 分支。
5. **服务端接线**：`crates/dm-server/src/usage.rs` 的 `build_collectors` / `execute_plan` / `meta` 按 `SOURCES` 动态迭代，通常无需修改；如需会话预览续聊命令与桌面宿主映射，在 `session_preview.rs`（`build_resume_command`、`extract_message`）与 `crates/dm-store/src/desktop_host.rs`（`map_agent_id_to_tool`）补充分支。
6. **前端与文档**：`frontend/src/styles.css` 两个主题块各加 `--tool-<id>`；`frontend/src/lib/format.ts` 的 `TOOL_COLORS` 登记该变量；`frontend/src/components/ProviderMark.tsx` 在 `TOOL_ASSETS`（`frontend/public/tools/<id>.svg`）或 `TOOL_PATHS` 登记图标；同步 `docs/design-colors.md`、`docs/tools.md`、`README.md` 与 `README.en.md` 的支持工具表。
7. **补充单元测试**：缺目录、正常解析、全零跳过、去重、坏行容错与增量重扫一致性。

## 5. 新增或修改 HTTP API

1. 在 `crates/dm-server/src/routes.rs` 的 `router(...)` 中注册 `.route("/api/...", get(handler))`（或 `post` / `put` / `patch` / `delete`）。全部路由自动经过 `loopback_only` 中间件（回环 `Host` 校验、写请求 `Origin` 校验、`Cache-Control: no-store`、CSP）。
2. 写操作必须检查 `state.usage.is_legacy()` 并返回 `403 {"error":"read_only"}`；错误响应统一为 `{ "error": "<静态错误码>" }`，不向前端透传内部路径或底层异常明细。各模块的错误辅助：`usage.rs` 的 `blocking` / `failure`、`extensions/mod.rs` 的 `ExtError`、`sync/mod.rs` 的 `response`。
3. 在 `frontend/src/types.ts` 增加请求 / 响应类型，并在 `frontend/src/lib/api.ts` 通过 `fetchJson<T>("/api/...", …)` 调用（非 2xx 时抛出 `Error(body.error)`）。
4. 同步更新 `docs/api.md`；涉及 RemoteNode、设置或隐私边界时同时更新 `docs/sync.md`、`docs/configuration.md`、`docs/privacy.md`。

## 6. 新增前端组件或页面

1. 页面：在 `frontend/src/lib/routing.ts` 登记 `AppRoute.tab`、路径解析与规范 URL；在 `App.tsx` 以 `React.lazy` 引入并加入分发；根容器 `space-y-4`，每个模块一个 `.tp-well`。
2. 组件：优先复用 `Button` / `Input` / `Switch` / `SegmentedTabs` / `FilterDropdown` / `SingleSelect` / `HoverCard` / `Modal` / `SettingRow`；禁止原生 `<select>`、复选框、单选框与 `window.confirm`。
3. 样式：语义变量 + `styles.css` 字阶类；响应式使用命名容器与互斥区间；吸顶元素写 `sticky top-14 [.shell-sidebar_&]:top-0`。完整步骤与自查表见 [前端设计系统 §8](./frontend-design-system.md#8-开发者落地指南与界面问题排查清单)。
4. 纯逻辑抽到 `frontend/src/lib/*.ts` 并附带 `*.test.ts`，纳入第 2 步的全量测试命令。

## 7. 排障指引

| 现象 | 处理 |
| --- | --- |
| 修改前端后桌面端 / 内嵌页面无变化 | `frontend/dist` 是编译期嵌入的，需重新执行 `npm --prefix frontend run build` 并重新编译 Rust |
| `cargo test` 因静态资源缺失失败 | 同上，先构建前端 |
| 浏览器打开 `localhost:3847` 返回 `421` | 服务只接受 `Host: 127.0.0.1:<port>` |
| 第二个桌面实例立即退出 | 单实例保护（Windows 命名互斥锁 / 其他平台 `tokenpulse-desktop.lock`），会唤起已运行窗口 |
| 桌面端启动时后台 `tokenpulse web` 被停止 | 预期行为：桌面端通过 `/api/admin/shutdown` 接管账本锁 |
| 数据目录位置 | 默认 `~/.tokenpulse`，可用 `TOKENPULSE_DATA_DIR` / `TOKENPULSE_CONFIG` 覆盖（兼容旧 `DORAMONITOR_REWRITE_*` 变量） |
| 更新日志 | Windows 更新脚本与日志位于 `<数据目录>/updates/apply-update-<pid>.ps1` 与 `last-update.log`；服务本身不写持久日志文件，错误输出到 `stderr`（`tokenpulse web --background` 会丢弃） |
| UI 走查 | 按 [前端设计系统 §8.5](./frontend-design-system.md#85-常见-ui-与性能退化自查表) 逐项核对 |
