# CLI 与后台运行

除跨平台桌面客户端（Windows `TokenPulse.exe` / Linux `TokenPulse`）外，TokenPulse 提供原生 Rust 命令行工具 `tokenpulse`（Windows 安装为 `tokenpulse-cli.exe` 并附 `tokenpulse.cmd` / `doramonitor.cmd` 转发脚本；Linux/WSL 安装为 `~/.local/bin/tokenpulse` 或 `/usr/bin/tokenpulse` 并附兼容软链 `doramonitor`）。AppImage 的 `AppRun` 在首个参数为 `web` / `status` / `stop` / `usage` / `sync` 时转交给内置 `tokenpulse`，其余情况启动桌面端。源码位于 `crates/dm-cli/src/main.rs`；退出码遵循 `anyhow` 约定：成功为 `0`，任一命令返回错误时为非零。

## 1. 子命令总览

```bash
tokenpulse                              # 等同于 tokenpulse web（监听 127.0.0.1:3847）
tokenpulse web [-p 3847] [--no-open] [-d|--background]
tokenpulse status [--style json|plain|tmux]
tokenpulse stop                         # 优雅停止后台运行中的 TokenPulse 服务
tokenpulse tools                        # 离线探测本机 AI 工具与扩展目录
tokenpulse sync [status|run]            # 查看多设备同步状态或触发立即同步
tokenpulse ccswitch <status|sync|reset|watermark-reset>
tokenpulse usage <summary|records>      # 离线直接查询本地 SQLite 账本
tokenpulse --version                    # 输出版本号（取自根 Cargo.toml 的 workspace 版本）
```

| 子命令 | 作用 | 是否需要运行中的服务 |
| --- | --- | --- |
| `web` | 启动回环 Web 服务 | — |
| `status` | 输出健康态与账本状态 | 否（服务停止时输出离线账本摘要） |
| `stop` | 优雅停止后台服务 | 是 |
| `tools` | 离线探测工具根目录与扩展能力 | 否 |
| `sync` | 查询或触发多设备同步 | 是 |
| `ccswitch` | CC Switch 桥接管理与离线桥接 | 否 |
| `usage` | 只读查询本地账本 | 否 |

## 2. `web`：启动本地 Web 服务

- **默认监听**：`127.0.0.1:3847`（仅回环绑定），前台模式下默认打开默认浏览器。桌面客户端不使用该固定端口，而是由系统分配空闲端口。
- **常用参数**：
  - `-p, --port <PORT>`：指定端口（默认 `3847`，传 `0` 自动分配空闲端口）。
  - `--no-open`：仅打印访问 URL，不自动打开浏览器。
  - `-d, --background`：脱离当前终端在后台启动（Windows 使用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`），轮询等待 `/api/health` 就绪并打印运行态 JSON 后返回。
- **后台健康探测**：`web -d` 通过读取数据目录中的 `server.json` 并校验 PID 与 `/api/health`，确认当前服务健康就绪，不会把占用端口的其他程序误报为 TokenPulse；最多轮询 35 次（每次 150 ms），超时则报错退出。
- **数据目录**：默认 `~/.tokenpulse`，可用环境变量 `TOKENPULSE_DATA_DIR`（兼容旧名 `DORAMONITOR_REWRITE_DATA_DIR`）或 `TOKENPULSE_CONFIG` 指定的配置文件中的 `dataDir` 覆盖。其余环境变量见[配置说明](./configuration.md)。

## 3. `status` 与 `stop`

### `tokenpulse status`

- `--style json`（默认）：输出 `running`、`pid`、`url`、`dataDir`、`health`、`ledgerPresent` 字段的 JSON；仅当 `/api/health` 返回的 PID 与 `server.json` 记录一致时判定为运行中。
- `--style plain`：输出单行紧凑摘要（如 `¥12.40 · 1.8M tok (37 req)`），币种跟随 `app-settings.json` 中的 `currency`（`USD` 时按汇率换算），同时写入数据目录的 `status.cache`。
- `--style tmux`：输出带 tmux 颜色前缀的单行状态文本（`#[fg=cyan]TokenPulse#[default] ¥12.40 · 1.8M`）。
- 任何非 `plain` / `tmux` 的取值均按 `json` 处理。

### `tokenpulse stop`

读取 `server.json` 并向运行中的回环服务发送 `POST /api/admin/shutdown`，随后轮询确认端口释放并删除 `server.json`。无状态文件时返回 `not_running`；服务不可达或 PID 不一致时清理过期状态文件并分别返回 `stale_state_cleaned` / `pid_mismatch`。

## 4. `tools`：离线工具与目录探测

```bash
tokenpulse tools
```

以只读离线方式输出 JSON：`dataDir`、`usageTools`（8 款用量工具的 `id` / `label` / `installed` / `roots`）与 `extensionTools`（9 款扩展工具的 MCP/Skills 能力清单），无需启动 Web 服务。

## 5. `sync`：多设备同步

```bash
tokenpulse sync          # 默认等同于 tokenpulse sync status
tokenpulse sync status   # 查询运行中服务的目录同步状态与对端缓存
tokenpulse sync run      # 向运行中服务排队触发一次立即同步
```

## 6. `ccswitch`：CC Switch 桥接管理

```bash
tokenpulse ccswitch status [--db-path <PATH>]
tokenpulse ccswitch sync [--db-path <PATH>] [--allow-coexist] [--include-local]
tokenpulse ccswitch reset [--db-path <PATH>] --confirm
tokenpulse ccswitch watermark-reset --confirm
```

- `reset` 仅删除 `cc-switch.db` 中 `data_source = 'dora_bridge'` 的行并清空侧车账本，必须显式传入 `--confirm`。
- `watermark-reset` 仅清空侧车水位线账本而不删库中既有记录，同样必须传入 `--confirm`。
- 未传 `--db-path` 时目标为 `~/.cc-switch/cc-switch.db`。

## 7. `usage`：离线账本查询

无需启动采集器或 Web 服务，直接只读查询 `~/.tokenpulse/usage.sqlite3` 并输出 JSON：

```bash
# 按时间范围与维度汇总
tokenpulse usage summary --range 7d --tool codex,claude-code

# 按精确日期或毫秒区间查询逐笔请求记录（支持 --offset 或游标 --after）
tokenpulse usage records --day 2026-12-10 --limit 100
tokenpulse usage records --range 30d --limit 50 --after <nextCursor>
tokenpulse usage records --from 1735000000000 --to 1737000000000 --offset 100
```

公共筛选参数：

| 参数 | 说明 |
| --- | --- |
| `--range` | `all`（默认）/ `24h` / `today` / `7d` / `14d` / `30d` / `90d` |
| `--start` / `--end` | 闭区间本地日期（`YYYY-MM-DD`） |
| `--day` | 与单个本地日期求交集（`YYYY-MM-DD`） |
| `--from` / `--to` | 左闭右开毫秒时间戳 `[from, to)` |
| `--tool` | 逗号分隔的工具 ID（如 `codex,kimi-code`） |
| `--workspace` | 逗号分隔的工作区键 |
| `--model` | 逗号分隔的原始或归一化模型 ID |
| `--resolved` | 逗号分隔的归一化（计价身份）模型 ID |
| `--device` | 逗号分隔的设备 ID（离线 CLI 仅查询本地账本） |
| `--limit` | 仅 `records`：最大返回行数（1–500） |
| `--offset` / `--after` | 仅 `records`：二者互斥；`--after` 以上一页 `nextCursor` 续查，适合账本并发追加的场景 |

## 8. tmux 集成示例

```tmux
set -g status-interval 30
set -g status-right '#(tokenpulse status --style tmux 2>/dev/null)'
```

## 9. 相关文档

- [配置说明](./configuration.md)：数据目录与全部环境变量。
- [部署与运行](./deployment.md)：桌面端、安装包与 systemd 服务。
- [API 参考](./api.md)：`status` / `stop` / `sync` 命令底层调用的 HTTP 端点。
