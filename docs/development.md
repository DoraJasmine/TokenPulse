# 开发指南

本文面向 TokenPulse 的贡献者与维护者，介绍 Rust + React + Tauri v2 的本地开发、质量门禁与扩展规范。

## 1. 本地开发

### 1.1 前置环境

- Rust `1.85+`（Edition 2024）
- Node.js `22.13+`

### 1.2 日常开发循环

1. 安装前端依赖并构建前端产物：

```bash
npm --prefix frontend ci
npm --prefix frontend run build
# 如需前端热重载调试，可直接运行 npx --prefix frontend vite
```

2. 启动 Rust 后端（或完整 Tauri 桌面壳）：

```bash
# 方式 A：仅运行原生 Web 后端（默认 127.0.0.1:3847）
cargo run -p dm-cli -- web --no-open

# 方式 B：运行桌面客户端（Windows / Linux 均适用，需先构建 frontend/dist）
npm --prefix frontend run build
cargo run -p dm-desktop --bin TokenPulse
```

> **重要**：`dm-server` 使用 `rust-embed` 在编译期打包 `frontend/dist`。修改前端后若要验证内嵌静态资源或运行完整 Rust 测试，必须先运行 `npm --prefix frontend run build`。

## 2. 质量门禁（提交前必跑）

所有提交需通过与 CI（`.github/workflows/ci.yml`）一致的完整门禁：

```bash
# 1. 前端类型检查与生产构建
npm --prefix frontend run build

# 2. 前端路由与纯逻辑单元测试
node --experimental-strip-types --test frontend/src/lib/routing.test.ts frontend/src/lib/quotaPresentation.test.ts frontend/src/lib/heatmapStats.test.ts

# 3. Rust 代码格式检查
cargo fmt --all --check

# 4. 独立 CLI 编译校验
cargo check --locked -p dm-cli

# 5. Rust 全 Workspace 零警告 Clippy（含 pedantic）
cargo clippy --workspace --all-targets --locked -- -D warnings

# 6. Rust 全 Workspace 单元测试与集成测试
cargo test --workspace --locked
```

> Windows PowerShell 环境下请使用 `npm.cmd --prefix frontend run build` 并检查 `$LASTEXITCODE`。

## 3. 代码结构与核心约束

### 3.1 Workspace 分层

```text
crates/dm-core/      领域类型、价目表、CNY 账本、模型身份与安全脱敏（零 IO / 零网络）
crates/dm-collect/   8 款 AI 工具只读采集器、zstd/SQLite/Protobuf 解析、会话列表与预览
crates/dm-store/     SQLite WAL 行存账本（usage.sqlite3）、Schema 迁移、多维聚合与游标分页
crates/dm-server/    Axum HTTP/SSE、Watcher、Quota、Sync、RemoteNode、RemoteProvision、Updater、HttpDownload、Extensions、Kimi/CCSwitch
crates/dm-cli/       tokenpulse CLI 命令行解析与子命令实现
src-tauri/           Tauri v2 桌面壳（Windows / Linux、系统托盘、窗口记忆、开机自启、单实例互斥）
frontend/src/        React 19 + TypeScript + Tailwind CSS 3 SPA
```

### 3.2 术语与设计纪律

- **`tool` / `quotaProvider` / `modelProvider` 三者不混用**：用户侧主分类统一为 `tool`；额度账户族为 `quotaProvider`；模型上游厂商为 `modelProvider`。
- **内部 CNY 单一账本**：所有费用在计价时按 CNY 计算，仅在输出或展示层转换显示货币。
- **前端 UI 与设计约定**：所有视觉、表面层次、控件原语、容器断点、热力图与额度卡片规范以 [项目工程与设计规范 §4](./engineering-spec.md#4-前端-ui设计系统与交互规范) 及 [配色方案](./design-colors.md) 为准。
- **隐私与安全硬红线**：
  - 采集器只读用量元数据，绝不读取提示词、回复、代码正文或任意明文密钥。
  - 所有 HTTP GET 接口永不返回明文密码、API Key 或 RemoteNode Token（一律脱敏为布尔位或掩码）。
  - 所有携带密钥/Token 的出站 HTTP 客户端（`reqwest`）必须设置 `.redirect(reqwest::redirect::Policy::none())` 并施加合理的超时与响应体积上限。
  - 所有变更配置文件或用户数据的写入操作必须先原子写（临时文件 + rename）并视情况保留备份。

## 4. 新增一个 AI 工具采集器

1. 在 `crates/dm-core` 中注册新的 `Tool` 枚举变体、ID 与显示名称，并在 `frontend/src/styles.css`、`frontend/src/lib/format.ts` 与 `docs/design-colors.md` 中同步工具色。
2. 在 `crates/dm-collect` 中实现对应只读扫描器：
   - 丢弃全零 Token 占位记录；
   - 明确跨文件/fork/归档的去重规则；
   - 单行或单文件损坏仅记入诊断信息，绝不中断其他工具。
3. 在 `crates/dm-server/src/usage_paths.rs` 中接入默认数据目录与环境变量覆盖。
4. 补充单元测试覆盖：缺目录、正常解析、全零跳过、去重、坏行容错与增量重扫一致性。

## 5. 新增或修改 HTTP API

1. 在 `crates/dm-server/src/routes.rs` 注册路由；所有写操作（`POST`/`PUT`/`DELETE`）必须受回环 + `Origin` 中间件保护，并在旧库只读模式（`state.usage.is_legacy()`）下返回 `403 read_only`。
2. 响应错误码保持稳定、简洁的静态错误标识符（不直接向前端透传内部文件系统路径或底层 Rust 异常明细）。
3. 同步更新前端 `frontend/src/lib/api.ts`、`frontend/src/types.ts` 与 `docs/api.md`。
