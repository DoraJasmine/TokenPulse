# CLI 与后台运行

除跨平台桌面客户端（Windows `TokenPulse.exe` / Linux `TokenPulse`）外，TokenPulse 提供原生 Rust 命令行工具 `tokenpulse`（Windows 安装为 `tokenpulse-cli.exe` 并附 `tokenpulse.cmd` / `doramonitor.cmd`；Linux/WSL 安装为 `~/.local/bin/tokenpulse` 或 `/usr/bin/tokenpulse` 并附兼容软链 `doramonitor`；AppImage 传入子命令也可直接运行 CLI），源码位于 `crates/dm-cli/src/main.rs`。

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
tokenpulse --version                    # 查看版本号
```

## 2. `web`：启动本地 Web 服务

- **默认监听**：`127.0.0.1:3847`（仅回环绑定），前台模式下默认打开默认浏览器。
- **常用参数**：
  - `-p, --port <PORT>`：指定端口（默认 `3847`，传 `0` 自动分配空闲端口）。
  - `--no-open`：仅打印访问 URL，不自动打开浏览器。
  - `-d, --background`：脱离当前终端在后台启动（Windows 使用 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`），轮询等待 `/api/health` 就绪并打印运行态 JSON 后返回。
- **后台健康探测**：`web -d` 通过读取 `~/.tokenpulse/server.json` 并校验 PID 与 `/api/health`，确认当前服务健康就绪，不会把占用端口的其他程序误报为 TokenPulse。

## 3. `status` 与 `stop`

### `tokenpulse status`

- `--style json`（默认）：输出运行中服务的健康态、PID、监听 URL、账本文件（`usage.sqlite3`）状态、工具数与今日汇总 JSON。
- `--style plain`：输出单行紧凑摘要（如 `TokenPulse ¥12.40 · 1.8M`），币种自动跟随 `app-settings.json` 中的 `CNY` / `USD`。
- `--style tmux`：输出带 tmux 颜色前缀的单行状态文本（`#[fg=cyan]TokenPulse#[default] ...`）。

### `tokenpulse stop`

读取 `~/.tokenpulse/server.json` 并向运行中的回环服务发送 `POST /api/admin/shutdown`，完成文件监听线程与 SQLite WAL 优雅退出。

## 4. `tools`：离线工具与目录探测

```bash
tokenpulse tools
```

以只读离线方式输出本机 8 款用量工具与 9 款扩展工具的探测路径、可用状态及环境覆盖信息（JSON 格式），无需启动 Web 服务。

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

## 7. `usage`：离线账本查询

无需启动采集器或 Web 服务，直接只读查询 `~/.tokenpulse/usage.sqlite3` 并输出 JSON：

```bash
# 按时间范围与维度汇总
tokenpulse usage summary --range 7d --tool codex,claude-code

# 按精确日期或毫秒区间查询逐笔请求记录（支持 --offset 或游标 --after）
tokenpulse usage records --day 2026-12-10 --limit 100
tokenpulse usage records --range 30d --limit 50 --after <nextCursor>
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
| `--model` / `--resolved` | 逗号分隔的原始模型名或计价身份 ID |
| `--device` | 逗号分隔的本地/WSL 设备 ID（离线 CLI 仅查询本地账本） |

## 8. tmux 集成示例

```tmux
set -g status-interval 30
set -g status-right '#(tokenpulse status --style tmux 2>/dev/null)'
```
