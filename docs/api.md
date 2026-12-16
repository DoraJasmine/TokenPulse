# HTTP API 参考

TokenPulse 本地 HTTP 服务由 `crates/dm-server`（Axum）提供，默认监听 **`127.0.0.1:3847`**（可通过 `--port` 修改）。所有 `/api/*` 端点统一返回 `application/json; charset=utf-8`（SSE `/api/events` 除外）。

## 安全与通用约定

- **仅回环访问**：`loopback_only` 中间件强制校验本地回环 Host，拒绝非回环 Host（防 DNS 重绑定）。
- **写请求 `Origin` 强校验**：所有非 `GET`/`HEAD` 写端点若携带 `Origin` 请求头，必须与本机监听源精确匹配，阻止跨站写操作；无 `Origin` 的本地 CLI/脚本可正常调用。
- **只读模式保护**：当以旧库只读兼容模式（`DORAMONITOR_REWRITE_LEGACY_DB`）启动时，写接口统一返回 `403 { "error": "read_only" }`。
- **零明文密钥回传**：所有 `GET` 端点绝不返回密码、API Key 或 RemoteNode Token（改用 `hasPassword` / `hasApiKey` / `hasToken` 布尔位或掩码）。

---

## 1. 服务健康、软件内更新与实时事件

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查：返回 `{ ok: true, mode: "single-process", pid }` |
| `GET /api/version-check` | 只读检查 GitHub Releases 最新版本（含 302 重定向零限流兜底），返回 `currentVersion`、`latestVersion`、`hasUpdate`、`canAutoUpdate`、`installStrategy`、`assetName`、`assetSize`、`releaseNotes` |
| `POST /api/update/start` | 启动异步下载 + 强制 SHA-256 校验 + 平台更新（返回 `202 Accepted` 或 `409 update_already_running`） |
| `GET /api/update/status` | 轮询软件内更新实时进度（`stage`、`downloadedBytes`、`totalBytes`、`percent`、`manualCommand`、`error`） |
| `POST /api/admin/shutdown` | 优雅关闭当前后台运行的 TokenPulse 实例（`tokenpulse stop` 调用） |
| `GET /api/events` | SSE 实时事件流：`hello`、`usage-updated`、`sync-progress`、`sync-updated`、`extensions-updated`、`quota-updated`、`settings-updated` |

---

## 2. 用量查询与采集

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/usage/meta` | 页面壳层轻量元数据：已探测工具、设备列表（本机 / WSL / 同步与 RemoteNode 对端）、会话数、汇率、隐藏工具与扫描修订号 |
| `GET /api/usage/query` | 多维用量聚合：支持 `range`（`today`/`24h`/`7d`/`14d`/`30d`/`all`）、`from`/`to`、`start`/`end`、`day`、`tool`、`device`、`workspace`、`model`、`resolved`；返回 `totals`、`previousTotals`、`compareMode`（`sameTime`/`period`）、`compareUntil`、`recentDaily`（`today` 下近 7 日滚动汇总）、`tools[]`、`models[]`、`workspaces[]`（含 `devices`/`tools` 归属）、`trend`（含 `today` 全天 24 小时槽位 `begunHours` 与 30 天分时基准 `hourAverage`/`hourAverageCost`）、`dailyByTool`、`hourlyByTool`、`dailyByModel`、`toolEvents` 等 |
| `GET /api/usage/records` | 多设备逐笔请求分页查询（合并本机 SQLite 与已选对端近 7 天逐笔明细，返回 `device` 来源标注）；支持 `limit`（1–500）、`offset` 或稳定游标 `after`（合并模式为 `m:<offset>`） |
| `POST /api/usage/refresh` | 触发一次本机增量重扫并同时唤醒远程节点摘要拉取，完成后经 SSE 广播更新 |

### 平均 TTFT

`GET /api/usage/query` 的 `totals`、`tools[]`、`models[]`、`daily[]` 和 `workspaces[]` 等对象共用 `Totals` 的以下可选字段。每个对象按自己的有效样本计算。没有有效样本时服务端省略这三个字段，客户端将缺失或为 `null` 的均值显示为「—」。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `avgTtftMs` | `number` 或 `null` | 有效首字延迟总和除以 `ttftSampleCount`，四舍五入到整数毫秒 |
| `avgTtftApprox` | `boolean` | 全部有效样本均为日志估算时为 `true`，精确与估算样本混合时为 `false` |
| `ttftSampleCount` | `number` | 参与均值的[有效首字样本](./tools.md#首字延迟采样)数量，可能小于 `requests` |

---

## 3. 会话中心与 Kimi 会话写操作

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/sessions` | 获取本机工作区与会话列表（含 `device`、`deviceLabel`、行存聚合 Token 统计，以及 Codex 子代理关系 `parentSessionId`/`isSubagent` 与只读桌面宿主关联元数据 `hostOnly`/`takeoverIds`），支持 `tool`、`workspace`、`status`、`q`、`sort`、`order` 等筛选；**永不返回原始正文或 `lastPrompt`** |
| `GET /api/sessions/preview` | 获取脱敏后的对话预览消息列表，支持 `tool`、`id`、`scope`、`limit`、`before`（加载更早消息）与完整文本模式；响应携带 `sourceKind`（`native` / `desktop_host`）与空态原因 `emptyReason` |
| `POST /api/sessions/kimi/archive` | 归档本机 Kimi Code 会话到 `sessions/.kcd-archive/` |
| `POST /api/sessions/kimi/unarchive` | 从归档目录恢复 Kimi Code 会话并补写索引 |
| `POST /api/sessions/kimi/delete` | 永久删除指定 Kimi Code 会话（必须携带 `confirm: true`） |
| `POST /api/sessions/kimi/delete-workspace` | 删除空 Kimi Code 工作区（带非空与残留文件保护闸门） |

---

## 4. 扩展中心（9 工具 MCP & Skills）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/extensions` | 返回 9 款 AI 工具的全局/项目级 MCP 服务器矩阵、托管/插件/命令 Skills 清单与启用状态 |
| `POST /api/extensions/mcp/upsert` | 新增或更新 MCP Server 规范并写回目标工具配置（写前自动备份，广播 `extensions-updated`） |
| `POST /api/extensions/mcp/toggle` | 在指定工具（全局或项目级）上启用/禁用某个 MCP Server |
| `POST /api/extensions/mcp/delete` | 删除指定 MCP Server |
| `POST /api/extensions/mcp/health` | 对单个 MCP Server 执行连通性探测（Stdio JSON-RPC 握手或 HTTP 探活，禁用重定向） |
| `GET /api/extensions/skills/content` | 读取托管 Skill、插件 Skill 或 `cmd:<stem>` 斜杠命令的 Markdown 正文 |
| `POST /api/extensions/skills/save` | 新建或保存托管 Skill 正文 |
| `POST /api/extensions/skills/distribute` | 将托管 Skill 分发到多个 AI 工具目录 |
| `POST /api/extensions/skills/import` | 从本地目录安全导入 Skill（校验符号链接、防自递归、限制深度/文件数/总字节） |
| `POST /api/extensions/skills/delete` | 删除托管 Skill |

---

## 5. 官方额度与等效容量测算

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/quota` | 获取本机及对端（RemoteNode 实时与同步缓存）的 Kimi / Codex / Antigravity 官方额度窗口快照（含 Codex 只读 `resetCredits` 重置卡数量与脱敏到期分布、`creditsBalance` 余额及细粒度 `reason` 诊断码）、已切换历史账号归档 `historicalProviders`、隐藏列表 `hiddenHistoricalQuotaCards`、设备列表、等效容量估算及自定义测算来源配置（支持 `tool`、`device`、`deviceScope`） |
| `POST /api/quota/refresh` | 强制刷新本机及已配对 RemoteNode 对端的官方额度窗口（含 15 分钟账号级重置卡到期明细刷新，同步返回 `historicalProviders`） |
| `POST /api/quota/historical/remove` | 安全移除指定历史切换账号（`provider` + `accountKey`）的本地归档快照 JSON，绝不删除历史采样、会话或登录凭据（拒绝移除当前活跃账号，受 `is_legacy()` 只读与 CSRF 保护） |
| `GET /api/quota/consumption` | 查询指定时间窗与模型族的额度消耗明细（含 `inRangeSampleCount`、`hasOfflineGap`、`crossedReset` 与会员等级 `planType`）。已按账号归属过滤矛盾历史采样并隔离跨设备用量归因；`device` 支持逗号分隔的用量设备 ID，省略或 `all` 表示全部可见设备 |
| `GET /api/quota/samples` | 获取历史额度百分比采样点（默认本机，支持 `device=local`、`all`、对端名或逗号分隔设备 ID、`hours`、`changesOnly=1` 及分页） |
| `GET /api/quota/capacity/history` | 分页获取历史等效容量测算批次 |
| `POST /api/quota/capacity/calibration` | 手动校准控制：`action = "start" \| "end" \| "cancel"` |
| `PUT /api/quota/estimation-sources` | 为指定 `accountKey` 保存自定义测算来源（`devices[]` 与 `tools[]`），持久化于 `app-settings.json` |

---

## 6. 多设备同步与 RemoteNode 跨端直连

**摘要兼容性**　`sync/summary` 的聚合单元用 `ft` 传输首字延迟总毫秒数，附带可选的有效样本数 `fc` 和估算样本数 `fa`。只有 `ft > 0` 且 `fc > 0` 时才将该单元计入平均 TTFT。旧摘要缺少 `fc` 时保留其他用量，避免用总请求数推算采样数。`fa` 缺省为 0，合并时限制在 `[0, fc]` 内。

### 6.1 多设备目录同步（可选）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/sync` | 读取目录同步配置脱敏视图、最近尝试/成功时间、实时 `progress` 与目录同步对端摘要 |
| `POST /api/sync` | 排队执行一次立即同步（期间经 SSE 推送 `sync-progress`，结束回到 `idle`） |
| `PUT /api/sync/settings` | 保存多设备目录同步配置（含 `local`/`ssh`/`webdav` 后端与 `sync.privacy` 预设/细粒度开关） |
| `POST /api/sync/cancel` | 请求中止正在进行的同步任务 |
| `POST /api/sync/test` | 仅测试后端连通性，不写入状态或污染对端缓存 |
| `GET /api/sync/manifests` | 浏览对端同步过来的脱敏 MCP/Skills 清单 |
| `POST /api/sync/manifests/apply` | 将选中的对端 MCP 草案安全应用到本机（写前自动备份，广播 `extensions-updated`） |

### 6.2 RemoteNode 跨端直连、SSH 一键部署与自动摘要汇总

本地管理与代理接口监听在主回环端口。`GET /api/settings` 的 `app.hiddenDevices` 保存隐藏设备的稳定标识。前端应从管理视图取 `device` 并调用单设备接口，避免用整表写入覆盖并发更改。隐藏设备不参与业务页汇总，直扫 WSL 副本也会被过滤。关闭连接不会移除已经缓存的用量摘要。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/remote-node` | 管理视图保留所有配置。`peers[]` 含 `enabled` 与 `visible`，`otherDevices[]` 含 `device`、`label`、`visible`。返回本机 RemoteNode 状态、`localVersion`、`outdatedPeerCount` 及每台已配对设备的 `mode`（`direct`/`tunnel`）、隧道状态、`sshTarget`、`remoteVersion`、`updateAvailable` 与 `summary` 同步状态（Token 永不明文回传） |
| `POST /api/remote-node/config` | 启用/关闭或修改 RemoteNode 监听地址、端口与 `allowRemoteRead` |
| `POST /api/remote-node/rotate-token` | 生成并持久化新的 256-bit 随机访问令牌（仅在本次响应中展示一次） |
| `PATCH /api/remote-node/peer-state` | 通过 `device` 指定管理视图返回的设备，原子更新 `enabled`（仅已配置对端）或 `visible`。例如 `{"device":"ubuntu","visible":false}`。返回最新管理视图，缺少字段返回 400，未知设备返回 404。成功后刷新缓存，`sync-updated` 带 `deviceStateChanged: true` |
| `PUT /api/remote-node/peers` | 保存本机配对的远端对端列表（`device`、`baseUrl`、令牌、`sshTunnel`、`sshTarget`，留空保留既有令牌；移除设备时自动清理其缓存摘要） |
| `POST /api/remote-node/sync` | 立即拉取指定或全部已配对远程设备的 `/api/remote/summary` 与 `/api/remote/health` 并更新总览/洞察缓存 |
| `POST /api/remote-node/provision` | 启动 SSH 一键免 `sudo` 远程部署或远端服务一键升级（`forceReinstall: true`），支持直连与内置 SSH 隧道模式 |
| `GET /api/remote-node/provision/status` | 轮询远程部署 / 升级任务的实时 5 步进度与诊断日志 |
| `POST /api/ssh/install-key` | 通过临时密码（仅本次经 `SSH_ASKPASS` 使用、绝不落盘）自动生成并部署免密公钥到远端主机 |
| `GET /api/remote-node/peer/{device}/sessions` | 代理查询已配对对端的实时会话列表（禁止重定向、限制响应体积） |
| `GET /api/remote-node/peer/{device}/sessions/preview` | 代理查询已配对对端的脱敏对话预览（始终剥离对端宿主机 `sourcePath`） |
| `GET /api/remote-node/peer/{device}/extensions` | 代理查询已配对对端的实时 MCP/Skills 清单 |
| `GET /api/remote-node/peer/{device}/quota` | 代理查询已配对对端的实时官方额度快照（支持 `?refresh=1`） |
| `GET /api/remote-node/peer/{device}/quota/samples` | 代理查询已配对对端的额度采样与变化记录 |

RemoteNode 独立只读端口对外暴露的鉴权端点（仅允许 `GET`，需携带 `X-Dora-Session-Token` 经恒定时间 HMAC 校验）：
- `GET /api/remote/health`（返回 `{ ok, mode, version }`）
- `GET /api/remote/summary`（完整用量摘要、近 7 天逐笔请求明细、工作区与额度样本）
- `GET /api/remote/sessions`
- `GET /api/remote/sessions/preview`
- `GET /api/remote/extensions`
- `GET /api/remote/quota`
- `GET /api/remote/quota/samples`

---

## 7. 设置、价格、Kimi 配置、WSL 与 CC Switch

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/settings` | 汇总返回当前全部非敏感设置：币种/汇率、数据目录、工具来源（含 `installed` 实测状态）、价格覆盖、模型别名、UI 显隐、WSL 与工作区别名 |
| `PUT /api/settings/app` | 保存应用级设置（`currency`、`scanIntervalSec`、`includeWsl`、`wslDistros`、`skipSyncedDistros`、`hiddenTools`、`hiddenQuotaCards`、`workspaceAliases`、`kimiApiKey`、`clearKimiApiKey`、`kimiQuotaAccount`、`removeKimiQuotaAccount`、`codexQuotaOauth`） |
| `PUT /api/settings/pricing` | 保存参考汇率（`fxRate`）、自定义价格覆盖（`customPrices`）与模型显示别名（`modelAliases`），保存后立即重算全部历史费用 |
| `PUT /api/settings/ui` | 保存界面偏好（`hiddenTools`、`workspaceAliases`） |
| `GET /api/wsl/distros` | 探测 Windows 主机上的 WSL2 发行版、可达性与是否已被同步对端覆盖 |
| `PUT /api/settings/wsl` | 保存 WSL 扫描开关与自定义发行版列表到 `app-settings.json`，并安全重载文件监听 |
| `GET /api/workspace-aliases` / `PUT /api/workspace-aliases` | 读写仅本机生效的工作区显示别名（持久化于 `app-settings.json`） |
| `GET /api/kimi-config` | 读取 Kimi Code `config.toml` 的掩码视图（API Key 仅返回 `hasApiKey`） |
| `POST /api/kimi-config/provider` / `.../provider/delete` | 新增、更新（支持 `clearApiKey`）或级联删除 Kimi Provider |
| `POST /api/kimi-config/model` / `.../model/delete` | 新增、更新或删除 Kimi 模型别名 |
| `POST /api/kimi-config/defaults` | 设置 Kimi 默认模型与副模型 |
| `GET /api/kimi-config/catalog` / `.../catalog/prices` / `POST .../catalog/refresh` | 检索在线/缓存/内置 `models.dev` 模型目录与价目表 |
| `GET /api/ccswitch/status` | 查询 CC Switch 数据库、桥接行数、各工具水位线与 `ccs-ssh-sync` 共存状态 |
| `PUT /api/ccswitch/settings` | 保存 CC Switch 桥接开关、数据库路径与同步间隔（`30..=86400` 秒） |
| `POST /api/ccswitch/sync` / `.../reset` / `.../watermark-reset` | 立即执行桥接写入、重置桥接行或清零侧车水位线 |
