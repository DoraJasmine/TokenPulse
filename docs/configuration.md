# 配置与设置

排查配置时，先确定**进程读了哪个文件**，再检查**保存的字段是否会覆盖启动值**。`config.json` 决定路径和 WSL 初始值；`app-settings.json` 保存应用偏好、凭据及多设备配置；`pricing.json` 单独保存计价规则。Kimi Code 的 `config.toml` 属于外部工具，不在这三者之内。

## 1. 在独立目录验证一次配置变更

以下示例适用于 Bash。先在当前目录保存一个 `config.json`，将 `codex` 改为实际的工具根目录；相对路径以**该文件所在目录**为基准。

```json
{
  "dataDir": "./state",
  "pricingFile": "./state/pricing.json",
  "cursorCache": "./state/cursor-usage.json",
  "sources": { "codex": "./fixtures/codex" },
  "includeWsl": false
}
```

在未设置其他路径覆盖变量的终端执行：

```bash
export TOKENPULSE_CONFIG="$PWD/config.json"
tokenpulse tools
tokenpulse web --port 0 --background
base=$(tokenpulse status | jq -er 'select(.running) | .url') || exit 1
curl -fsS "$base/api/settings" | jq '{dataDir,pricingFile,readOnly,includeWsl,sources}'
curl -fsS -X PUT "$base/api/settings/app" -H 'Content-Type: application/json' \
  -d '{"scanIntervalSec":60}' | jq '{reloaded,interval:.app.scanIntervalSec}'
curl -fsS "$base/api/usage/meta" | jq '{scannedAt,tools,devices}'
tokenpulse stop
```

示例依赖 `curl` 和 `jq`。`tools` 展示本机探测结果；`GET /api/settings` 展示运行中服务的路径快照、定价和脱敏后的 `app`；`GET /api/usage/meta` 展示采集状态。`reloaded` 只说明扫描配置是否发生变化，不代表已完成扫描。未指定的工具仍按常规规则读取，**独立数据目录不是文件访问沙箱**。调试结束后用 `unset TOKENPULSE_CONFIG` 恢复当前终端环境。

## 2. 启动时如何选择目录和文件

实现入口：[LocalServer::start](../crates/dm-server/src/lib.rs) → [Settings::load](../crates/dm-server/src/usage_paths.rs) → [Options::from_env](../crates/dm-server/src/usage.rs)。桌面端和 `web` 启动服务时执行此流程；独立 CLI 子命令在自己的进程环境中重新解析路径。改环境变量或 `config.json` 后，应重启目标服务，不能只刷新页面。

### 2.1 先定位 `config.json`，再解析其中的路径

1. 默认数据目录是 `~/.tokenpulse`。仅当新目录不存在、旧 `~/.doramonitor-rewrite` 存在，且未通过新旧环境变量指定数据目录或配置文件时，服务启动会尝试重命名旧目录。若未迁移且只有旧目录，默认解析仍可选中旧目录；两者同时存在则优先新目录，不合并。
2. 优先使用显式配置文件路径。否则在环境变量指定的数据目录下查找 `config.json`，再无目录覆盖才用默认目录。显式指定的文件必须可读；只有隐式路径的文件不存在时才按空配置处理。
3. 配置必须是 JSON 对象，只接受 `dataDir`、`pricingFile`、`cursorCache`、`sources`、`includeWsl`。`sources` 是工具 ID 到**单个路径字符串**的映射。未知字段、未知工具 ID、空路径或含 NUL 的路径会导致加载失败。路径校验先于应用覆盖值，不能靠环境变量绕过非法文件。
4. 文件内的相对路径按配置文件目录解析，环境变量中的相对路径沿用进程工作目录。两者都展开首个路径分量为 `~` 的路径。环境变量会去除首尾空白，空值视为未设置。确定最终 `dataDir` 后**不再去新目录重读配置**。

### 2.2 应用环境变量

除 WSL 开关外，以下路径均按表中从左到右的顺序取第一个有效值。`<数据目录>` 指最终 `dataDir`，不一定是 `config.json` 所在目录。

| 首选环境变量 | 兼容环境变量 | 文件字段 → 缺省值 |
| --- | --- | --- |
| `TOKENPULSE_CONFIG` | `DORAMONITOR_REWRITE_CONFIG` | 无 → 按上节查找 `config.json` |
| `TOKENPULSE_DATA_DIR` | `DORAMONITOR_REWRITE_DATA_DIR` | `dataDir` → 默认数据目录 |
| `TOKENPULSE_PRICING` | `DORAMONITOR_REWRITE_PRICING` | `pricingFile` → `<数据目录>/pricing.json` |
| `TOKENPULSE_CURSOR_CACHE` | `DORAMONITOR_REWRITE_CURSOR_CACHE` | `cursorCache` → `<数据目录>/cursor-usage.json`，附加到账本工具 ID `cursor` 的账号缓存路径 |
| `TOKENPULSE_INCLUDE_WSL` | `DORAMONITOR_REWRITE_INCLUDE_WSL` | 两个变量的真值与 `config.json.includeWsl` 做逻辑或，随后由应用设置覆盖，见下节 |

`DORAMONITOR_REWRITE_LEGACY_DB` 没有对应的新前缀别名。设为旧用量数据库路径后，服务通过只读读者打开旧库，不启动用量采集器；`GET /api/settings` 返回 `readOnly: true`，应用设置、定价和 Kimi 写接口返回 `403 read_only`。这不是整个进程的只读沙箱，也不会将离线 `tokenpulse usage` 或 `ccswitch` 重定向到旧库。

### 2.3 每种工具的根目录

用量采集按 **专用覆盖变量 → `sources[工具 ID]` → 原生探测** 解析。前两项命中即只使用指定根目录，跳过该工具的多目录探测和 WSL 追加。表中变量名来自 [SOURCES](../crates/dm-collect/src/source.rs)，不能把 `DORAMONITOR_REWRITE_` 机械替换为 `TOKENPULSE_`。

| 工具 ID | 专用覆盖变量 | 原生探测：上游变量或默认路径 |
| --- | --- | --- |
| `codex` | `DORAMONITOR_REWRITE_CODEX_HOME` | `CODEX_HOME` → `~/.codex` |
| `kimi-code` | `DORAMONITOR_REWRITE_KIMI_HOME` | `KIMI_CODE_HOME` → `~/.kimi-code` |
| `claude-code` | `DORAMONITOR_REWRITE_CLAUDE_HOME` | `CLAUDE_CONFIG_DIR` → `~/.claude` |
| `dsh` | `DORAMONITOR_REWRITE_DSH_HOME` | `DSH_HOME` → `~/.dsh` |
| `zcode` | `DORAMONITOR_REWRITE_ZCODE_HOME` | `ZCODE_HOME` → `~/.zcode` |
| `omp` | `DORAMONITOR_REWRITE_OMP_HOME` | `PI_CODING_AGENT_DIR` → `PI_CONFIG_DIR` 下的 `agent`，默认 `~/.omp/agent`；另有会话目录回退 |
| `cursor`（Grok Build） | `DORAMONITOR_REWRITE_GROK_HOME` | `GROK_HOME` → `~/.grok`；`cursorCache` 独立解析 |
| `antigravity` | `DORAMONITOR_REWRITE_ANTIGRAVITY_HOME` | 先看 `ANTIGRAVITY_HOME`、`ANTIGRAVITY_CLI_HOME`，否则按 `GEMINI_CLI_HOME` 或 `~/.gemini` 派生 |

- `omp` 主目录没有 `sessions/` 时，若 `$XDG_DATA_HOME/omp/sessions` 存在则改用 `$XDG_DATA_HOME/omp`。只有未设 `PI_CODING_AGENT_DIR` 时才继续尝试 `~/.pi/agent/sessions`；均未命中则保留主目录。
- Antigravity 的两个显式上游目录可同时生效，设置任一后只用已给出的目录。否则追加基目录下的 `antigravity`、`antigravity-cli` 和独立的 `~/.orca/agy-sessions`。不要把 `GEMINI_CLI_HOME` 直接设为其子目录。
- `KIMI_MODEL_NAME` 非空时，Kimi 解析器建立 `__kimi_env_model__` 别名；`KIMI_MODEL_ID` 非空时用作模型 ID，否则使用名称。这两个变量不改变扫描目录。

### 2.4 WSL：应用设置优先，按工具去重

`app-settings.json.includeWsl` 为明确的 `true` 或 `false` 时直接采用；未设置或为 `null` 时才采用启动层的逻辑或结果。环境变量真值为 `1`、`true`、`yes`、`on`，忽略大小写。因此一个 `0` 不能抵消其他位置的 `true`，但应用设置中的 `false` 可以。`PUT /api/settings/app` 省略该字段或传 `null` 不会清除已有布尔值。

- 仅 Windows 枚举发行版。`wslDistros` 默认为空数组，表示不按名称限制，指定时忽略大小写。扫描可读的 `root` 和 `home` 下的用户目录。`GET /api/wsl/distros` 返回 `supported`、`selectedDistros`、`distros` 等探测信息。
- `skipSyncedDistros` 默认 `true`。WSL 安装 ID 或同步设备名与对端摘要匹配后，只跳过对端已覆盖的工具，不是一律排除整台发行版。安装 ID 依次取用户目录下 `.tokenpulse/device-id`、`.doramonitor-rewrite/device-id`、`.doramonitor/device-id`；无有效 ID 时按发行版名和用户路径生成标识后缀。
- `ANTIGRAVITY_INCLUDE_WSL`、`GROK_INCLUDE_WSL` 只参与各自原生分支的条件判断。全局关闭时没有可遍历的 WSL 目录，不能单靠这两个变量启用扫描。
- `PUT /api/settings/wsl` 必须提供 `includeWsl`，可带 `wslDistros`、`skipSyncedDistros`。这些参数或 `scanIntervalSec` 变化时，服务重算根目录并通知采集工作线程；用返回值 `sources` 和后续 `scannedAt` 分别确认配置与采集进度。

## 3. 运行时设置：区分局部修改与整体替换

[AppSettings](../crates/dm-server/src/app_settings.rs) 在读入和保存时规范化字段。`app-settings.json` 不存在时尝试读取旧 `ui-settings.json` 的 `hiddenTools`、`workspaceAliases`，否则使用默认值；读取本身不会完成迁移。保存时在进程内串行执行读、改、写，用同目录临时文件替换原文件。

文件损坏时，加载函数返回错误，但启动和 `GET /api/settings` 等调用处可能回退到默认值；正常写入流程则先读取原文件，失败不会直接覆盖。**看到默认值不证明文件有效。** `app` 是脱敏视图，不是可原样写回的磁盘对象，尤其不能用 `has…` 字段恢复密钥。

### 3.1 通用、显示和额度

`PUT /api/settings/app` 仅修改支持且提供的字段。数组和映射按字段整体替换，不自动合并条目。`PUT /api/settings/ui` 同时保存 `hiddenTools` 与 `workspaceAliases`，省略的字段按空集合处理。只改一个字段时优先用前者。

| 字段 | 缺省值与写入语义 |
| --- | --- |
| `currency` | 默认 `CNY`。忽略大小写匹配 `USD`，其余归一为 `CNY`。这是显示币种，不是价格行币种 |
| `scanIntervalSec` | 默认 300 秒，限制到 15–3600 秒；用于文件监听之外的定期巡检 |
| `hiddenTools` | 默认 `[]`。本机用工具 ID，指定设备用 `<设备 ID>:<工具 ID>`，从最后一个冒号拆分。清除未知工具、去重；控制默认查询过滤，不停采集 |
| `workspaceAliases` | 默认 `{}`。原工作区键到显示名的映射；键和值去除首尾空白，删除空项，不改写原始工作区键 |
| `hiddenDevices` | 默认 `[]`，排除空串、`local`、`all`。不属于应用补丁；用 `PATCH /api/remote-node/peer-state` 提交 `device` 和 `visible`。隐藏与 `enabled` 停用连接不同 |
| `hiddenQuotaCards`、`hiddenHistoricalQuotaCards` | 默认 `[]`，分别控制账号隐藏和历史卡片关闭；额度库按 `<provider>::<canonicalKey>` 同步标记。沿用界面提供的完整标识，不用显示名拼接。omp 记录到的账号同样按账号标识隐藏 |
| `hiddenQuotaTools` | 默认 `[]`，值为提供方 ID，例如 `openai`、`kimi`、`antigravity`、`zhipu`、`deepseek`、`aliyun`、`google`。只控制显示：`GET /api/quota` 和 `GET /api/quota/consumption` 不再返回这些提供方，采样、额度库与跨设备共享不受影响。保存时丢弃未注册的 ID；数组按字段整体替换 |
| `codexQuotaOauth`、`enableAgyCliQuota` | 默认均为 `false`；分别控制 Codex 额度查询的 OAuth 选项和额外的 Antigravity CLI 额度探测 |

**Kimi 额度凭据**与编辑 Kimi `config.toml` 的提供商密钥是两套配置：

- `kimiApiKey` 非空时更新默认凭据，空串不清除；`clearKimiApiKey: true` 优先清除。读取应用设置只返回 `hasKimiApiKey`。
- 磁盘上的 `kimiQuotaAccounts` 是以账号键索引的对象，值含 `label`、`apiKey`。读取接口返回带 `accountKey`、`label`、`hasApiKey` 的数组。更新单个账号用 **`kimiQuotaAccount`**（单数），提供 `accountKey`、`label`，可选 `apiKey`；删除用 `removeKimiQuotaAccount` 传账号键。
- 键限 1–64 个 ASCII 字符，以小写字母或数字开头，其余只允许小写字母、数字、`.`、`_`、`-`，禁用 `default`；不合规返回 `400 invalid_quota_account`。标签去空白后为空则用账号键，最多保留 80 个字符。空密钥不会覆盖已有值；没有密钥的附加账号不参与额度查询。

**阿里云百炼余额凭据**（`aliyunQuota`）：

- 磁盘上的 `aliyunQuota` 含 `label`、`accessKeyId`、`accessKeySecret`；请使用只读 RAM 子用户密钥（系统策略 `AliyunBSSReadOnlyAccess`，或最小策略 `bss:DescribeAcccount` 与 `bss:DescribeCoupons`）。
- 读取接口仅返回脱敏视图 `{ configured, label, accessKeyIdMasked, hasAccessKeySecret }`，绝不回传明文 Secret。提交 `aliyunQuota` 时省略或传空串的字段会保留已有值；`clearAliyunQuota: true` 优先清空全部阿里云凭据。未配置时 `/quota` 不生成占位卡片。

### 3.2 定价与模型显示名

`PUT /api/settings/pricing` **替换整个定价对象**。先从 `GET /api/settings` 取 `fxRate`、`customPrices`、`modelAliases` 三项，修改目标值再一起提交；不要把整个设置响应传回。保存前的校验见 [save_pricing](../crates/dm-server/src/usage_query.rs)，查询计价见 [pricing.rs](../crates/dm-core/src/pricing.rs)。

| 字段 | 校验和匹配规则 |
| --- | --- |
| `fxRate` | 每美元折合人民币数。文件缺失时有效值为 `6.67`；写入必须提供有限数且 `0 < fxRate ≤ 1000`，否则 `invalid_fx_rate` |
| `customPrices[].model` | 不得全为空白，否则 `invalid_custom_price`。按候选键优先级精确匹配（原始名 → 已解析键 → 规范键 → 显式规范身份/目录 ID → 安全修饰词剥离键），不做任意子串包含匹配，详见[计价体系](./pricing.md) |
| `customPrices[].currency` | 校验接受空串、`USD`、`CNY`（忽略大小写），其他值报 `invalid_currency`。计价分支忽略大小写将 `USD` 按汇率折算为 CNY |
| `input`、`output`、`cacheHit`、`cacheWrite`、`cacheWriteLong` | 每百万 Token 单价。省略或 `null` 沿用相应基准价，`0` 表示免费；负数不允许保存，报 `invalid_rate` |
| `modelAliases` | 按记录中的模型名精确查找显示别名；不改变模型 ID 或定价匹配规则 |

价格在查询时计算。写入成功会使查询缓存失效，复查历史费用时应使用相同的时间、设备和模型筛选条件。`models.dev` 仅提供可检索的参考目录，刷新目录不等于保存了自定义价格。

### 3.3 目录同步与 RemoteNode

以下字段位于磁盘上的 `sync` 对象中，但使用不同接口修改。目录同步保存逻辑见 [sync/mod.rs](../crates/dm-server/src/sync/mod.rs)，节点设置见 [remote_node.rs](../crates/dm-server/src/remote_node.rs)。

| 字段 | 默认值与约束 |
| --- | --- |
| `enabled`、`backend` | `false`、`local`。`PUT /api/sync/settings` 只接受 `local`、`ssh`、`webdav`；任务进行中拒绝保存并返回 `409 sync_busy` |
| `deviceName` | 默认取 `COMPUTERNAME` 或 `HOSTNAME`，缺失时回退 `local`。启用同步时须为非空、最多 80 字节、无控制字符且不是 `local` 或 `all`（忽略大小写）的名称。不同安装使用不同名称，避免 `duplicate_device_name` |
| `syncIntervalSec` | 默认 300 秒，限制到 60–86400 秒 |
| `local.path` | 默认空；启用本地后端须为绝对路径，不按 `config.json` 的规则展开 `~` |
| `webdav.url`、`username`、`password` | 默认空。非空 URL 即使在其他后端下也会校验：仅 HTTP(S)，须有主机，不含内嵌凭据、查询串或片段 |
| `ssh.host`、`port`、`user`、`identityFile`、`remotePath` | 默认端口 `22`，远端路径 `~/ai-usage-monitor`。启用 SSH 时主机不得为空、端口不得为 0 |
| `workspaceSecret` | 默认空；`auto` 下非空口令用于派生工作区名称加密密钥。读取设置仅见 `hasWorkspaceSecret` |
| `remotePollIntervalSec` | 默认 15 秒，通过 `POST /api/remote-node/config` 设置，限制到 5–3600 秒；从 `GET /api/remote-node` 核对，不是目录同步周期 |
| `sessionNode` | `enabled`、`allowRemoteRead` 均默认 `false`，`bindHost` 默认 `127.0.0.1`，`port` 默认 `0`（自动分配），另有 `advertiseUrl` 和 `token`。向节点配置接口直接提交字段，不套 `sessionNode`；绑定地址须为 IP 字面量 |
| `sessionPeers[]` | 默认 `[]`，经 `PUT /api/remote-node/peers` 管理。每项含 `device`、`baseUrl`、`token`、`enabled`（默认 `true`），可选 `sshTunnel`、`sshTarget`。存在 `sshTunnel` 表示走隧道；SSH 配置含 `host`、`port`（22）、`user`、`identityFile`、`remotePort`（3849） |

`PUT /api/sync/settings` 需要同时提供 `enabled`、`backend`、`deviceName`、`syncIntervalSec`、`privacy`、`local`、`webdav`、`ssh`，其中 `webdav` 至少包含 `url` 和 `username`。省略或传空 `workspaceSecret`、`webdav.password` 会保留原值；显式清除分别用 `clearWorkspaceSecret: true`、`webdav.clearPassword: true`。应用设置视图用 `hasPassword`、`hasToken` 表示凭据是否存在，不能当作凭据本身。

**目录同步的 `privacy`**：`preset` 默认 `standard`，可选 `strict`、`custom`。`shareUsage`、`shareRequestDetails`、`shareToolPaths`、`shareQuotas` 默认开启，`shareConfigManifest`、`advertiseSessionNode` 默认关闭。`workspaceMode` 默认 `auto`，也可用 `hashed` 或 `none`。工具根路径只在 `shareToolPaths` 开启且模式为 `auto` 时导出。`strict` 强制关闭请求明细、工具路径、额度、扩展清单和节点广播；工作区模式除 `none` 外改为 `hashed`，不强制关闭 `shareUsage`。

**不能把上述选项当成远程访问控制。** `build_remote_summary` 为 RemoteNode 单独开启用量、请求明细和额度，将 `none` 改为 `auto`；`auto` 下若节点令牌非空则改用令牌作为工作区口令。限制对端访问应检查节点开关、读取授权、监听范围和令牌，详见[同步与远程节点](./sync.md)及[隐私与安全](./privacy.md)。

### 3.4 CC Switch 桥接

`PUT /api/ccswitch/settings` 修改 `ccswitch`。`enabled` 默认 `false`；`dbPath` 为空时使用 `~/.cc-switch/cc-switch.db`；`intervalSec` 默认 300 秒，限制到 30–86400 秒。`includeLocal` 默认 `false`，`allowCoexist` 默认 `true`。允许共存仍会按工具跳过不晚于 `remote_sync` 水位线的记录。离线 CLI 的路径和布尔参数不完全沿用后台设置，操作前见 [CLI 桥接说明](./cli.md)。

## 4. Kimi Code 配置和参考目录

`GET /api/kimi-config` 的 `configPath` 是实际编辑目标。服务选取首个不以 `\\wsl.localhost\` 或 `\\wsl$\` 开头的 Kimi 根目录，找不到才回退到 `~/.kimi/config.toml`。不要把此回退路径与默认采集目录 `~/.kimi-code` 混淆。提供商视图只列出 `hasApiKey` 和 `envKeys`，不返回 `api_key` 或环境变量值。

- `POST /api/kimi-config/provider` 与 `POST /api/kimi-config/model` 编辑 `[providers.*]`、`[models.*]`。提供商类型为 `kimi`、`anthropic`、`openai`、`openai_responses`、`google-genai`、`vertexai`。删除使用对应路径追加 `/delete`，两者都要求 `confirm: true`。
- `POST /api/kimi-config/defaults` 的 `defaultModel` 对应 `default_model`，`secondaryModel` 对应 `secondary_model.model`；省略保留原值，空串删除对应配置项。删除提供商或模型后应检查引用它的模型及默认项，不能假定级联修改。
- [kimi_config.rs](../crates/dm-server/src/kimi_config.rs) 用 `toml_edit` 局部修改，保留未涉及的配置和注释。已有文件写入前备份到 `<数据目录>/backups/kimi/<时间戳>_config.toml`，临时文件替换后重新解析；校验失败时尝试从备份恢复。备份可能包含原始凭据，不要随日志提交。
- `GET /api/kimi-config/catalog` 和 `/api/kimi-config/catalog/prices` 用于检索目录；`POST /api/kimi-config/catalog/refresh` 请求 `https://models.dev/api.json`，超时 15 秒，大小上限 16 MiB。读取时优先使用 `models-dev-catalog.json`，不可用时使用 `builtin-fallback` 内置目录。

## 5. 数据目录中的其他文件

| 文件或目录 | 用途与维护边界 |
| --- | --- |
| `usage.sqlite3`、`usage.lock` | 用量账本、会话索引及关联；写入者持有独占文件锁。判断冲突看持锁进程，不看锁文件是否存在 |
| `quota.sqlite3` | 额度账号、采样及历史导入状态。旧 `quota-accounts/<provider>/*.json`、`quota-estimator/samples.jsonl` 等是[一次性迁移输入](../crates/dm-server/src/quota/legacy.rs)，不是当前历史账号的写入目标 |
| `device-id`、`ws-salt` | 本机安装标识和工作区索引盐；不同设备、Windows 与 WSL 不应共用安装标识 |
| `server.json`、`status.cache`、`window-state.json` | 服务 PID、端口、URL 和启动时间；CLI 单行状态缓存；桌面位置、尺寸与最大化状态 |
| `sync.state`、`remote-cache/` | 目录同步检查点；`peers-v7.json` 保存目录同步缓存，`remote-peers-v7.json` 保存节点摘要缓存 |
| `peer-manifests.json`、`peer-quotas-cache.json` | 对端扩展清单和对端额度缓存 |
| `extensions-cache.json`、`remote-sessions-cache.json` | 扩展清单和远程会话缓存 |
| `cc-switch-bridge-state.db` | 本机桥接记录和元数据，不是目标 `cc-switch.db` |
| `backups/extensions/`、`backups/kimi/`、`updates/` | 外部配置备份及更新安装包；Windows 软件内更新日志为 `updates/last-update.log` |

桌面开机自启可通过桌面端「设置 → 外观与启动」或系统托盘菜单切换（二者实时双向同步），写入系统位置且不随 `dataDir` 切换：Windows 使用 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的 `TokenPulse` 值；Linux 使用 `$XDG_CONFIG_HOME/autostart/tokenpulse.desktop`，未设置时回退 `~/.config/autostart/tokenpulse.desktop`；macOS 使用 `~/Library/LaunchAgents/io.tokenpulse.app.plist`。

## 6. 按症状定位

| 症状 | 检查点 → 处置 |
| --- | --- |
| `could not read rewrite config` / `invalid rewrite config` | 查错误给出的实际路径和行列；确认显式配置存在、字段使用 camelCase、工具键为表中 ID，Windows 路径中的反斜杠按 JSON 规则转义 |
| 改了根目录却仍扫描旧位置 | 先比对 `tools` 与 `GET /api/settings.sources` 对应的数据；检查进程环境、工具专用变量和 `sources`，重启拥有写锁的实例。根目录存在不代表有可解析记录 |
| 开启 WSL 后无数据或重复计数 | 依次核对 `includeWsl` 生效值、`GET /api/wsl/distros` 的可读目录和覆盖工具、已选发行版、专用路径覆盖，以及设备 ID 与同步名是否误用同一值 |
| 页面回到默认值，保存报 `500 usage_unavailable` | 前台查看 `invalid app settings file`、`invalid pricing settings` 或 I/O 错误。先备份并修复对应 JSON 或目录权限，不要直接删库。应用保存后还会同步额度隐藏标记，失败时也应先重新读取实际值 |
| `421` / `403 forbidden_origin` / `403 read_only` | 分别核对请求的 `127.0.0.1` 与实际端口、写请求的 `Origin`、旧库环境变量。使用服务输出的 URL；修改旧库模式后重启 |
| Kimi 保存返回 `400 confirmation_required`、`422 parse_failed` 或 `500 io_error` | 分别核对删除确认、实际 `configPath` 的 TOML 语法、原目录与备份目录的读写权限；若替换后校验失败，核对原文件与最近备份再恢复 |

其余请求结构和错误返回见 [API 参考](./api.md)。
