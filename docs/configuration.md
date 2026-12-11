# 配置与设置

TokenPulse 的配置分为三类：**自身配置目录**（默认 `~/.doramonitor-rewrite/`）、**环境变量**，以及代为管理的 **Kimi Code `config.toml`**。全部设置在 `/settings` 五分区界面中修改后即时生效，无需重启服务。

## 1. 数据目录与核心配置文件（`~/.doramonitor-rewrite/`）

可通过 `DORAMONITOR_REWRITE_DATA_DIR` 覆盖数据根目录。目录内所有配置文件均采用原子写（临时文件 + rename），读盘失败时安全回退默认值：

| 文件 / 目录 | 用途 | 对应 API / 界面分区 |
| --- | --- | --- |
| `usage.sqlite3` | SQLite WAL 增量账本（全历史逐笔请求与索引） | 自动维护 |
| `app-settings.json` | 币种/汇率、同步配置（含 `sync.privacy`）、RemoteNode 与对端、CC Switch 桥接、版本检查开关 | `PUT /api/settings/app`、`/api/sync/settings`、`/api/remote-node/*`、`/api/ccswitch/settings` |
| `config.json` | 本机各工具自定义扫描根目录与 WSL 扫描开关（可用 `DORAMONITOR_REWRITE_CONFIG` 覆盖） | `PUT /api/settings/wsl` |
| `pricing.json` | 自定义价格覆盖（`customPrices`）与模型显示别名（`modelAliases`）（可用 `DORAMONITOR_REWRITE_PRICING` 覆盖） | `PUT /api/settings/pricing` |
| `ui-settings.json` | 工具显示开关（`hiddenTools`）、额度卡片显隐（`hiddenQuotaCards`）、图表偏好 | `PUT /api/settings/ui` |
| `workspace-aliases.json` | 仅本机生效的工作区自定义显示别名 | `PUT /api/workspace-aliases` |
| `device-id` | 本机随机安装 ID（自动兼容读取历史 `~/.doramonitor/device-id`，**切勿在多机或 Windows/WSL 间复制**） | 自动生成 |
| `runtime-state.json` | 当前运行中服务的 PID、端口与回环 URL | `tokenpulse status` / `stop` |
| `sync.state` | 最近同步尝试时间、最近成功时间、上传/下载结果与错误 | `GET /api/sync` |
| `remote-cache/` | 已拉取的对端设备摘要缓存（普通看板请求只读此缓存） | 多设备合并视图 |
| `quota/` | 官方额度样本、测算缓存与完整历史 | `/quota` |
| `backups/` | 修改 MCP / Skills / Kimi 配置前自动保存的回滚备份 | 自动维护 |

## 2. 核心配置项说明

### 2.1 常规、币种与价格

- **`currency`**：`"CNY"`（默认）或 `"USD"`；切换币种自动同步保存到 `app-settings.json`，Web 页面、托盘提示与 `tokenpulse status` 保持一致。
- **`fxRate`**：USD → CNY 汇率（默认 `6.67`，合法范围 `(0, 100000)`）。修改后立即重算全部历史美元模型费用。
- **`customPrices`**：每条包含 `{ model, currency, input, cacheHit, output, label? }`：
  - 大小写不敏感，先精确匹配再最长子串匹配；
  - 留空的分项自动沿用对应官方价目行（例如只改输入价时，缓存命中与峰谷规则仍按官方价计算）；
  - 三项价格全为空的条目会被校验拒绝/忽略，禁止负值与重复模型键。
- **`modelAliases`**：自定义模型展示名映射（`rawModel -> displayName`），可在「设置 → 价格与汇率」中直接增删改查。

### 2.2 工具显示与 WSL 探测

- **`hiddenTools`**：格式为 `local:<toolId>` 或 `<peerDevice>:<toolId>`（如 `wsl:codex`）。
  - **仅影响 UI 与用量查询过滤，不停止后台采集或同步**；
  - 在多设备合并视图下按 `(device, tool)` 精细过滤，隐藏 `wsl:codex` 不会隐藏本机 Codex。
- **WSL2 扫描设置**（仅 Windows）：在「设置 → 工具与 WSL」中可查看本机探测到的 WSL 发行版、可达性状态及「已由对端覆盖」徽标；开启或关闭后后端会安全重载文件系统监听线程。若 WSL 端已独立部署 TokenPulse 并启用多设备同步，建议关闭重复直扫以避免重复计数。

### 2.3 多设备同步与隐私分级（`sync`）

- **`backend`**：`"local"`（本地/挂载共享目录）、`"ssh"`（SSH/SCP 免密）或 `"webdav"`（HTTP Basic Auth）。
- **`deviceName`**：设备唯一标识，留空默认取主机名；不同安装（含同机 Windows 与 WSL）必须使用不同设备名。
- **`syncIntervalSec`**：后台自动同步周期（默认 `300` 秒）。
- **`sync.privacy`**：提供 **标准（`standard`）/ 严格隐私（`strict`）/ 自定义（`custom`）** 三种模式：
  - `strict` 预设会强制关闭 `shareRequestDetails`、`shareToolPaths`、`shareConfigManifest` 与 `advertiseSessionNode`；
  - `custom` 模式下可逐项独立开关上述 7 个维度（含工作区模式 `auto` 加密 / `hashed` 哈希 / `none` 不记录）。
- **`sessionNode` & `sessionPeers`**：跨端实时互访（RemoteNode）独立监听端口（如 `3849`）、`allowRemoteRead` 开关、256-bit 访问令牌与已配对对端列表。详见 [多设备同步](./sync.md)。

### 2.4 CC Switch 桥接（`ccswitch`）

- **`enabled`**：默认 `false`；开启后自动把对端同步用量按时间水位线幂等写入 `cc-switch.db`。
- **`dbPath`**：自定义 `cc-switch.db` 路径（留空自动探测默认位置）。
- **`intervalSec`**：独立检查周期，合法范围 **`30..=86400` 秒**（默认 `60` 秒）。
- **`includeLocal`** / **`allowCoexist`**：控制是否包含本机记录以及是否允许与 `ccs-ssh-sync` 共存（默认启用时间水位线防重保护）。

## 3. 环境变量总表

### 3.1 TokenPulse 自身环境变量

| 环境变量 | 作用 |
| --- | --- |
| `DORAMONITOR_REWRITE_DATA_DIR` | 覆盖默认数据目录 `~/.doramonitor-rewrite` |
| `DORAMONITOR_REWRITE_CONFIG` | 指定自定义数据源 `config.json` 路径 |
| `DORAMONITOR_REWRITE_PRICING` | 指定自定义 `pricing.json` 路径 |
| `DORAMONITOR_REWRITE_CURSOR_CACHE` | 指定 Cursor 云端用量缓存路径 |
| `DORAMONITOR_REWRITE_INCLUDE_WSL` | 设为 `1`/`true` 强制启用 WSL 扫描 |
| `DORAMONITOR_REWRITE_LEGACY_DB` | 指向旧版 SQLite 数据库并以**只读模式**启动（所有写接口返回 `403 read_only`） |

### 3.2 各 AI 编程工具数据目录覆盖

| 环境变量 | 对应工具 | 默认路径 |
| --- | --- | --- |
| `KIMI_CODE_HOME` | Kimi Code | `~/.kimi-code` |
| `ZCODE_HOME` | ZCode | `~/.zcode` |
| `CODEX_HOME` | Codex | `~/.codex` |
| `CLAUDE_CONFIG_DIR` | Claude Code | `~/.claude` |
| `DSH_HOME` | dsh | `~/.dsh` |
| `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` | Antigravity | `~/.gemini/antigravity` / `~/.gemini/antigravity-cli` |
| `PI_CODING_AGENT_DIR` | Oh My Pi | `~/.omp/agent`（回退 `~/.pi/agent`） |
| `CURSOR_HOME` / `GROK_HOME` | Grok Build (Cursor) | `%APPDATA%\Cursor` / `~/.grok` |

## 4. Kimi Code `config.toml` 代管机制

在「设置 → Kimi 与桥接」（`/settings?section=integrations`）可直接管理 `~/.kimi-code/config.toml` 中的模型与服务商配置：

- **非破坏式编辑**：只更新 `[providers.*]`、`[models.*]`、`default_model`、`default_provider` 与 `[secondary_model]`，其余无关段原样保留；写入前自动备份并原子落盘。
- **掩码与清零**：接口永远返回 `hasApiKey` 布尔而非明文 `api_key`；编辑 Provider 时留空密码框保留原 Key，勾选「清除已有 API Key」才会移除。
- **内置/在线目录导入**：支持三级回退的 `models.dev` 目录（在线 → 本地缓存 → 内置快照）一键导入服务商与模型列表，也支持检索单模型参考价直接写入自定义价格表。
