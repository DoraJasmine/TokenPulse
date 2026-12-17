# CLI 与后台运行

先区分三个入口：安装后的命令名是 `tokenpulse`，Cargo 构建的二进制是 `tokenpulse-cli`，桌面程序是 `TokenPulse`。**CLI 不带子命令会启动 Web 服务，不会显示帮助。** Windows 下为避免执行同目录的桌面程序，可显式用 `tokenpulse-cli.exe` 或 `tokenpulse.cmd`。本文示例使用安装后的命令名。

## 1. 选择命令和数据目录

| 命令 | 数据来源与副作用 |
| --- | --- |
| `tokenpulse web [-p PORT] [--no-open] [-d]` | 启动本地服务；常规模式占用账本写锁并采集数据 |
| `tokenpulse status [--style json\|plain\|tmux]` | 默认探测服务；两种单行格式直接查询今日用量 |
| `tokenpulse stop` | 根据本机运行信息请求关闭服务，不按进程名终止程序 |
| `tokenpulse tools` | 按当前进程环境探测本机工具根目录和扩展能力，不启动采集 |
| `tokenpulse usage summary`、`tokenpulse usage records` | 打开本地账本，按设备选择决定是否合并已缓存的对端数据，不发起同步 |
| `tokenpulse sync [status\|run]` | 调用运行中服务的目录同步接口 |
| `tokenpulse ccswitch status\|sync\|reset\|watermark-reset` | 直接检查或修改桥接数据库，不经过 Web 服务 |
| `tokenpulse --version`、`tokenpulse --help` | 查看版本或帮助；具体选项用 `tokenpulse usage records --help` 等逐级查看 |

从源码运行时，在仓库根目录先按[开发指南](./development.md)构建前端，再用 `cargo run --locked -p dm-cli --bin tokenpulse-cli -- tools`。将最后的 `tools` 换成所需的子命令和参数。命令解析及分派见 [main.rs](../crates/dm-cli/src/main.rs)，运行信息、健康检查与桥接入口见 [ops.rs](../crates/dm-server/src/ops.rs)。

Linux 安装脚本和安装包将 CLI 安装为 `tokenpulse`。AppImage 的 `AppRun` 只按**首个参数**分派：可用 `web`、`status`、`stop`、`usage`、`sync`、`--version`、`-V`；`tools`、`ccswitch` 和顶层 `--help` 会走桌面入口。转发列表里的 `sessions`、`quota`、`remote-node`、`version` 并非 CLI 已实现的子命令。要使用完整命令集，请直接运行独立 CLI，见[部署与运行](./deployment.md)。

### 隔离开发实例

以下为 Bash 示例。在同一终端内执行，避免把控制命令发给日常使用的实例：

```bash
export TOKENPULSE_DATA_DIR="$(mktemp -d)"
tokenpulse tools
tokenpulse web --port 0 --background
tokenpulse status
tokenpulse usage summary --range today --device local
tokenpulse stop
```

PowerShell 可先执行 `$env:TOKENPULSE_DATA_DIR = Join-Path $env:TEMP ([guid]::NewGuid().ToString())`，再执行相同的 CLI 命令。该变量隔离账本、运行信息和默认设置文件，**不会隔离上游日志、外部数据库或显式配置的路径**。已有 `TOKENPULSE_CONFIG` 等覆盖时先核对[配置解析顺序](./configuration.md)。`tools` 和 `status` 都返回 `dataDir`，可用来核对实际目录。健康检查成功不代表首次采集已经完成。

## 2. 启动、探测与停止

### `web`

- 默认监听 `127.0.0.1:3847`；`-p` / `--port` 接受 `u16`，`0` 由系统分配端口。桌面端也使用动态端口。直接使用输出的回环 URL，不能把主机名替换为 `localhost`。
- 前台启动先打印 URL，再尝试打开浏览器。`--no-open` 只关闭自动打开行为；打开浏览器失败不会停止服务。前台按 `Ctrl+C` 请求正常关闭。
- `-d` / `--background` 重新执行当前程序的 `web --port PORT --no-open`，断开子进程的标准输入、输出和错误流。Windows 另设 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP`。这不是开机自启或进程守护。
- 父进程最多尝试 35 次，每次先等 150 ms；要求 `server.json` 的 `pid` 等于新子进程 PID，且 `GET /api/health` 成功并能解析为 JSON。单次健康请求还有 2 秒超时，不能把 35 × 150 ms 当成固定总时限。成功输出 `pid`、`port`、`url`、`startedAt`。超时不会主动杀死子进程，重试前先查 `status`。

### `status`

默认 JSON 返回 `running`、`pid`、`url`、`dataDir`、`health`、`ledgerPresent`。只有健康响应中的 PID 与 `server.json` 记录相符才是 `running: true`；否则 `pid`、`url`、`health` 均为 `null`。`ledgerPresent` 只表示 `usage.sqlite3` 是文件，不证明其可读或已有数据。**服务停止不是命令失败**，自动化应读取 `running`，不要只看退出码。

`--style plain` 和 `--style tmux` 不检查服务是否运行；两者都执行等价于 `usage summary --range today --device all` 的查询，并尝试将普通文本写入 `status.cache`。金额默认以人民币显示；`currency` 为 `USD` 时用人民币费用除以有效汇率。普通文本包含请求数，tmux 版本带颜色标记并省略请求数。样式名忽略大小写，其他值均走 JSON 分支。

```tmux
set -g status-interval 30
set -g status-right '#(tokenpulse status --style tmux 2>/dev/null)'
```

### `stop`

`stop` 查找当前数据目录中的服务，**不限于** `web -d` 启动的实例。先核对 `status` 返回的 PID 和 URL。以下分支都可能正常退出：

| 输出 | 实际操作 |
| --- | --- |
| `stopped: false, reason: not_running` | 状态文件不存在、不可读或无法解析；未发关闭请求 |
| `stopped: false, reason: stale_state_cleaned` | 健康探测失败；尝试移除状态文件，未终止进程 |
| `stopped: false, reason: pid_mismatch` | 健康响应 PID 缺失或不符；尝试移除状态文件，不关闭该端口上的服务 |
| `stopped: true` | PID 一致，`POST /api/admin/shutdown` 成功；最多再探测 20 次，每次先等 150 ms，然后尝试移除状态文件 |

关闭请求失败会返回错误。`stopped: true` 不保证端口和写锁已释放；若立即重启失败，检查原 PID 是否仍在退出，或是否由服务管理器重新拉起。

## 3. 从工具探测到用量查询

`tokenpulse tools` 返回 `usageTools` 和 `extensionTools`。前者每项有 `id`、`label`、`installed` 和 `roots[]`（`path`、`exists`）；`installed` 表示至少一个路径存在，不验证日志格式、权限或是否已有请求。此命令不追加 WSL 发行版目录，扩展探测也不带已授权的项目集合。要查看运行中采集器使用的根目录，比较 `GET /api/settings` 的 `sources`。

`usage` 从本地打开 `usage.sqlite3`，不获取写锁，也不会创建采集任务。无账本时先在同一数据目录运行 `web`。查询逻辑见 [usage_query.rs](../crates/dm-server/src/usage_query.rs)。

```bash
tokenpulse usage summary --range 7d --tool codex,claude-code
tokenpulse usage summary --range today --device all
tokenpulse usage records --day 2026-12-10 --device local --limit 100
tokenpulse usage records --from 1735000000000 --to 1737000000000 --offset 100
```

### 时间和维度

| 参数 | 规则 |
| --- | --- |
| `--range` | 默认 `all`；`24h` 取当前时刻前 86 400 000 毫秒；`today`、`7d`、`14d`、`30d`、`90d` 按本地日历计算并包含今天 |
| `--start`、`--end` | 严格 `YYYY-MM-DD`，两端日期均包含，可只指定一端 |
| `--day` | 单个本地日期，与已有起止日期取交集 |
| `--from`、`--to` | Unix 毫秒，左闭右开 `[from, to)`；可与日期条件同时使用，相等时区间为空 |
| `--tool`、`--workspace` | 工具 ID、工作区键，不是显示名称。Grok Build 的工具 ID 为 `cursor` |
| `--model`、`--resolved` | 前者匹配原始或解析后的模型 ID，后者只匹配解析后的模型 ID；同时提供时两项都要满足 |
| `--device` | 省略时查可见的本地 SQL 数据（包括已入账的 WSL）；`local` 限本机；`all` 同时纳入可见对端缓存。可用逗号组合 `local`、`wsl:…`、`peer:…` 的完整 ID，取自 `GET /api/usage/meta` 的设备列表 |

显式给出任一日期或毫秒边界后，`--range` 仍校验合法性，但不再补默认时间窗口。例如 `--range 7d --end 2026-12-10` 只限定结束日期。`invalid_range`、`invalid_date`、`invalid_bounds` 分别检查范围名、日期格式及同类型上下界是否倒置。

工具、工作区、模型的多值参数用逗号分隔，每项去除首尾空白，最多取前 100 个非空值。不要传空的 `--tool`，它会产生空结果。SQL 查询在未指定具体工具时应用隐藏工具过滤；排查时可用显式 `--tool` 对照。设备选择使用 ID 而非标签，无法识别的 ID 不会自动回退为全部设备。对端未共享逐笔明细时，汇总有用量并不意味着 `records` 能列出同等数量的请求。

### `records` 分页

`--limit` 默认 50，限制到 1–500；`--offset` 从 0 开始，与 `--after` 互斥。保持全部筛选条件不变，原样传回上页的 `nextCursor`；没有下一页时停止。以下 Bash 示例依赖 `jq`：

```bash
page=$(tokenpulse usage records --range 30d --device local --limit 50) || exit 1
cursor=$(printf '%s\n' "$page" | jq -r '.nextCursor // empty')
if [ -n "$cursor" ]; then
  tokenpulse usage records --range 30d --device local --limit 50 --after "$cursor"
fi
```

纯 SQL 查询按 `(time, id)` 向更早的记录翻页。存在对端明细或不查 SQL 时，合并结果使用 `m:` 偏移游标，数据变化可能令页边界移动；合并时从 SQL 读取的候选行最多 50 000 条。大范围导出应固定时间边界并分段查询。出现 `invalid_cursor` 或切换设备后页码异常时，从新条件的第一页重新开始。

## 4. `sync`：提交目录同步任务

`tokenpulse sync` 等价于 `tokenpulse sync status`，调用 `GET /api/sync`。`tokenpulse sync run` 调用 `POST /api/sync`，返回 `{"ok":true}` 只代表已入队。再次查询 `running`、`stage`、`lastAttemptAt`、`lastSync`、`error` 和 `peers`，确认本轮完成；不要用它代替 RemoteNode 的摘要拉取。

- `sync_disabled` / `invalid_sync_settings`：检查目录同步开关、设备名及当前后端的必填项。
- `sync_busy`：已有任务处于排队或执行阶段，先查状态；`read_only`：当前服务使用旧库只读模式。
- 找不到服务或无法访问：先在相同环境运行 `status`。`sync` 只检查状态文件和健康接口可达性，不像 `status` 那样比对响应 PID。详见[多设备同步](./sync.md)。

## 5. `ccswitch`：直接操作桥接数据库

```text
tokenpulse ccswitch status [--db-path PATH]
tokenpulse ccswitch sync [--db-path PATH] [--allow-coexist] [--include-local]
tokenpulse ccswitch reset [--db-path PATH] --confirm
tokenpulse ccswitch watermark-reset --confirm
```

**自定义数据库时，每次都显式传 `--db-path`。** `status` 未传路径时先读已保存的 `ccswitch.dbPath`，再用 `~/.cc-switch/cc-switch.db`；CLI 的 `sync` 和 `reset` 未传路径时直接用默认库。CLI 的两个布尔开关缺省均为关闭，不继承后台调度设置。

1. 先用 `status` 核对 `dbPath`、`conflictDetected`、`watermarks` 和 `ledgerRows`。手动写入前暂停后台桥接，重置前备份目标库和数据目录下的 `cc-switch-bridge-state.db`。
2. `sync` 默认读取可见且未禁用的对端缓存。`--include-local` 另查 `device=local` 的最近 30 个日历日，最多 200 页、每页 500 条。没有目标工具映射的记录不写入，例如 `cursor`。
3. 检查报告的 `paused`、`pauseReason`、`inserted`、`updated` 和 `skippedWatermark`。有活跃 `remote_sync` 写入时，可能同时返回 `ok: true` 和 `paused: true`（`ccs_ssh_sync_conflict`）。`--allow-coexist` 只解除暂停，仍跳过各工具 `created_at` 不晚于对应水位线的记录。
4. `watermark-reset --confirm` 仅清空本机侧车库的 `bridged_rows`，不删除目标记录，也不重置目标库的 `remote_sync` 水位线。`reset --confirm` 还会删除目标 `proxy_request_logs` 中 `data_source='dora_bridge'` 的行；旧表缺少此列时按 `request_id` 前缀 `dora_bridge:` 删除，并清理侧车记录和元数据。即使目标文件不存在，仍会清理侧车库。

桥接规则见 [ccswitch.rs](../crates/dm-server/src/ccswitch.rs)。

## 6. 启动故障定位

| 症状 | 检查点与处置 |
| --- | --- |
| `background server … did not become healthy within timeout` | 先查同一目录的 `status`；确认没有存活实例后改用前台 `web --no-open -p 0` 查看完整错误链。后台子进程不会把错误写回当前终端 |
| `could not listen on 127.0.0.1:…` | 这是启动阶段的外层错误。端口占用可改为 `-p 0`；内层若是 `usage directory is already in use`，应退出持锁实例或换数据目录，改端口无效，不要删除 `usage.lock` |
| JSON 状态正常，单行状态或 `usage` 失败 | 比对 `dataDir`、`ledgerPresent` 和定价文件；离线查询不通过服务，也不读取 `DORAMONITOR_REWRITE_LEGACY_DB` 指向的旧库 |
| 桌面端有数据，终端显示为空 | 核对启动账户、环境变量及 `tools` 的路径，再用 `--device all` 和相同时间边界比较；检查隐藏设备、工具和同步范围 |

更多端点与请求约束见 [API 参考](./api.md)。
