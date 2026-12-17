# 配置与设置

TokenPulse 的配置分为三类：**自身配置目录**（默认 `~/.tokenpulse/`）、**环境变量**，以及经 `/api/kimi-config*` 接口代为管理的 **Kimi Code `config.toml`**。应用设置在 `/settings` 六个分区（通用与外观、模型定价、工具与数据源、多设备与远程、CC Switch 桥接、关于）中修改后即时生效，无需重启服务。

## 1. 数据目录与核心配置文件（`~/.tokenpulse/`）

默认数据根目录为 **`~/.tokenpulse/`**（若启动时检测到历史 `~/.doramonitor-rewrite/` 会自动无损原子迁移），可通过环境变量 `TOKENPULSE_DATA_DIR`（兼容旧 `DORAMONITOR_REWRITE_DATA_DIR`）覆盖。所有配置文件均采用原子写（临时文件 + rename）；`app-settings.json` 不存在时回退默认值，内容非法则报错而不是静默覆盖：

| 文件 / 目录 | 用途 | 对应 API / 界面分区 |
| --- | --- | --- |
| `usage.sqlite3` | SQLite WAL 增量账本（全历史逐笔请求、会话索引 `session_index`、会话别名 `session_aliases` 与桌面宿主关联 `session_links`）；进程启动时以 `usage.lock` 独占 | 自动维护 |
| `quota.sqlite3` | 独立的额度数据库：账号（`quota_accounts`）、采样窗口与变化样本、历史账号归档导入标记 | `/api/quota*` |
| `quota-accounts/` | 已验证账号的官方额度快照归档，按 `quota-accounts/<provider>/<hash>.json` 存放，供账号切换后以只读历史卡片形式展示 | 额度页历史卡片 |
| `quota-estimator/` | 旧版额度采样的遗留目录（`samples.jsonl`、`calibration.json`、`history.jsonl`）。`quota.sqlite3` 首次初始化时一次性只读导入，之后不再写入 | 一次性迁移 |
| `app-settings.json` | 统一应用配置（字段见第 2 节）：币种、兜底巡检间隔、WSL 扫描、显示过滤（`hiddenDevices` / `hiddenTools` / `hiddenQuotaCards` / `hiddenHistoricalQuotaCards`）、`workspaceAliases`、Kimi 额度凭证、目录同步与 `sync.privacy`、RemoteNode 与 `sessionPeers`、CC Switch 桥接 | `/settings` 各分区（`/api/settings/app`、`/api/settings/ui`、`/api/settings/wsl`、`/api/sync/settings`、`/api/remote-node/config`、`/api/ccswitch/settings`） |
| `pricing.json` | 参考汇率（`fxRate`）、自定义价格覆盖（`customPrices`）与模型显示别名（`modelAliases`），可用 `TOKENPULSE_PRICING` 覆盖 | `PUT /api/settings/pricing` |
| `config.json` | 可选静态路径配置（自定义各工具扫描根目录），可用 `TOKENPULSE_CONFIG` 覆盖 | 手动编辑 |
| `device-id` | 本机随机安装 ID（WSL 设备身份解析时兼容读取 `~/.doramonitor-rewrite/device-id` 与 `~/.doramonitor/device-id`，**切勿在多机或 Windows/WSL 间复制**） | 自动生成 |
| `server.json` | 当前运行中服务的 PID、端口与回环 URL | `tokenpulse status` / `stop` |
| `window-state.json` | 桌面客户端窗口位置、尺寸与最大化状态（`x`、`y`、`width`、`height`、`maximized`） | Tauri 桌面端自动维护 |
| `sync.state` | 目录同步检查点（最近尝试/成功时间与错误状态） | `GET /api/sync` |
| `ws-salt` | 工作区 HMAC 槽位键（`wsDaily`、`wsKeys`、`wsEncNames` 的索引）所用的随机盐（首次构建同步摘要时生成） | 自动生成 |
| `remote-cache/` | 对端设备摘要本地缓存：`remote-peers-v7.json`（RemoteNode 实时拉取）与 `peers-v7.json`（目录同步），互不覆盖，查询时合并 | 多设备合并视图 |
| `peer-manifests.json` | 目录同步下载的对端 MCP / Skills 脱敏清单缓存（含解析错误状态） | `/api/sync/manifests` |
| `peer-quotas-cache.json` | RemoteNode 对端额度快照缓存 | 额度页多设备视图 |
| `extensions-cache.json` / `remote-sessions-cache.json` | 本机与对端扩展清单、默认会话列表的启动缓存 | 扩展中心 / 会话页 |
| `cursor-usage.json` | Cursor 云端账号用量缓存，可用 `TOKENPULSE_CURSOR_CACHE` 覆盖 | 自动维护 |
| `updates/` | 软件内更新与 SSH 远程部署的已下载安装包缓存（含 SHA-256 校验与 `last-update.log` 日志） | 自动更新 / 远程部署 |
| `cc-switch-bridge-state.db` | CC Switch 桥接侧车水位线账本 | `/settings?section=integrations` |
| `models-dev-catalog.json` | `models.dev` 模型与价目目录本地缓存 | 模型定价 / Kimi 配置 |
| `backups/` | 修改 MCP / Skills（`backups/extensions/`）或 Kimi `config.toml`（`backups/kimi/`）前自动保存的回滚备份 | 自动维护 |

> 历史遗留的 `ui-settings.json` 仅在 `app-settings.json` 不存在时读取一次，迁移其中的 `hiddenTools` 与 `workspaceAliases`，此后不再单独写盘。

## 2. 核心配置项说明

### 2.1 通用、币种与模型定价

- **`currency`**：`"CNY"`（默认）或 `"USD"`，其他取值保存时回落为 `"CNY"`；切换币种自动同步保存到 `app-settings.json`，桌面端、托盘与 `tokenpulse status` 保持一致。
- **`scanIntervalSec`**：兜底全量巡检间隔，保存时钳制到 `15..=3600` 秒（默认 `300` 秒；日常依赖文件系统监听实时增量采集）。该字段与币种经 `PUT /api/settings/app` 修改。
- **`fxRate`**：USD → CNY 汇率（默认 `6.67`，保存在 `pricing.json`）。修改后立即重算全部历史美元模型费用。
- **`customPrices`**：每条包含 `{ model, currency, input, output, cacheHit, cacheWrite, cacheWriteLong }`，分项均可留空：
  - 匹配时对模型名做大小写不敏感的**子串**匹配，并取匹配到的最长 `model` 作为生效价格；
  - 留空、负值或非有限数的分项不生效，沿用对应官方价目行。
- **`modelAliases`**：自定义模型展示名映射（`rawModel -> displayName`），在「设置 → 模型定价」中直接增删改查。

### 2.2 工具显示与 WSL 探测

- **`hiddenTools`**：格式为本机 `<toolId>` 或对端 `<peerDevice>:<toolId>`（如 `wsl:codex`），保存时剔除无法识别的工具 ID。**仅影响 UI 与查询过滤，不停止后台采集或同步**。
- **`hiddenDevices`**：在用量页设备选择器中被隐藏的设备 ID（`local` 与 `all` 不会被记录）。**仅影响查询过滤，采集与同步缓存始终保留全部设备**。
- **额度卡片过滤**：`hiddenQuotaCards` 隐藏当前账号卡片，`hiddenHistoricalQuotaCards` 关闭已归档的历史账号卡片，元素格式为 `<provider>::<canonicalKey>`。
- **`workspaceAliases`**：工作区展示别名映射（`原路径键 -> 别名`），键或值为空的条目在保存时剔除。
- **WSL2 扫描设置**（仅 Windows）：在「设置 → 工具与数据源」中探测 WSL2 发行版并热切换开关，对应 `includeWsl`（三态，未设置时由 `TOKENPULSE_INCLUDE_WSL` / `config.json` 的 `includeWsl` 决定）、`wslDistros`（选中的发行版列表）与 `skipSyncedDistros`（默认 `true`）；若 WSL2 端已通过 RemoteNode 接入，`skipSyncedDistros` 会自动跳过已被对端覆盖的发行版以防重复计数。接口经 `PUT /api/settings/app` 与 `PUT /api/settings/wsl` 修改。

### 2.3 多设备、RemoteNode 与隐私分级（`sync`）

`sync` 的完整字段：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | 是否启用目录同步 |
| `backend` | `"local"` / `"ssh"` / `"webdav"` | `"local"` | 其他取值保存时回落为 `"local"` |
| `deviceName` | string | 主机名 | 为空时保存回落为主机名；与远端设备重名时同步报 `duplicate_device_name` 并拒绝写入 |
| `syncIntervalSec` | u64 | `300` | 目录同步周期，保存时钳制到 `60..=86400` |
| `remotePollIntervalSec` | u64 | `15` | RemoteNode 摘要拉取周期，保存时钳制到 `5..=3600` |
| `workspaceSecret` | string | 空 | `workspaceMode = auto` 下的工作区路径加密口令；接口只返回 `hasWorkspaceSecret` |
| `privacy` | 对象 | 见下 | 同步隐私分级 |
| `local.path` | string | 空 | `local` 后端的共享目录 |
| `webdav.url` / `username` / `password` | string | 空 | WebDAV 后端；接口只返回 `hasPassword` |
| `ssh.host` / `user` / `identityFile` | string | 空 | SSH/SCP 后端 |
| `ssh.port` | u16 | `22` | SSH/SCP 后端端口 |
| `ssh.remotePath` | string | `~/ai-usage-monitor` | 远端目录 |
| `sessionNode` | 对象 | — | 本机只读节点：`enabled`（`false`）、`allowRemoteRead`（`false`）、`bindHost`（`127.0.0.1`）、`port`（`0`，自动分配）、`advertiseUrl`、`token`；接口只返回 `hasToken` |
| `sessionPeers[]` | 数组 | `[]` | 已配对远端：`device`、`baseUrl`、`token`（接口只返回 `hasToken`）、`enabled`（`true`）、可选 `sshTunnel` 与 `sshTarget`（`host`、`port` 默认 `22`、`user`、`identityFile`、`remotePort` 默认 `3849`）；`sshTunnel` 存在即隧道模式，否则为直连 |

`sync.privacy` 支持 `preset` 为 `standard`（默认）/ `strict` / `custom`，细粒度字段及默认值：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `shareUsage` | `true` | 上传按日/模型汇总用量 |
| `shareRequestDetails` | `true` | 上传逐笔请求明细（不含正文） |
| `workspaceMode` | `"auto"` | `auto` / `hashed` / `none`，其他取值回落为 `auto` |
| `shareToolPaths` | `true` | 上传本机工具数据目录路径 |
| `shareQuotas` | `true` | 上传官方额度快照与样本 |
| `shareConfigManifest` | `false` | 上传 MCP / Skills 脱敏清单 |
| `advertiseSessionNode` | `false` | 在清单中广播本机 RemoteNode 地址 |

选择 `strict` 时，保存会将 `shareRequestDetails`、`shareToolPaths`、`shareQuotas`、`shareConfigManifest`、`advertiseSessionNode` 全部置为 `false`，并把非 `none` 的 `workspaceMode` 改为 `hashed`。

详见 [多设备同步与远程节点](./sync.md)。

### 2.4 CC Switch 桥接（`ccswitch`）

- **`enabled`**：默认 `false`；开启后按时间水位线幂等写入 `cc-switch.db`。
- **`dbPath`**：自定义 `cc-switch.db` 路径（留空自动探测默认位置）。
- **`intervalSec`**：后台检查周期，保存时钳制到 **`30..=86400` 秒**（默认 **`300` 秒**）。
- **`includeLocal`**（默认 `false`）/ **`allowCoexist`**（默认 `true`）：控制是否包含本机记录以及是否与 `ccs-ssh-sync` 水位线共存。

### 2.5 官方额度凭证

- **`kimiApiKey`**：Kimi Code 额度查询的默认 API Key；通过 `clearKimiApiKey: true` 清除，接口只返回 `hasKimiApiKey`。
- **`kimiQuotaAccounts`**：按 `accountKey` 索引的附加 Kimi 账号，每项为 `{ accountKey, label, apiKey }`。`accountKey` 不超过 64 个字符，以字母或数字开头，仅含小写字母、数字与 `._-`，且不能为 `default`；`label` 为空时回落为 `accountKey`，最长 80 个字符。
- **`codexQuotaOauth`**（默认 `false`）：Codex 额度是否改用 OAuth 登录凭证查询。
- **`enableAgyCliQuota`**（默认 `false`）：是否额外探测 Antigravity CLI 的额度。

## 3. 环境变量总表

### 3.1 TokenPulse 自身环境变量

优先使用 `TOKENPULSE_*` 前缀，同时向下兼容历史 `DORAMONITOR_REWRITE_*` 别名：

| 环境变量（首选） | 兼容旧别名 | 作用 |
| --- | --- | --- |
| `TOKENPULSE_DATA_DIR` | `DORAMONITOR_REWRITE_DATA_DIR` | 覆盖默认数据目录 `~/.tokenpulse` |
| `TOKENPULSE_CONFIG` | `DORAMONITOR_REWRITE_CONFIG` | 指定自定义静态数据源 `config.json` 路径 |
| `TOKENPULSE_PRICING` | `DORAMONITOR_REWRITE_PRICING` | 指定自定义 `pricing.json` 路径 |
| `TOKENPULSE_CURSOR_CACHE` | `DORAMONITOR_REWRITE_CURSOR_CACHE` | 指定 Cursor 云端用量缓存路径 |
| `TOKENPULSE_INCLUDE_WSL` | `DORAMONITOR_REWRITE_INCLUDE_WSL` | 设为真值（`1`/`true`/`yes`/`on`）强制启用 WSL 扫描 |
| — | `DORAMONITOR_REWRITE_LEGACY_DB` | 指向旧版 SQLite 数据库并以**只读模式**启动（写接口返回 `403 read_only`） |

### 3.2 各 AI 编程工具数据目录覆盖

各工具支持上游标准环境变量，也支持 `DORAMONITOR_REWRITE_<TOOL>_HOME` 测试/隔离覆盖：

各工具优先读取 `DORAMONITOR_REWRITE_<TOOL>_HOME` 覆盖变量，其次读取上游标准变量，最后使用默认目录；`config.json` 的 `sources` 字段亦可按工具覆盖：

| 覆盖变量 / 上游变量 | 工具 | 默认路径 |
| --- | --- | --- |
| `DORAMONITOR_REWRITE_KIMI_HOME` / `KIMI_CODE_HOME` | Kimi Code | `~/.kimi-code` |
| `DORAMONITOR_REWRITE_ZCODE_HOME` / `ZCODE_HOME` | ZCode | `~/.zcode` |
| `DORAMONITOR_REWRITE_CODEX_HOME` / `CODEX_HOME` | Codex | `~/.codex` |
| `DORAMONITOR_REWRITE_CLAUDE_HOME` / `CLAUDE_CONFIG_DIR` | Claude Code | `~/.claude` |
| `DORAMONITOR_REWRITE_DSH_HOME` / `DSH_HOME` | dsh | `~/.dsh` |
| `DORAMONITOR_REWRITE_ANTIGRAVITY_HOME` / `GEMINI_CLI_HOME` | Antigravity | `~/.gemini/antigravity`、`~/.gemini/antigravity-cli` 与 `~/.orca/agy-sessions`；显式设置 `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` 时仅扫描所指定的目录 |
| `DORAMONITOR_REWRITE_OMP_HOME` / `PI_CODING_AGENT_DIR` | Oh My Pi | `<PI_CONFIG_DIR 或 ~/.omp>/agent`，不存在 `sessions/` 时依次回退 `$XDG_DATA_HOME/omp` 与 `~/.pi/agent` |
| `DORAMONITOR_REWRITE_GROK_HOME` / `GROK_HOME` | Cursor | `~/.grok` |

`config.json`（`TOKENPULSE_CONFIG` 指定或数据目录下）可包含 `dataDir`、`pricingFile`、`cursorCache`、`sources`（工具 ID 到目录的映射）与 `includeWsl`，未知字段视为配置错误；路径以 `~` 开头时相对用户主目录展开。

## 4. `models.dev` 参考价目目录

在「设置 → 模型定价」（`/settings?section=prices`）内置 `models.dev` 价格目录检索：

- **三级回退目录**：支持在线刷新 → 本地缓存 → 内置快照的 `models.dev` 价目表，可按模型或提供商检索美元参考价并一键导入自定义价格覆盖表。

## 5. Kimi Code `config.toml` 代管

通过 `/api/kimi-config*` 接口以格式保留方式（`toml_edit`）编辑本机 Kimi 根目录下的 `config.toml`：

- **仅改写以下片段**：`[providers.*]`、`[models.*]`、`default_model` 与 `secondary_model`；注释、`[hooks]`、`[permissions]` 及未知字段原样保留。
- **接口**：`GET /api/kimi-config`（视图）、`POST /api/kimi-config/provider`、`/provider/delete`、`/model`、`/model/delete`、`/defaults`，以及目录接口 `GET /api/kimi-config/catalog`、`/catalog/prices`、`POST /api/kimi-config/catalog/refresh`。
- **脱敏**：读取视图只返回 `hasApiKey` 与 `env` 键名，从不返回明文 `api_key` 或 `env` 值。
- **写入保护**：删除 Provider 需携带 `confirm: true`；写入前将原文件备份至 `<数据目录>/backups/kimi/<时间戳>_config.toml`，写入后重新解析校验，失败则回滚备份。以 `DORAMONITOR_REWRITE_LEGACY_DB` 只读模式启动时写接口返回 `403 read_only`。
- **提供商类型**：`kimi`、`anthropic`、`openai`、`openai_responses`、`google-genai`、`vertexai`。
- **目录缓存**：`models.dev` 目录缓存于 `<数据目录>/models-dev-catalog.json`，来源标记为 `models.dev`；无缓存时使用来源为 `builtin-fallback` 的内置快照。

桌面端的开机自启不使用数据目录，而是直接写入系统位置：Windows 为注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `TokenPulse` 值，macOS 为 `~/Library/LaunchAgents/io.tokenpulse.app.plist`，Linux 为 `~/.config/autostart/tokenpulse.desktop`。
