# 配置与设置

TokenPulse 的配置分为三类：**自身配置目录**（默认 `~/.tokenpulse/`）、**环境变量**，以及代为管理的 **Kimi Code `config.toml`**。全部设置在 `/settings` 六分区界面中修改后即时生效，无需重启服务。

## 1. 数据目录与核心配置文件（`~/.tokenpulse/`）

默认数据根目录为 **`~/.tokenpulse/`**（若启动时检测到历史 `~/.doramonitor-rewrite/` 会自动无损原子迁移），可通过环境变量 `TOKENPULSE_DATA_DIR`（兼容旧 `DORAMONITOR_REWRITE_DATA_DIR`）覆盖。所有配置文件均采用原子写（临时文件 + rename），读盘失败时安全回退默认值：

| 文件 / 目录 | 用途 | 对应 API / 界面分区 |
| --- | --- | --- |
| `usage.sqlite3` | SQLite WAL 增量账本（全历史逐笔请求与索引） | 自动维护 |
| `app-settings.json` | 统一应用配置：币种、兜底巡检间隔、WSL 扫描开关、`hiddenTools`、`hiddenQuotaCards`、`quotaEstimationSources`、`workspaceAliases`、Kimi/Codex 额度凭证、目录同步与 `sync.privacy`、RemoteNode 与 `sessionPeers`、CC Switch 桥接 | `/settings` 各分区 |
| `pricing.json` | 参考汇率（`fxRate`）、自定义价格覆盖（`customPrices`）与模型显示别名（`modelAliases`），可用 `TOKENPULSE_PRICING` 覆盖 | `PUT /api/settings/pricing` |
| `config.json` | 可选静态路径配置（自定义各工具扫描根目录），可用 `TOKENPULSE_CONFIG` 覆盖 | 手动编辑 |
| `device-id` | 本机随机安装 ID（自动兼容读取历史 `~/.doramonitor/device-id`，**切勿在多机或 Windows/WSL 间复制**） | 自动生成 |
| `server.json` | 当前运行中服务的 PID、端口与回环 URL | `tokenpulse status` / `stop` |
| `window-state.json` | 桌面客户端上次关闭时的窗口位置与尺寸记忆 | Tauri 桌面端自动维护 |
| `sync.state` | 目录同步最近尝试/成功时间与错误状态 | `GET /api/sync` |
| `remote-cache/` | 对端设备摘要本地缓存：`remote-peers-v7.json`（RemoteNode 实时拉取）与 `peers-v7.json`（目录同步），互不覆盖 | 多设备合并视图 |
| `quota-estimator/` | 官方额度采样（`samples.jsonl`）与测算历史（`history.jsonl`） | `/quota` |
| `updates/` | 软件内更新与 SSH 远程部署的已下载安装包缓存（含 SHA-256 校验与日志） | 自动更新 / 远程部署 |
| `cc-switch-bridge-state.db` | CC Switch 桥接侧车水位线账本 | `/settings?section=integrations` |
| `models-dev-catalog.json` | `models.dev` 模型与价目目录本地缓存 | 模型定价 / Kimi 配置 |
| `backups/` | 修改 MCP / Skills / Kimi 配置前自动保存的回滚备份 | 自动维护 |

> 历史遗留的 `ui-settings.json` 仅在首次读取时自动迁移进 `app-settings.json`，不再单独写盘。

## 2. 核心配置项说明

### 2.1 通用、币种与模型定价

- **`currency`**：`"CNY"`（默认）或 `"USD"`；切换币种自动同步保存到 `app-settings.json`，桌面端、托盘与 `tokenpulse status` 保持一致。
- **`scanIntervalSec`**：兜底全量巡检间隔，范围 `15..=3600` 秒（默认 `300` 秒；日常依赖文件系统监听实时增量采集）。
- **`fxRate`**：USD → CNY 汇率（默认 `6.67`，保存在 `pricing.json`）。修改后立即重算全部历史美元模型费用。
- **`customPrices`**：每条包含 `{ model, currency, input, output, cacheHit, cacheWrite, cacheWriteLong }`：
  - 大小写不敏感，先精确匹配再最长子串匹配；
  - 留空的分项自动沿用对应官方价目行；禁止负值与重复模型键。
- **`modelAliases`**：自定义模型展示名映射（`rawModel -> displayName`），在「设置 → 模型定价」中直接增删改查。

### 2.2 工具显示与 WSL 探测

- **`hiddenTools`**：格式为 `local:<toolId>` 或 `<peerDevice>:<toolId>`（如 `wsl:codex`）。**仅影响 UI 与查询过滤，不停止后台采集或同步**。
- **WSL2 扫描设置**（仅 Windows）：在「设置 → 工具与数据源」中探测 WSL2 发行版并热切换开关（持久化在 `app-settings.json`）；若 WSL2 端已通过 RemoteNode 接入，建议开启 `skipSyncedDistros`（默认开启）自动跳过已被对端覆盖的发行版以防重复计数。

### 2.3 多设备、RemoteNode 与隐私分级（`sync`）

- **`sessionNode` & `sessionPeers`**：RemoteNode 只读节点配置及已配对远端列表（含 `sshTunnel` 内置加密隧道配置与 `sshTarget` 一键远程升级目标信息）。详见 [多设备同步与远程节点](./sync.md)。
- **`backend`**：目录同步可选 `"local"` / `"ssh"` / `"webdav"`；`syncIntervalSec` 默认 `300` 秒（范围 `60..=86400` 秒）。
- **`sync.privacy`**：支持 `standard` / `strict` / `custom` 三级预设，细粒度控制 `shareUsage`、`shareRequestDetails`、`workspaceMode`（`auto` / `hashed` / `none`）、`shareToolPaths`、`shareQuotas`、`shareConfigManifest` 与 `advertiseSessionNode`。

### 2.4 CC Switch 桥接（`ccswitch`）

- **`enabled`**：默认 `false`；开启后按时间水位线幂等写入 `cc-switch.db`。
- **`dbPath`**：自定义 `cc-switch.db` 路径（留空自动探测默认位置）。
- **`intervalSec`**：后台检查周期，合法范围 **`30..=86400` 秒**（默认 **`300` 秒**）。
- **`includeLocal`** / **`allowCoexist`**：控制是否包含本机记录以及是否与 `ccs-ssh-sync` 水位线共存。

## 3. 环境变量总表

### 3.1 TokenPulse 自身环境变量

优先使用 `TOKENPULSE_*` 前缀，同时向下兼容历史 `DORAMONITOR_REWRITE_*` 别名：

| 环境变量（首选） | 兼容旧别名 | 作用 |
| --- | --- | --- |
| `TOKENPULSE_DATA_DIR` | `DORAMONITOR_REWRITE_DATA_DIR` | 覆盖默认数据目录 `~/.tokenpulse` |
| `TOKENPULSE_CONFIG` | `DORAMONITOR_REWRITE_CONFIG` | 指定自定义静态数据源 `config.json` 路径 |
| `TOKENPULSE_PRICING` | `DORAMONITOR_REWRITE_PRICING` | 指定自定义 `pricing.json` 路径 |
| `TOKENPULSE_CURSOR_CACHE` | `DORAMONITOR_REWRITE_CURSOR_CACHE` | 指定 Cursor 云端用量缓存路径 |
| `TOKENPULSE_INCLUDE_WSL` | `DORAMONITOR_REWRITE_INCLUDE_WSL` | 设为 `1`/`true` 强制启用 WSL 扫描 |
| — | `DORAMONITOR_REWRITE_LEGACY_DB` | 指向旧版 SQLite 数据库并以**只读模式**启动（写接口返回 `403 read_only`） |

### 3.2 各 AI 编程工具数据目录覆盖

各工具支持上游标准环境变量，也支持 `DORAMONITOR_REWRITE_<TOOL>_HOME` 测试/隔离覆盖：

| 环境变量 | 对应工具 | 默认路径 |
| --- | --- | --- |
| `KIMI_CODE_HOME` / `DORAMONITOR_REWRITE_KIMI_CODE_HOME` | Kimi Code | `~/.kimi-code` |
| `ZCODE_HOME` / `DORAMONITOR_REWRITE_ZCODE_HOME` | ZCode | `~/.zcode` |
| `CODEX_HOME` / `DORAMONITOR_REWRITE_CODEX_HOME` | Codex | `~/.codex` |
| `CLAUDE_CONFIG_DIR` / `DORAMONITOR_REWRITE_CLAUDE_CODE_HOME` | Claude Code | `~/.claude` |
| `DSH_HOME` / `DORAMONITOR_REWRITE_DSH_HOME` | dsh | `~/.dsh` |
| `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` | Antigravity | `~/.gemini/antigravity` / `~/.gemini/antigravity-cli` |
| `PI_CODING_AGENT_DIR` / `DORAMONITOR_REWRITE_OMP_HOME` | Oh My Pi | `~/.omp/agent`（回退 `~/.pi/agent`） |
| `CURSOR_HOME` / `GROK_HOME` | Grok Build (Cursor) | `%APPDATA%\Cursor` / `~/.grok` |

## 4. Kimi Code `config.toml` 代管机制

在「设置 → Kimi 与 CC Switch」（`/settings?section=integrations`）可直接管理 `~/.kimi-code/config.toml`：

- **非破坏式编辑**：只更新 `[providers.*]`、`[models.*]`、`default_model`、`default_provider` 与 `[secondary_model]`，其余无关段原样保留；写入前自动备份并原子落盘。
- **掩码与清零**：接口永远返回 `hasApiKey` 布尔而非明文 `api_key`；编辑 Provider 时留空密码框保留原 Key，勾选「清除已有 API Key」才会移除。
- **三级回退目录**：支持在线 → 本地缓存 → 内置快照的 `models.dev` 目录一键导入服务商与模型列表，并可直接导入参考价目。
