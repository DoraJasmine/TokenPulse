# DoraMonitor 桌面 + Web 重构开发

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

两个入口读取相同的环境变量。默认每 15 秒检查本地日志，SQLite 提交后通过 SSE 的 `usage-updated` 通知两端刷新。总览和请求明细共用本地查询，费用在查询时计算。

| 环境变量 | 用途 |
| --- | --- |
| `DORAMONITOR_REWRITE_DATA_DIR` | 新版写入目录，默认 `~/.doramonitor-rewrite`。同一目录只能有一个采集进程。 |
| `DORAMONITOR_REWRITE_CODEX_HOME` | Codex 源目录。省略时使用 `CODEX_HOME`，再回退到 `~/.codex`。 |
| `DORAMONITOR_REWRITE_KIMI_HOME` | Kimi Code 源目录。省略时使用 `KIMI_CODE_HOME`，再回退到 `~/.kimi-code`。 |
| `DORAMONITOR_REWRITE_CLAUDE_HOME` | Claude Code，省略时使用 `CLAUDE_CONFIG_DIR` 或 `~/.claude`。 |
| `DORAMONITOR_REWRITE_DSH_HOME` | DeepSeek Harness，省略时使用 `DSH_HOME` 或 `~/.dsh`。 |
| `DORAMONITOR_REWRITE_OMP_HOME` | Oh My Pi，省略时使用 `PI_CODING_AGENT_DIR` 或 `~/.omp/agent`，兼容旧目录。 |
| `DORAMONITOR_REWRITE_ZCODE_HOME` | ZCode，省略时使用 `ZCODE_HOME` 或 `~/.zcode`。 |
| `DORAMONITOR_REWRITE_GROK_HOME` | Grok Build CLI，省略时使用 `GROK_HOME` 或 `~/.grok`。 |
| `DORAMONITOR_REWRITE_CURSOR_CACHE` | Cursor 账号日汇总缓存，默认读取旧版 `~/.doramonitor/cursor-usage.json`。先按日期和模型扣除本地 CLI 明细，剩余用量标为估算，不虚构请求数。Rust 不读取账号凭据，也不主动刷新该缓存。 |
| `DORAMONITOR_REWRITE_ANTIGRAVITY_HOME` | 直接指定一个含 `conversations/` 的数据目录；也支持旧 `ANTIGRAVITY_HOME`、`ANTIGRAVITY_CLI_HOME` 和 `GEMINI_CLI_HOME`。未指定时发现默认 App/CLI 和 Orca 会话目录。 |
| `DORAMONITOR_REWRITE_PRICING` | 价目覆盖 JSON。默认为新版数据目录中的 `pricing.json`，支持旧版 `fxRate` 与 `customPrices`。 |
| `DORAMONITOR_REWRITE_LEGACY_DB` | 旧库副本的路径。设置后使用只读查询模式。八种工具的 `usage_daily_legacy` 进入按日聚合，逐请求明细仍从 `usage_records` 读取。 |

旧版价目和模型显示别名变化后，运行 `node scripts/rewrite-price-catalog.cjs` 生成 Rust 使用的静态价目。已验证的编解码差异是 Codex 拼接的 Zstandard 归档。Rust 读取每一帧，某些 Node 版本的旧解压路径只返回第一帧。

Codex、Kimi Code、Claude Code、dsh 和 Oh My Pi 读取各自的会话日志；ZCode 和 Antigravity 以只读方式查询源 SQLite，Antigravity 只解码使用量、模型、时间和工作区等元数据；Grok Build CLI 读取 `usage.json` 与 `meta.json`。Windows 自动发现还可读取 WSL 中已可访问的 Grok 和 Antigravity 目录。未找到的数据源标为 `unavailable`，不清除上次已提交的用量。

### 采集缓存与迁移

- `dm-collect` 的来源注册表集中管理工具目录、文件发现和解析。SQLite 的 `scan_state` / `scan_files` 保存已提交的、去重前的文件贡献。重启复用文件戳未变的缓存，主副本删除时可由仍存在的重复记录补位。近期修改的文件会再次检查，避免文件戳精度不足导致漏采。
- 每个工具的用量、工具事件和文件缓存增删在同一事务提交。失败仍可读取上次成功的数据，下一轮保留待提交变更。缓存解析规则、来源目录、时区偏移或影响模型和工作区归属的配置变化时重建。
- 新版 schema 追加迁移到 v3，保留已有用量行，增加来源、请求时延和估算标记。SQLite 源的 WAL、Antigravity 工作区库和 Grok 的 `meta.json` 变化都能使相关缓存失效。新入库记录保存计价档 `rate_key`，汇总先在 SQLite 按维度和计价档分组，再用查询时价目计算。已有未分类记录逐条定档。

本机 Windows 的一次 release 测试使用 10,000 个合成日志文件和 40,000 条记录。空库启动采集约 5.7 秒，复用缓存重启约 1.7 秒，30 天聚合查询在预热后的 20 次请求中 p95 为 81 ms。文件缓存 payload 约 19 MB，来自这个测试数据集。

## 本地检查

```powershell
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
node scripts/rewrite-price-catalog.cjs --check
node scripts/rewrite-parity.cjs
```

对账脚本为八种工具生成隔离样本，对照旧版 Node 和新版 Rust 的明细、汇总及金额。它也覆盖价目重查、WAL 更新、单工具失败隔离、SSE、缓存重启以及旧库只读回放。运行前先用 `cargo build --locked -p dm-cli` 构建新版 CLI。
