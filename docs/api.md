# HTTP API 参考

TokenPulse 本地 HTTP 服务由 `crates/dm-server`（Axum）提供，默认监听 **`127.0.0.1:3847`**（`tokenpulse web --port` 可改；`0` 表示由系统分配空闲端口，桌面端即以 `0` 启动，实际地址记录在 `<数据目录>/server.json`）。所有 `/api/*` 端点统一返回 `application/json; charset=utf-8`（SSE `/api/events` 除外）并携带 `Cache-Control: no-store`。前端静态资源由 `rust-embed` 在编译期嵌入，`/`、`/usage`、`/quota`、`/sessions/…`、`/extensions`、`/settings` 及旧路径 `/mcp`、`/skills`、`/tools`、`/sync` 均返回 `index.html`。

## 安全与通用约定

- **仅回环访问**：`LocalServer::start_with` 固定绑定 `127.0.0.1`；`loopback_only` 中间件要求 `Host` 头与请求 URI authority 为 `127.0.0.1:<port>`（不接受 `localhost`），否则返回 `421 Misdirected Request`。
- **写请求 `Origin` 强校验**：`POST / PUT / PATCH / DELETE` 若携带 `Origin`，必须与本机回环源一致，否则返回 `403 { "error": "forbidden_origin" }`；无 `Origin` 的本地 CLI / 脚本可正常调用。
- **安全头**：所有响应注入 `Content-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`。
- **只读模式保护**：以旧库只读兼容模式（`DORAMONITOR_REWRITE_LEGACY_DB`，`is_legacy()`）启动时，写接口统一返回 `403 { "error": "read_only" }`；例外：`POST /api/admin/shutdown` 不校验，`POST /api/usage/refresh` 返回 `{ ok: true, queued: false }`。该模式下不启动采集 worker、额度采样、目录同步、CC Switch 与 RemoteNode 独立监听。
- **错误结构**：所有错误响应为 `{ "error": "<snake_case_code>" }`（部分附 `message`）。下文「Legacy」列：`Y` 表示只读模式下返回 `403 read_only`。
- **零明文密钥回传**：所有 `GET` 端点绝不返回密码、API Key 或 RemoteNode Token（改用 `hasPassword` / `hasApiKey` / `hasToken` 布尔位或掩码）。

---

## 1. 服务健康、软件内更新与实时事件

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/health` | `{ ok: true, mode: "single-process", pid }` | N |
| `GET /api/version-check` | 只读检查 GitHub Releases 最新版本；返回 `ok`、`currentVersion`、`latestVersion`、`hasUpdate`、`releaseUrl`、`releaseName`、`releaseNotes`、`publishedAt`、`canAutoUpdate`、`installStrategy`（`windows_nsis` / `linux_self_replace` / `deb_manual` / `manual`）、`assetName`、`assetSize`、`checkedAt`、`error`。始终 `200`，失败时 `ok: false` 并给出 `error` | N |
| `POST /api/update/start` | 启动异步下载 + 强制 SHA-256 校验 + 平台更新；`202` 返回 `UpdateJobState`；`409 update_already_running` | Y |
| `GET /api/update/status` | 轮询更新进度：`running`、`stage`（`idle` / `checking` / `downloading` / `verifying` / `installing` / `restarting` / `done` / `error`）、`targetVersion`、`assetName`、`downloadedBytes`、`totalBytes`、`percent`、`message`、`manualCommand`、`downloadedPath`、`error`、`updatedAt` | N |
| `POST /api/admin/shutdown` | 优雅关闭当前实例（`tokenpulse stop` 与桌面端接管后台服务时调用）；`{ ok: true, stopping: true }` | N |
| `GET /api/events` | SSE 事件流，25 秒 KeepAlive。事件与载荷：`hello { revision, at }`、`usage-updated { revision, at }`、`sync-progress { stage }`（`idle` / `queued` / `building` / `transferring` / `saving` / `cancelling`）、`sync-updated { revision, deviceStateChanged }`、`extensions-updated { kind: "mcp" | "skills" }` | N |

> 当前源码只发射以上 5 种事件；不存在 `quota-updated` 或 `settings-updated` 事件。额度快照与设置变更由前端在保存响应后直接重取。

---

## 2. 用量查询与采集

`UsageQuery`（`crates/dm-server/src/usage_query.rs`）为 `/api/usage/query` 与 `/api/usage/records` 共用的查询参数集，全部可选：

| 参数 | 说明 |
| --- | --- |
| `tool` | 逗号分隔的工具 id；`all` 表示不限 |
| `workspace`、`model`、`resolved` | 逗号分隔的工作区 / 原始模型名 / 归一化模型名 |
| `device` | 省略 = `local + wsl`；`all` = 本机 + WSL + 全部对端；也可写 `local`、`wsl:<distro>`、`peer:<device>` 逗号分隔 |
| `session`、`sessionScope` | 会话下钻（`sessionScope` 为 hex 编码） |
| `range` | 默认 `all`；可选 `all` / `24h` / `today` / `7d` / `14d` / `30d` / `90d` |
| `from`、`to` | 毫秒时间戳，区间 `[from, to)` |
| `start`、`end`、`day` | 时间字符串 / `YYYY-MM-DD` 单日 |
| `limit`、`offset`、`after` | 分页（主要用于 `/api/usage/records`）：`limit` 1–500（默认 50）；`after` 为稳定游标 `time:id`，多设备合并模式为 `m:<offset>`；`after` 与 `offset` 互斥 |
| `prev` | `1` / `true` 时计算对比周期（仅 `view=full` 生效） |
| `view` | 省略或 `full` = 完整聚合；`daily` = 日投影；其他值返回 `400 invalid_view` |

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/usage/meta` | 页面壳层元数据：`storeEnabled`、`readOnly`、`scannedAt`、`revision`、`fxRate`、`hiddenTools`、`sessions { total, byTool }`、`tools[] { id, tool, label, status, sessions }`、`devices[] { id, label, kind, available, coveredSources? }` | N |
| `GET /api/usage/query` | 多维用量聚合。**`view=daily`**（`SummaryView::Daily`）：只计算并返回热力图所需的 `daily[]`（`date` / `totalTokens` / `requests` / `costCny` / `inputOther` / `inputCacheRead` / `inputCacheCreation`），`tools`、`models`、`workspaces`、`dailyByTool`、`dailyByModel`、`toolEvents` 为空占位，响应含 `"view": "daily"`；该投影使用独立缓存键（`SummaryKey` 含 `view`），不与完整聚合相互覆盖。**完整模式**返回 `totals`、`daily`、`tools[]`、`models[]`、`workspaces[]`、`dailyByTool`、`dailyByModel`、`toolEvents { total, byName }`、`sessions { total, byTool, includesPeers }`、`coverage`、`trend`（含 `granularity` / `bucketMs` / `labels` / `bucketStarts` / `byTool` / `byModel`；`range=today` 另含 `begunHours`、`hourAverage`、`hourAverageCost`、`hourBaselineDays`）；子日窗（`today` / `24h` / 不超过 5 天）附 `peerHourlyLimited`；`range=today` / `24h` 附 `hourlyByTool`；`range=today` 附 `recentDaily`（近 7 日）；`prev=1` 时附 `previousTotals`、`compareMode`（`sameTime` / `period`）及 `sameTime` 下的 `compareUntil`（`HH:MM`）。错误：`400 invalid_range` / `invalid_date` / `invalid_bounds` / `invalid_session_scope` / `invalid_view`，`500 usage_unavailable` | N |
| `GET /api/usage/records` | 多设备逐笔请求分页查询（合并本机 SQLite 与已选对端近 7 天逐笔明细，行带 `device` 来源标注）。响应 `{ rows, total, limit, offset?, nextCursor }`。错误：`400 invalid_range` / `invalid_date` / `invalid_bounds` / `invalid_session_scope` / `conflicting_pagination` / `invalid_cursor`，`500 usage_unavailable` | N |
| `POST /api/usage/refresh` | 触发一次本机增量重扫并唤醒 RemoteNode 摘要拉取；`{ ok: true, queued: bool }`，完成后经 SSE `usage-updated` 广播 | N（只读时 `queued: false`） |

### 平均 TTFT

`GET /api/usage/query` 的 `totals`、`tools[]`、`models[]`、`daily[]` 和 `workspaces[]` 等对象共用 `Totals` 的以下可选字段（仅当有效样本数大于 0 时出现）。每个对象按自己的有效样本计算；缺失时客户端显示「—」。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `avgTtftMs` | `number` | 有效首字延迟总和除以 `ttftSampleCount`，四舍五入到整数毫秒 |
| `avgTtftApprox` | `boolean` | 全部有效样本均为日志估算时为 `true`，精确与估算样本混合时为 `false` |
| `ttftSampleCount` | `number` | 参与均值的[有效首字样本](./tools.md#首字延迟采样)数量，可能小于 `requests` |

---

## 3. 会话中心与 Kimi 会话写操作

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/sessions` | 本机工作区与会话列表。查询参数：`tool`（逗号分隔）、`workspace`、`archived: bool`、`q`、`sortBy`、`order`、`limit`（默认 50，夹取 1–2000）、`offset`。响应 `{ total, toolCounts, limit, offset, items[] }`，每项含 `tool`、`toolLabel`、`sessionId`、`sessionScope`、`kimiWorkspaceId`、`isLocal`、`device`、`deviceLabel`、`workspaceKey`、`workspaceName`、`title`、`createdAt`、`updatedAt`、`archived`、`requests`、Token 四分项、`cacheHitRate`、`costCny`、`primaryModel`、`parentSessionId`、`sessionOrigin`、`threadSource`、`hostLinked`、`hostOnly`、`hostSessionId`、`takeoverLinked`。**永不返回原始正文或 `lastPrompt`**。错误：`400 invalid_tool`、`500 usage_unavailable` | N |
| `GET /api/sessions/preview` | 脱敏对话预览。查询参数：`tool`（必填）、`sessionId`（必填）、`sessionScope`（hex）、`limit`（默认 80，夹取 1–300）、`before`（加载更早消息）。响应 `SessionPreview`：`available`、`tool`、`sessionId`、`sourcePath`、`sourceKind`（`native` / `desktop_host`）、`messageCount`、`totalMessages`、`startIndex`、`hasMoreBefore`、`truncated`、`resumeCommand`、`messages[] { index, role, time, text }`、`reason`（空态原因）。错误：`400 invalid_tool` / `missing_session_id` / `invalid_session_scope`、`500 usage_unavailable` | N |
| `POST /api/sessions/kimi/archive` | 归档本机 Kimi Code 会话到 `sessions/.kcd-archive/`。请求体 `{ workspaceId?, sessionId, status?, confirm: bool }`；响应 `{ ok, workspaceId, sessionId, status: "archived" }` | Y |
| `POST /api/sessions/kimi/unarchive` | 从归档目录恢复会话并补写索引；`status: "active"` | Y |
| `POST /api/sessions/kimi/delete` | 永久删除指定会话（必须 `confirm: true`）；`{ ok, workspaceId, sessionId, deleted: true }` | Y |
| `POST /api/sessions/kimi/delete-workspace` | 删除空工作区（非空与残留文件保护）。请求体 `{ workspaceId, force?, confirm: bool }` | Y |

Kimi 写操作共用错误码：`403 read_only`、`400 confirmation_required` / `invalid_workspace` / `invalid_session` / `path_escape` / `symlink_rejected`、`404 not_found`、`409 exists` / `not_empty`、`500 io_error`。

---

## 4. 扩展中心（9 工具 MCP & Skills）

扩展模块统一错误映射（`ExtError`）：`403 read_only` / `unauthorized_project`、`400 confirmation_required` / `unsupported_tool` / `unsupported_transport` / `invalid_name` / `invalid_spec` / `path_escape` / `symlink_rejected`、`404 not_found`、`409 conflict`、`422 parse_failed`、`500 io_error`。

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/extensions` | `?refresh=1` 强制重扫。返回 `ExtensionsInventory { mcpServers, skills, tools, authorizedProjects }`：全局 / 项目级 MCP 矩阵、托管 / 插件 / 命令 Skills 清单与启用状态 | N |
| `GET /api/extensions/devices` | 扩展中心可选设备列表 `{ devices: [{ id, label, source, device, readOnly }] }` | N |
| `GET /api/extensions/wsl/{distro}` | 只读读取指定 WSL 发行版的 `ExtensionsInventory`；`400 invalid_name`、`404 not_found` | N |
| `POST /api/extensions/mcp/upsert` | 新增或更新 MCP Server。请求体 `{ tool, name, scope?, projectPath?, transport, target, args?, env?, preserveEnvKeys?, headers?, preserveHeaderKeys?, disabled? }`；写前自动备份，广播 `extensions-updated`。响应 `{ ok, tool, name, envKeys, headerKeys, backup }` | Y |
| `POST /api/extensions/mcp/toggle` | 启用 / 禁用某个 MCP Server。`{ tool, name, scope?, projectPath?, disabled }` | Y |
| `POST /api/extensions/mcp/delete` | 删除 MCP Server（`confirm: true`） | Y |
| `POST /api/extensions/mcp/health` | 连通性探测（Stdio JSON-RPC 握手或 HTTP 探活，禁用重定向）。请求体 `{ tool, name, scope?, projectPath?, timeoutMs? }`；响应 `{ ok, verified, transport, latencyMs, serverName, serverVersion, toolCount, httpStatus, detail }` | Y |
| `GET /api/extensions/skills/content` | 读取托管 / 插件 Skill 或 `cmd:<stem>` 命令的 Markdown 正文。查询参数 `tool`、`dirName`；响应 `SkillDetail { tool, dirName, name, description, readOnly, content, path }` | N |
| `POST /api/extensions/skills/save` | 新建或保存托管 Skill。`{ tool, dirName, content?, name?, description?, body? }` | Y |
| `POST /api/extensions/skills/distribute` | 分发托管 Skill 到多个工具。`{ sourceTool, dirName, targetTools, overwrite? }` | Y |
| `POST /api/extensions/skills/import` | 从本地目录导入（校验符号链接、防自递归、限制深度 / 文件数 / 总字节）。`{ sourcePath, targetTool? = "shared", dirName?, overwrite? }` | Y |
| `POST /api/extensions/skills/delete` | 删除托管 Skill（`confirm: true`） | Y |

---

## 5. 官方额度

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/quota` | 本机及对端（RemoteNode 实时与目录同步缓存）的官方额度窗口快照。查询参数：`provider`（别名 `tool`）、`accountKey`、`device`、`deviceScope`（默认 `all`）。响应 `{ fetchedAt, lastSampledAt, sampleError, devices[] { id, label, source }, deviceScope, providers[]: ProviderQuota, historicalProviders[]: ProviderQuota, hiddenQuotaCards[], hiddenHistoricalQuotaCards[] }`。`providers` 含 Codex 只读 `resetCredits` 与到期分布、`creditsBalance`、细粒度 `reason` 诊断码；`historicalProviders` 为已切换 / 已登出账号的只读归档快照（`accountState` 为 `switched` / `signed-out` / `cached`），显式传入非 `local` 的 `device` 时为空数组。纯本地缓存只读，不触发外部请求。错误：`500 quota_unavailable` | N |
| `POST /api/quota/refresh` | 强制刷新本机采样并向已启用的 RemoteNode 对端发起 `?refresh=1` 拉取；响应同 `GET /api/quota`（含 `historicalProviders`） | Y |
| `POST /api/quota/historical/remove` | 移除指定历史账号的本地归档快照（仅删 `quota-accounts/` 下的快照 JSON 并清理 `hiddenHistoricalQuotaCards`，绝不删除历史采样、会话或凭据；拒绝移除当前活跃账号）。请求体 `{ provider, accountKey }`；`{ ok, removed }`。错误：`400 invalid_historical_account`、`409 account_currently_active`、`500 remove_failed` | Y |
| `GET /api/quota/consumption` | 指定时间窗与账号的额度消耗明细。查询参数：`device`（逗号分隔设备 id；省略或 `all` = 全部可见设备）、`range`（默认 `today`；`24h` / `today` / `7d` / `14d` / `30d` / `90d` / `all`）、`start`、`end`、`day`、`from`、`to`、`provider`（别名 `tool`）、`accountKey`。响应 `{ from, to, items[] }`，每项含 `provider`、`tool`、`label`、`accountKey`、`window`、`status`、`attributionStatus`、`deltaPercent`、`startUsedPercent`、`endUsedPercent`、`observedStart`、`observedEnd`、`resetCount`、`crossedReset`、`sampleCount`、`inRangeSampleCount`、`hasOfflineGap`、`sampleCoverage`、`usageTokens`、`usageCostCny`、`devices?`、`planType?`。按账号归属过滤矛盾采样，并隔离跨设备用量归因。错误：`400 invalid_range`、`500 consumption_unavailable` | N |
| `GET /api/quota/samples` | 历史额度百分比采样。查询参数：`provider`（别名 `tool`）、`window`、`hours`（默认 24；`range=7d` 时 168；夹取 1–2160）、`range`、`accountKey`、`changesOnly=1`、`device`（默认 `local`；`all` / 对端名 / 逗号分隔设备 id）、`limit`（1–500）、`offset`。响应 `{ samples[], total }`。错误：`500 samples_unavailable` | N |

> 不存在任何容量预测 / 测算端点。`quota/estimator.rs` 仅实现已观测消耗增量（`compute_quota_consumption`），服务于以上两个端点。

---

## 6. 多设备同步与 RemoteNode

### 6.1 多设备目录同步（可选）

摘要兼容性：`sync/summary` 的 `Summary`（v7）聚合单元用 `ft` 传输首字延迟总毫秒数，附带可选的 `fc`（有效样本数）、`fa`（估算样本数）与速度字段 `so` / `sd`。只有 `ft > 0` 且 `fc > 0` 的单元参与平均 TTFT；`fa` 缺省为 0 并夹取到 `[0, fc]`。

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/sync` | 目录同步配置脱敏视图与状态：`{ settings, running, stage, lastAttemptAt, lastSync, error, peers[] { id, label, generatedAt }, manifestSync { lastSync, error, count } }` | N |
| `POST /api/sync` | 排队执行一次立即同步（经 SSE `sync-progress` 推送进度）。错误：`400 sync_disabled` / `invalid_sync_settings`、`409 sync_busy`、`500 sync_storage_failed` | Y |
| `PUT /api/sync/settings` | 保存目录同步配置：`{ enabled, backend, deviceName, syncIntervalSec, privacy, workspaceSecret?, clearWorkspaceSecret?, local { path }, webdav { url, username, password?, clearPassword? }, ssh { host, port, user, remotePath, identityFile } }`。错误：`409 sync_busy`、`400 invalid_sync_settings`、`500 sync_storage_failed` | Y |
| `POST /api/sync/cancel` | 中止正在进行的同步 | Y |
| `POST /api/sync/test` | 仅测试后端连通性。错误：`400 invalid_sync_settings`、`409 duplicate_device_name`、`502 sync_connection_failed`、`500 sync_storage_failed` | Y |
| `GET /api/sync/manifests` | 浏览对端同步过来的脱敏 MCP/Skills 清单 `SavedManifests { lastSync, error, manifests }` | N |
| `POST /api/sync/manifests/apply` | 把对端 MCP 草案应用到本机（写前自动备份，广播 `extensions-updated`）。请求体 `{ peerDevice, sourceTool, name, targetTool, env?, headers?, allowMissingSecrets?, confirm }` | Y |

### 6.2 RemoteNode 管理、代理与 SSH 部署

管理视图 `GET /api/remote-node` 返回：`running`、`enabled`、`allowRemoteRead`、`bindHost`、`port`、`listenAddr`、`listenUrl`、`advertiseUrl`、`hasToken`、`error`、`localVersion`、`outdatedPeerCount`、`remotePollIntervalSec`、`peers[] { device, baseUrl, enabled, visible, unreachable, retryCount, maxRetries, hasToken, mode, tunnel, sshTarget, wslUpgradeable, wslDistro, remoteVersion, updateAvailable, summary { status, syncedAt, error } }`、`otherDevices[]`。Token 永不明文回传。隐藏设备不参与业务页汇总；关闭连接不会移除已缓存的摘要。

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/remote-node` | 管理视图（见上） | N |
| `POST /api/remote-node/config` | 启用 / 关闭或修改监听：`{ enabled?, allowRemoteRead?, bindHost?, port?, advertiseUrl?, remotePollIntervalSec? }`（间隔夹取 5–3600）。错误：`400 invalid_bind_host`、`500 settings_save_failed` | Y |
| `POST /api/remote-node/rotate-token` | 生成新的 256-bit 随机访问令牌（仅本次响应展示一次）：`{ ok, token, status }` | Y |
| `PUT /api/remote-node/peers` | 全量保存配对对端列表：`{ peers: [{ device, baseUrl, token?, enabled?, sshTunnel?, sshTarget? }] }`（`token` 留空保留既有令牌；移除设备时清理其缓存摘要）。错误：`400 invalid_peer_url` | Y |
| `PATCH /api/remote-node/peer-state` | 原子更新单台设备状态：`{ device, enabled?, visible? }`（`deny_unknown_fields`）。成功后刷新缓存并广播 `sync-updated`（`deviceStateChanged: true`）。错误：`400 invalid_peer_state`、`404 unknown_device` | Y |
| `POST /api/remote-node/sync` | 立即拉取指定（`{ device? }`）或全部已配对设备的摘要 | Y |
| `POST /api/remote-node/peer/{device}/retry` | 手动重连已熔断的对端。错误：`404 peer_not_configured`、`400 peer_disabled` | Y |
| `POST /api/remote-node/provision` | 启动 SSH 一键免 `sudo` 部署或远端升级。请求体 `{ device, sshHost, sshPort?, sshUser?, identityFile?, sshPassword?, sshKeyPassphrase?, installSshKey?, mode?, remotePort?, webPort?, directUrl?, localPackagePath?, forceReinstall? }`；`202` 返回 `ProvisionJobState { running, ok, device, mode, steps, error, logs, updatedAt }`。错误：`400 invalid_device_name` / `invalid_peer_url` 及 SSH 校验错误、`409 provision_already_running` | Y |
| `GET /api/remote-node/provision/status` | 轮询部署 / 升级任务的分步进度与诊断日志（`ProvisionJobState`） | N |
| `POST /api/remote-node/upgrade-wsl` | 升级本地 WSL 发行版内的服务：`{ device, distro? }`。错误：`400 invalid_device_name` / `invalid_wsl_distro`、`404 peer_not_configured`、`409 provision_already_running` | Y |
| `POST /api/ssh/install-key` | 通过临时密码（仅经 `SSH_ASKPASS` 使用，绝不落盘）生成并部署免密公钥：`{ host, port?, user?, password?, keyPassphrase?, identityFile? }` → `{ ok, keyPath, createdNewKey, alreadyPresent, verifiedPasswordless, message }` | Y |
| `GET /api/ssh/config-hosts` | 读取 `~/.ssh/config` 主机列表：`{ configPath, exists, hosts[] { alias, hostName, user, port, identityFile, identityEncrypted, hasProxy, source } }` | N |
| `GET /api/remote-node/peer/{device}/sessions` | 代理查询对端会话列表（`?refresh=1` 绕过本地缓存） | N |
| `GET /api/remote-node/peer/{device}/sessions/preview` | 代理查询对端脱敏对话预览（对端 `sourcePath` 恒为 `null`） | N |
| `GET /api/remote-node/peer/{device}/extensions` | 代理查询对端 MCP/Skills 清单（`?refresh=1`） | N |
| `GET /api/remote-node/peer/{device}/quota` | 代理查询对端实时官方额度快照（透传查询参数，支持 `refresh=1`） | N |
| `GET /api/remote-node/peer/{device}/quota/samples` | 代理查询对端额度采样 | N |
| `GET /api/remote-node/peer/{device}/quota/config` | 代理读取对端额度采集配置（密钥仅布尔位） | N |
| `POST /api/remote-node/peer/{device}/quota/config` | 代理写入对端额度采集配置 | Y |

对端代理统一错误码：`404 peer_not_configured` / `peer_hidden`、`502 peer_disabled` / `peer_tunnel_unavailable` / `peer_timeout` / `peer_unreachable` / `peer_response_too_large` / `peer_read_failed` / `peer_invalid_json`、`500 http_client_error`。

### 6.3 RemoteNode 独立只读端口

独立监听仅在 `enabled && allowRemoteRead && token` 非空时启动（默认 `127.0.0.1:3849`），只读模式下不启动。鉴权中间件 `remote_auth_guard`：并发上限 16（超限 `503 remote_concurrency_limit`）；`X-Dora-Session-Token` 经 HMAC-SHA256 恒定时间比对（失败 `401 invalid_remote_token`）；仅允许 `GET`，唯一写例外为 `POST /api/remote/quota/config`（其他方法 `405 remote_read_only`）。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/remote/health` | `{ ok: true, mode: "remote-read-only", version }` |
| `GET /api/remote/summary` | 完整用量摘要（`Summary` v7：聚合、近 7 天逐笔请求、工作区、额度样本）；`?refresh=1` |
| `GET /api/remote/sessions` | 同 `/api/sessions` 的查询参数与响应 |
| `GET /api/remote/sessions/preview` | 同 `/api/sessions/preview`，`sourcePath` 强制置空 |
| `GET /api/remote/extensions` | 脱敏路径的只读 `ExtensionsInventory` |
| `GET /api/remote/quota` | `{ fetchedAt, providers[] }`；`?refresh=1` |
| `GET /api/remote/quota/samples` | `{ samples[], total }` |
| `GET /api/remote/quota/config` | `{ codexQuotaOauth, enableAgyCliQuota, hasKimiApiKey, kimiQuotaAccounts }` |
| `POST /api/remote/quota/config` | 受控写入额度采集配置：`{ kimiApiKey?, clearKimiApiKey?, kimiQuotaAccount?, removeKimiQuotaAccount?, codexQuotaOauth?, enableAgyCliQuota? }`。错误：`400 invalid_quota_account`、`500 remote_quota_config_save_failed` |

---

## 7. 设置、价格、Kimi 配置、WSL 与 CC Switch

| 方法与路径 | 说明 | Legacy |
| --- | --- | --- |
| `GET /api/settings` | 全部非敏感设置：`dataDir`、`pricingFile`、`readOnly`、`includeWsl`、`wslDistros`、`skipSyncedDistros`、`scanIntervalSec`、`fxRate`、`customPrices`、`modelAliases`、`hiddenTools`、`workspaceAliases`、`app`、`catalog`、`sources`（含 `installed` 实测状态） | N |
| `PUT /api/settings/app` | 应用级设置补丁：`currency`、`scanIntervalSec`、`includeWsl`、`wslDistros`、`skipSyncedDistros`、`hiddenTools`、`hiddenQuotaCards`、`hiddenHistoricalQuotaCards`、`workspaceAliases`、`kimiApiKey`、`clearKimiApiKey`、`kimiQuotaAccount { accountKey, label, apiKey? }`、`removeKimiQuotaAccount`、`codexQuotaOauth`、`enableAgyCliQuota`（设备显隐 `hiddenDevices` 不经此端点，使用 `PATCH /api/remote-node/peer-state`）。响应 `{ ok, reloaded, app, sources }`。错误：`400 invalid_quota_account`、`500 usage_unavailable` | Y |
| `PUT /api/settings/pricing` | `{ fxRate?, customPrices?, modelAliases? }`；保存后缓存按 `pricing.json` 变化整代失效，历史费用即时重算。错误：`400 pricing_not_configured` / `invalid_fx_rate` / `invalid_custom_price` / `invalid_currency` / `invalid_rate` | Y |
| `PUT /api/settings/ui` | `{ hiddenTools?, workspaceAliases? }` | Y |
| `GET /api/workspace-aliases` / `PUT /api/workspace-aliases` | 读写仅本机生效的工作区别名（`Map<String, String>`，持久化于 `app-settings.json`） | N / Y |
| `GET /api/wsl/distros` | `{ supported, includeWsl, skipSyncedDistros, selectedDistros, distros[] }`：探测 WSL2 发行版、可达性与是否已被同步对端覆盖 | N |
| `PUT /api/settings/wsl` | `{ includeWsl, wslDistros?, skipSyncedDistros? }`，保存后安全重载文件监听 | Y |
| `GET /api/kimi-config` | Kimi Code `config.toml` 掩码视图 `KimiConfigView { exists, configPath, defaultModel, secondaryModel, providers[] { id, providerType, baseUrl, hasApiKey, envKeys, defaultModel }, models[] { alias, provider, model, maxContextSize }, providerTypes }`。错误：`404 not_found`、`422 parse_failed`、`500 io_error` | N |
| `POST /api/kimi-config/provider` / `.../provider/delete` | 新增 / 更新（`{ id, providerType, baseUrl?, apiKey?, clearApiKey?, defaultModel? }`）或删除（`{ id, confirm }`）Provider；返回 `KimiConfigView` | Y |
| `POST /api/kimi-config/model` / `.../model/delete` | 新增 / 更新（`{ alias, provider, model, maxContextSize? }`）或删除（`{ alias, confirm }`）模型别名 | Y |
| `POST /api/kimi-config/defaults` | `{ defaultModel?, secondaryModel? }` | Y |
| `GET /api/kimi-config/catalog` | `models.dev` 模型目录快照：`{ source, fetchedAt, providerCount, modelCounts, providers }` | N |
| `GET /api/kimi-config/catalog/prices` | 价目检索：`q?`、`limit?`（1–200，默认 80）→ `{ source, fetchedAt, items[] { id, name, provider, providerName, inputUsd, outputUsd, contextLimit } }` | N |
| `POST /api/kimi-config/catalog/refresh` | 刷新目录；错误：`502 catalog_fetch_failed`、`422 parse_failed` | Y |
| `GET /api/ccswitch/status` | `BridgeStatus { dbPath, dbExists, doraBridgeRows, remoteSyncRows, ledgerRows, conflictDetected, connectedPeers, lastSyncAt, lastError, lastSummary, bridgedDevices, watermarks, settings }` | N |
| `PUT /api/ccswitch/settings` | `{ enabled?, dbPath?, intervalSec?, includeLocal?, allowCoexist? }`（间隔 30–86400 秒） | Y |
| `POST /api/ccswitch/sync` | 立即桥接：`{ dbPath?, allowCoexist?, includeLocal? }` → `BridgeSyncReport { ok, paused, pauseReason, dbPath, inserted, updated, skippedUnchanged, skippedArchived, skippedWatermark, peerRows, localRows, remoteSyncRows }` | Y |
| `POST /api/ccswitch/reset` | 重置桥接行（`confirm: true`）→ `{ ok, removed }` | Y |
| `POST /api/ccswitch/watermark-reset` | 清零侧车水位线（`confirm: true`）→ `{ ok, cleared }` | Y |

---

## 8. 排障参考

| 现象 | 排查方向 |
| --- | --- |
| 浏览器访问返回 `421 Misdirected Request` | `Host` 头不是 `127.0.0.1:<port>`（例如用了 `localhost` 或 `0.0.0.0`）；请使用 `server.json` 中的 `url` |
| 写请求返回 `403 forbidden_origin` | 请求携带的 `Origin` 与监听端口不一致；CLI / 脚本可不带 `Origin` |
| 写请求返回 `403 read_only` | 服务以 `DORAMONITOR_REWRITE_LEGACY_DB` 只读模式启动，该模式仅用于查看旧库 |
| `GET /api/usage/query` 返回 `400 invalid_view` | `view` 只接受 `full`（或省略）与 `daily` |
| `GET /api/usage/records` 返回 `400 conflicting_pagination` / `invalid_cursor` | `after` 与 `offset` 不能同时使用；游标需原样回传 `nextCursor` |
| `POST /api/update/start` 返回 `409 update_already_running` | 已有更新任务在运行，轮询 `GET /api/update/status` |
| `POST /api/sync` 返回 `409 sync_busy` | 同步进行中，等待 SSE `sync-progress` 回到 `idle` |
| `POST /api/remote-node/provision` 返回 `409 provision_already_running` | 同一时刻只允许一个部署 / 升级任务，轮询 `GET /api/remote-node/provision/status` |
| 对端代理返回 `502 peer_tunnel_unavailable` / `peer_timeout` | 隧道未建立或对端不可达；检查 `GET /api/remote-node` 的 `peers[].tunnel` 与 `unreachable`，必要时 `POST /api/remote-node/peer/{device}/retry` |
| 对端代理返回 `404 peer_hidden` | 该设备已在「在各页面显示」中隐藏，先在 `PATCH /api/remote-node/peer-state` 中恢复 `visible` |
| 独立端口返回 `401 invalid_remote_token` | `X-Dora-Session-Token` 与对端配置不一致；在源设备 `POST /api/remote-node/rotate-token` 后重新配对 |
| 独立端口未监听 | 需同时满足 `enabled`、`allowRemoteRead` 且令牌非空；只读模式下不启动 |
| `GET /api/quota` 长时间不更新 | 该端点只读缓存；需要最新数据请调用 `POST /api/quota/refresh`，并检查响应中的 `sampleError` |
| SSE 事件缺失 | 当前仅有 `hello` / `usage-updated` / `sync-progress` / `sync-updated` / `extensions-updated`；额度与设置需在写操作响应后重新拉取 |
