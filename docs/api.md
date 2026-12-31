# HTTP API 参考

TokenPulse 有两个独立的 HTTP 入口。**页面、CLI 和本机脚本使用回环服务**；查看配对设备时优先走它的 `/api/remote-node/peer/{device}/…` 代理。`/api/remote/…` 只注册在可选的 RemoteNode 监听端口，不是本机路由的另一种写法。

| 入口 | 如何定位 | 路由与实现 |
| --- | --- | --- |
| 本机服务 | `tokenpulse web` 默认 `127.0.0.1:3847`；`--port 0` 和桌面端由系统分配端口。读取当前数据目录 `server.json` 的 `url`，再用健康接口核实 `pid` | [启动与监听](../crates/dm-server/src/lib.rs)、[本机路由](../crates/dm-server/src/routes.rs)、[运行状态](../crates/dm-server/src/ops.rs) |
| RemoteNode | 默认关闭，配置初值为 `127.0.0.1`、`port=0`。开启后查本机 `GET /api/remote-node` 的 `running`、`listenAddr`、`listenUrl` 和 `error`，不要从 SSH 部署默认端口推断 | [独立路由与本机代理](../crates/dm-server/src/remote_node.rs)、[配置默认值](../crates/dm-server/src/app_settings.rs) |

文中 `{device}`、`{distro}` 是要分别进行 URL 编码的路径段；字段后的 `?` 表示可省略。表中的对象表示字段结构，不是可直接提交的 JSON。无特殊说明时，成功返回 `200` 和 JSON；有请求体的写接口使用 `Content-Type: application/json`。

## 1. 接入顺序与公共约定

### 本机请求经过哪些检查

1. **目标地址**。服务绑定 IPv4 回环地址。[`loopback_only`](../crates/dm-server/src/routes.rs) 要求 `Host` 可解析且主机为 `127.0.0.1`、端口等于实际监听端口；URI 自带 authority 时也检查它。省略端口按 80 比较，`localhost` 不通过。失败返回 `421` 和纯文本 `Use the server's loopback URL`。
2. **写请求来源**。`POST`、`PUT`、`PATCH`、`DELETE` 携带 `Origin` 时，解析其 authority 并按同一主机和端口规则检查；未单独比较协议。失败返回 `403 {"error":"forbidden_origin"}`。没有 `Origin` 的本机脚本可继续。回环检查不是用户身份认证，不要把本机服务反向代理到外网。
3. **路由、参数与请求体提取**。路径、方法、查询类型或 JSON 不匹配时可能由 Axum 直接返回 `404`、`405`、`400`、`415`、`422` 等，响应未必是 JSON。先读 HTTP 状态与 `Content-Type`，再决定如何解析；业务错误通常含 `error`，有时另有 `message`，SSH 校验等也会直接返回错误文本作为 `error` 值。
4. **处理器检查**。`DORAMONITOR_REWRITE_LEGACY_DB` 选择旧库只读模式，查 `GET /api/usage/meta` 的 `readOnly`。下列本机写接口（包括 MCP 探测、同步测试和代理写额度配置）在该模式下拒绝执行，通常为 `403 read_only`。这不是全局中间件：Kimi 会话的 `confirm` 先检查；`POST /api/usage/refresh` 仍返回 `queued:false`，`POST /api/admin/shutdown` 仍可关闭实例。只读模式不启动采集、额度采样、目录同步、CC Switch 定时任务、对端摘要轮询和独立监听。
5. **响应头**。本机中间件在下游返回后设置 `Content-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`，对 `/api/` 下尚无 `Cache-Control` 的响应补 `no-store`。前两步的提前返回不经过这段逻辑。`GET /api/events` 是 `text/event-stream`，不能按单个 JSON 读取。

`/`、`/usage`、`/quota`、`/sessions`、`/sessions/{tool}/{id}`、`/extensions`、`/settings` 及兼容路径 `/mcp`、`/skills`、`/tools`、`/sync` 返回嵌入的 `index.html`；`/assets/{*path}`、`/tools/{*path}` 等读取静态资源。收到 HTML 时先核对是否漏写 `/api`。

**日志边界**：配置视图用 `hasPassword`、`hasApiKey`、`hasToken`、`envKeys`、`headerKeys` 等表示凭据状态；这不等于任意响应都可公开。路径、MCP 目标与参数、Skill 文件、会话预览和部署日志可能包含敏感内容。令牌轮换的返回值只交给配对流程，不写日志或放入 URL。

### 最小调用链

以下命令使用 `curl`、`jq`，示例端口仅适用于默认 CLI 实例。先确认实例与只读状态，再用固定筛选条件翻页。时间窗、设备或排序变化后丢弃旧游标。

```sh
base=http://127.0.0.1:3847
curl -fsS "$base/api/health" | jq '{ok,mode,pid}'
curl -fsS "$base/api/usage/meta" | jq '{readOnly,revision,scannedAt,devices}'
curl -fsSG "$base/api/usage/query" --data-urlencode 'range=7d' \
  --data-urlencode 'device=local' | jq '{totals,coverage}'
records="$base/api/usage/records?range=7d&device=local&limit=20"
page=$(curl -fsS "$records") || exit 1
printf '%s' "$page" | jq '{total,limit,nextCursor}'
next=$(printf '%s' "$page" | jq -r '.nextCursor // empty')
if [ -n "$next" ]; then
  curl -fsSG "$records" --data-urlencode "after=$next" | jq '{total,limit,nextCursor}'
fi
```

## 2. 生命周期、事件与更新

| 方法与路径 | 请求及响应 |
| --- | --- |
| `GET /api/health` | `{ok:true, mode:"single-process", pid}`；仅说明 HTTP 实例可达，不证明采集已完成 |
| `POST /api/admin/shutdown` | 无请求体，触发关闭并返回 `{ok:true, stopping:true}`。关闭前核对实例 PID，`stopping` 不代表进程已退出 |
| `GET /api/events` | SSE，连接后先发 `hello`，保活间隔 25 秒。可用 `curl -N "$base/api/events"` 观察 |
| `GET /api/version-check` | 查询最新发布版。`{ok, currentVersion, latestVersion, hasUpdate, releaseUrl, releaseName, releaseNotes, publishedAt, canAutoUpdate, installStrategy, assetName, assetSize, checkedAt, error}`；查询失败仍可为 `200`，检查 `ok` 和 `error` |
| `POST /api/update/start` | 无请求体；`202` 返回初始任务状态，已有任务返回 `409 update_already_running`。更新包必须有可用的 SHA-256 摘要并通过校验 |
| `GET /api/update/status` | `{running, stage, targetVersion, assetName, downloadedBytes, totalBytes, percent, message, manualCommand, downloadedPath, error, updatedAt}` |

[更新任务](../crates/dm-server/src/updater.rs) 的 `installStrategy` 为 `windows_nsis`、`linux_self_replace`、`deb_manual` 或 `manual`。`stage` 包括 `idle`、`checking`、`downloading`、`verifying`、`installing`、`restarting`、`manual_install`、`done`、`error`，并非固定顺序。`deb_manual` 也可能报告 `canAutoUpdate:true`；到达 `manual_install` 时应展示 `downloadedPath` 与 `manualCommand`，不要提示已安装。

| SSE 事件 | `data` 解析后 | 客户端动作 |
| --- | --- | --- |
| `hello`、`usage-updated` | `{revision, at}`，`at` 为 Unix 毫秒 | 对照本地修订值；用量状态的 `revision` 改变才发 `usage-updated`，不是每次刷新都有事件 |
| `sync-progress` | `{stage}`：`idle`、`queued`、`building`、`transferring`、`saving`、`cancelling` | 展示同步阶段，结束后重查 `/api/sync` 的 `error` |
| `sync-updated` | `{revision, deviceStateChanged}` | 刷新汇总；设备状态变化时同时重取设备列表与可见范围 |
| `extensions-updated` | `{kind:"mcp"}` 或 `{kind:"skills"}` | 重取受影响清单，不把通知当作配置内容 |

事件流不提供历史重放；广播接收落后时会跳过已丢失的消息。重连后按状态接口重新对齐。额度、设置写入后直接使用响应或重新查询，不等待 `quota-updated`、`settings-updated`。

## 3. 用量与请求明细

[HTTP 处理器](../crates/dm-server/src/usage.rs) 调用 [查询与投影](../crates/dm-server/src/usage_query.rs)，本机筛选及计价见 [dm-store](../crates/dm-store/src/lib.rs)，对端行由 [摘要解析](../crates/dm-server/src/sync/summary.rs) 提供。

| 方法与路径 | 结果与用途 |
| --- | --- |
| `GET /api/usage/meta` | `{storeEnabled, readOnly, scannedAt, revision, fxRate, hiddenTools, sessions:{total,byTool}, tools, devices}`。工具含 `id, tool, label, status, sessions`；设备通常含 `id, label, kind, available, coveredSources?`。读取详情失败时可回退到空计数和简化的本机设备项 |
| `GET /api/usage/query` | 默认完整聚合；`view=daily` 为仅按日统计的投影。先校验 `view`，再处理筛选条件。汇总 `totals` 及各维度行包含 `unpricedRequests`（无价格模型的请求数，其费用不计入 `costCny`） |
| `GET /api/usage/records` | `{rows, total, limit, offset?, nextCursor}`；本机逐笔记录与所选对端摘要内可用的明细，不由日汇总反推缺失的逐笔记录。每行包含 `unpricedRequests` |
| `POST /api/usage/refresh` | 无请求体，返回 `{ok:true, queued}`；`queued` 只反映本机刷新命令是否发送成功，另会唤醒对端摘要同步。重新读取 `meta`，不要把排队成功当成采集完成 |

### 筛选、时间窗与分页

| 查询参数 | 规则 |
| --- | --- |
| `tool`、`workspace`、`model`、`resolved` | 逗号分隔，去空白、去空项，各取前 100 项。省略或整个值为 `all` 表示不限；不要发空 `tool=`，它会得到空结果。未显式指定工具时应用隐藏工具设置。`workspace` 匹配键；`model` 可匹配原始或解析后模型，`resolved` 只匹配解析后模型 |
| `device` | **省略**只查可见本机及 WSL；**空串或 `all`** 也查可见对端。指定设备时用 `meta.devices[].id`，可逗号分隔 `local`、`wsl:发行版`、`peer:设备名`。未知格式不会自动当成本机 |
| `session`、`sessionScope` | 本机按会话 ID 和十六进制作用域筛选。传非空 `session` 时聚合不合并对端；对端逐笔匹配不检查这两个字段。精确下钻应限定本机或 WSL，不能把跨设备结果当成单会话记录 |
| `range` | 默认 `all`；另有 `24h`、`today`、`7d`、`14d`、`30d`、`90d`。`24h` 是滚动 24 小时，其余预设按本地日历含今天计算。即使提供显式边界，仍校验 `range` |
| `start`、`end`、`day` | 严格 `YYYY-MM-DD`，两端包含。`day` 与已有日期范围取交集，不是覆盖。只要传任一显式日期或毫秒边界，就不再由 `range` 补齐筛选边界 |
| `from`、`to` | Unix 毫秒，`[from,to)`；可与日期条件叠加。`from>to` 或 `start>end` 返回 `400 invalid_bounds`，毫秒边界相等表示空区间 |
| `view`、`prev` | 仅聚合使用。`view` 省略或 `full`、`daily`，其他值为 `400 invalid_view`。完整模式 `prev=1` 或 `true` 请求对比；能推导时才有 `previousTotals`、`compareMode`。`today` 比昨日同时段（`sameTime`，另含 `compareUntil`），成对的正跨度毫秒边界或其他支持的预设比上一周期（`period`）；指定 `day` 或 `session` 不生成对比 |
| `limit`、`offset`、`after` | 明细默认 50，限制 1–500。首屏可用 `offset`，续页原样传 `nextCursor` 到 `after`，不能同时传 `offset`（包括 0）。本机游标是 `time:id`；有对端明细或仅查对端时用 `m:偏移量`。合并页按时间降序，再按设备和原生 ID 排序；数据变化时偏移分页可能移动 |

业务校验还可能返回 `400 invalid_range`、`invalid_date`、`invalid_session_scope`、`conflicting_pagination`、`invalid_cursor`。本机查询或阻塞任务失败为 `500 usage_unavailable`。

### 如何解读响应

- 完整聚合含 `totals`、`daily`、`tools`、`models`、`workspaces`、`dailyByTool`、`dailyByModel`、`toolEvents:{total,byName}`、`sessions:{total,byTool,includesPeers}`、`coverage`、`trend`。`toolEvents` 只在查询包括本机时读取本机事件；`includesPeers` 反映计数覆盖情况，无对端参与时也可为 `true`，不能据此判断已选设备。
- 汇总项含 `requests`、`totalTokens`、`inputOther`、`inputCacheRead`、`inputCacheCreation`、`output`、`credits`、`costCny`、`cost`、`cacheSavedCny`、`cacheHitRate`，有有效速度样本时另有 `avgSpeed`（Token/s，保留一位小数）。明细 `rows[]` 将记录、计量和报价字段平铺，常用字段有 `tool, device, time, day, model, modelDisplay, modelResolved, workspaceKey, workspaceName, session, nativeId, requests, totalTokens`、四项 Token、`latencyMs, firstTokenMs, durationMs, latencyApprox, ttftApprox, costCny, cacheSavedCny, priceId, costEstimated, sourceCostEstimated`。部分来源的值可为空。
- `view=daily` 返回 `view:"daily"` 和 `daily[] {date,totalTokens,requests,costCny,inputOther,inputCacheRead,inputCacheCreation}`。`tools`、`models`、`workspaces`、两组日序列及 `toolEvents` 为空结构，不提供完整 `totals`、趋势、对比或首字延迟字段。完整与日投影在可缓存查询中使用不同缓存键。
- `trend` 含 `granularity, bucketMs, labels, byTool, byModel`。日粒度 `1d` 另有 `rawDates`，趋势截取最近最多 90 个日期；日内趋势另有 `bucketStarts`，单日或纯 `24h` 预设按小时分桶，其他可用短窗按跨度至多 36、72、120 小时分别使用 `1h`、`2h`、`3h`。纯 `today`、`24h` 预设另有 `hourlyByTool`；纯 `today` 还补 `recentDaily`（含今天的七日序列）、`trend.begunHours`、`hourAverage`、`hourAverageCost` 和 `hourBaselineDays`。
- `perfTrend` 为性能指标（`Tok/s` / `首字` / `缓存`）专用的自适应高分辨率趋势结构（字段与 `trend` 同构），按有效采样跨度自动选择 `10m / 15m / 30m / 1h / 2h / 6h / 12h / 1d` 分桶（上限 96 桶），并在各系列下附带 `perf` 分位数（`p25 / p50 / p75 / p95`）与缓存构成（读取 / 写入 / 未命中）数据。
- `coverage` 含 `status, peerTotalTokens, peerTimedTokens, aggregateOnlyTokens, hasUnknownCost, peerGeneration`。日内投影的 `peerHourlyLimited` 在 `partial_requests` 或 `aggregate_only` 时为真。摘要逐笔发布只考虑含今天的最近七个日历日，受共享设置、记录资格和 25000 条上限约束，不完整的日期可能整日省略。总量高于逐笔之和时先看覆盖情况。

### 平均 TTFT

完整聚合的 `totals` 及各工具、模型、工作区、日期行分别使用自身的有效首字延迟样本。只有总毫秒数和样本数均为正时才输出以下三项；缺失时显示“—”，不能用请求数替代分母。

| 字段 | 含义 |
| --- | --- |
| `avgTtftMs` | 有效总毫秒数除以 `ttftSampleCount`，四舍五入到整数毫秒 |
| `avgTtftApprox` | 全部有效样本均为估算时才为 `true`；精确值与估算值混合时为 `false` |
| `ttftSampleCount` | 有效样本数，可小于 `requests`。跨组应合并总时长和样本数，不直接平均各组均值 |

摘要 v7 的聚合单元以 `ft`、`fc`、`fa` 表示总毫秒数、样本数、估算数。只有 `ft>0` 且 `fc>0` 才参与该均值；`fa` 缺省为 0 并限制在 `[0,fc]`。`so`、`sd` 是速度统计，不是首字延迟样本。

## 4. 会话

详见 [会话定位、可执行翻页示例与文件操作](./sessions.md)。本机列表和预览均为查询参数；设备切换通过选择不同的列表路径实现。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/sessions` | `tool?, workspace?, parentSessionId?, hierarchy?, archived?, q?, sortBy?, order?, limit?, offset?` → `{total, toolCounts, limit, offset, items}`。默认 50 条，限制 1–2000；`hierarchy` 取 `all`、`with-subs`、`sub-only`（分页前过滤）；`archived` 用 `true` 或 `false`；`sortBy` 用 `updatedAt`、`createdAt` 或 `tokens`；默认降序 |
| `GET /api/sessions/preview` | `tool, sessionId, sessionScope?, limit?, before?` → `{available, tool, sessionId, sourcePath, sourceKind?, messageCount, totalMessages, startIndex, hasMoreBefore, truncated, resumeCommand, messages:[{index,role,time,text}], reason}`。默认 80 条，限制 1–300；上一页传 `before=startIndex` |
| `POST /api/sessions/kimi/archive` | `{workspaceId?, sessionId, confirm:true}` → `{ok, workspaceId, sessionId, status:"archived"}` |
| `POST /api/sessions/kimi/unarchive` | 同上，返回 `status:"active"` |
| `POST /api/sessions/kimi/delete` | `{workspaceId?, sessionId, status?, confirm:true}` → `{ok, workspaceId, sessionId, deleted:true}`；`status` 仅为查找顺序提示 |
| `POST /api/sessions/kimi/delete-workspace` | `{workspaceId, force?, confirm:true}` → `{ok, workspaceId, deleted:true}`；`force` 不能跳过两侧的会话目录检查，仅影响活动目录的其他残留项 |

`items[]` 包含标识 `tool, toolLabel, sessionId, sessionScope, kimiWorkspaceId`，来源和展示字段 `isLocal, device, deviceLabel, workspaceKey, workspaceName, title, createdAt, updatedAt, archived`，计量 `requests, totalTokens, inputOther, output, inputCacheRead, inputCacheCreation, cacheHitRate, costCny, unpricedRequests, primaryModel`，关系 `parentSessionId, parentTitle, sessionOrigin, threadSource, subsessionCount, hostLinked, hostOnly, hostSessionId, takeoverLinked`。不含正文或 `lastPrompt`。

列表或预览校验错误为 `400 invalid_tool`、`missing_session_id`、`invalid_session_scope`，读取失败为 `500 usage_unavailable`。正常空态看 `available`、`reason` 及 `messageCount`。文件操作另有 `400 confirmation_required`、`invalid_workspace`、`invalid_session`、`path_escape`、`symlink_rejected`，`404 not_found`，`409 exists`、`not_empty`，`500 io_error`。仅将明确选中的本机 Kimi 行提交给写接口；操作结果与索引刷新分开确认。

## 5. 扩展清单、MCP 与 Skills

### 先选设备和作用域

| 方法与路径 | 数据与约束 |
| --- | --- |
| `GET /api/extensions/devices` | `{devices:[{id,label,source,device,readOnly}]}`。`source` 为 `local`、`remote-node`、`manifest` 或 `wsl`；区分直连清单和目录同步缓存。设备项的 `readOnly` 描述来源，不替代实例 `readOnly` |
| `GET /api/extensions` | 本机 `{mcpServers, skills, tools, authorizedProjects}`。缓存陈旧阈值 15 秒，可先返回缓存再后台刷新；`refresh=1`、`true` 或 `yes` 强制扫描 |
| `GET /api/extensions/wsl/{distro}` | 合并可读主目录中的只读条目。空名、包含 `..` 或路径分隔符返回 `400 invalid_name`；未探测到、不可达、无可读主目录或不可见返回 `404 not_found` |

[清单结构](../crates/dm-server/src/extensions/mod.rs)：`tools[]` 含 `id, label, mcpWritable, mcpFormat, mcpTransports, mcpConfigPath, skillsWritable, skillsDir, installed`。`installed` 根据配置文件、技能目录或其父目录是否存在判断，不证明命令可执行。`mcpServers[]` 含 `tool, toolLabel, name, scope, projectPath, transport, target, args, envKeys, headerKeys, disabled, writable, sourceFile`；`skills[]` 含 `tool, toolLabel, dirName, name, description, scope, projectPath, groupName, kind, readOnly, path`。**写接口只解析本机目标**，不能把 WSL、对端或清单缓存里的同名项直接传来修改。

[MCP 适配器](../crates/dm-server/src/extensions/mcp.rs) 支持 `claude-code`、`codex`、`gemini`、`kimi-code`、`dsh`、`omp`、`zcode`、`antigravity`、`cursor`。Codex 用 TOML，ZCode 用 JSON 的 `mcp.servers`，其余用 JSON 的 `mcpServers`。传输可选 `stdio`、`http`、`sse`，Antigravity 不支持 `sse`。

### MCP 编辑与探测

四个接口均以 `{tool, name, scope?, projectPath?}` 定位配置。名称去首尾空白后为 1–128 个 ASCII 字母、数字或 `._-:@`，不得包含 `..`。**`scope="project"` 或非空 `projectPath` 任一满足就走项目分支**。项目必须是 `authorizedProjects` 中的规范化目录，不能包含 `..` 或指向符号链接；授权集合来自用量汇总中实际存在的工作区目录，排除文件系统根目录和用户主目录。项目配置仅支持 Claude Code 的 `.mcp.json`、Cursor 的 `.cursor/mcp.json`、Codex 的 `.codex/config.toml`。全局操作省略 `projectPath`。

| 方法与路径 | 在定位字段上追加 | 成功响应 |
| --- | --- | --- |
| `POST /api/extensions/mcp/upsert` | `transport, target, args?, env?, preserveEnvKeys?, headers?, preserveHeaderKeys?, disabled?`。`target` 非空；HTTP/SSE 须以 `http://` 或 `https://` 开头 | `{ok, tool, name, envKeys, headerKeys, backup}`，首次创建可无备份（`null`） |
| `POST /api/extensions/mcp/toggle` | `disabled` 布尔值 | `{ok, tool, name, disabled}` |
| `POST /api/extensions/mcp/delete` | `confirm:true` | `{ok, tool, name, deleted:true}` |
| `POST /api/extensions/mcp/health` | `timeoutMs?`，默认 3500，限制 500–15000。读取已保存配置，不接收临时命令 | `{ok, verified, transport, latencyMs, serverName, serverVersion, toolCount, httpStatus, detail}` |

**编辑不是局部补丁。** `args` 默认空数组，`disabled` 默认 `false`。`env`、`headers` 为字符串映射；`preserveEnvKeys`、`preserveHeaderKeys` 是要从旧配置保留的键名数组。合并先取保留键，再用提交的非空值覆盖；提交空字符串时尝试复用旧值。删除一个键时既不保留也不提交它。仅切换启用状态用 `toggle`，不要把只含键名的清单直接回写。示例为已存在的 stdio 条目保留某个环境变量，提交前应同时核对其他键、参数和禁用状态：

```json
{
  "tool": "codex",
  "name": "local-index",
  "transport": "stdio",
  "target": "local-index",
  "args": ["serve"],
  "preserveEnvKeys": ["INDEX_API_KEY"],
  "disabled": true
}
```

[健康探测](../crates/dm-server/src/extensions/health.rs) 会实际启动本机 stdio 进程或访问配置的网络地址，只对可信配置执行。通过 `initialize` 检查协议，后续可尝试 `tools/list`。HTTP 禁止重定向；初始化得到 `404`、`405`、`501` 时可改发 GET。`ok:true` 不保证 `verified:true`，例如 `http_auth_required` 表示地址能响应但需要认证；`timeout`、`no_rpc_response` 应检查命令、工作目录、环境和标准输出是否为协议消息。探测不广播配置变更。

### Skill 读取、保存和目录复制

[Skills 处理器](../crates/dm-server/src/extensions/skills.rs) 在上述九种工具之外还支持 `shared`（`~/.agents/skills`）。清单的 `kind` 可能为 `skill`、`plugin`、`command`、`nested`；能列出不代表能通过正文接口读取或写入。写入使用工具的托管目录，`dirName` 为 1–128 个 ASCII 字母、数字或 `._-@+`，不能以点开头或含 `..`。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/extensions/skills/content` | 查询 `tool, dirName` 及可选 `path` → `{tool, dirName, name, description, readOnly, content, path}`。`claude-code` 可用 `cmd:名称` 读取主目录命令；带 `path` 或直读未命中时仅从已发现且位于授权技能根目录内的清单白名单匹配，并拒绝符号链接目录/文件逃逸 |
| `POST /api/extensions/skills/save` | `{tool, dirName, content?, name?, description?, body?}`。传 `content` 时整份替换，否则合并头部元数据和正文。结果上限 512 KiB，写后检查非空。返回 `{ok, tool, dirName, name, description, path}`，`path` 指向文件 |
| `POST /api/extensions/skills/import` | `{sourcePath, targetTool?, dirName?, overwrite?}`。来源须为含 `SKILL.md` 的绝对目录，目标默认为 `shared`，目录名默认取来源末段，禁止复制到自身或子目录。返回字段同保存，`path` 指向目录 |
| `POST /api/extensions/skills/distribute` | `{sourceTool, dirName, targetTools, overwrite?}`。按目标顺序复制，跳过来源工具；返回 `{ok, dirName, sourceTool, copiedTo}` |
| `POST /api/extensions/skills/delete` | `{tool, dirName, confirm:true}` → `{ok, tool, dirName, deleted:true}`。递归移除托管目录，不只是删除 `SKILL.md` |

导入和分发逐个目标限制为最多 256 个文件、16 MiB、目录深度 8（根为 0），拒绝来源树中的符号链接。目标已存在默认 `409 conflict`；`overwrite:true` 是覆盖复制，不先清空目录，也不保证多目标回滚。失败后检查已写目标和残留文件。备份位于 `<数据目录>/backups/extensions/`，保留上限 40；Skill 备份只覆盖已有 `SKILL.md`，不能恢复整个资源目录。MCP 配置和 Skill 文件保存使用临时文件替换及回读校验，校验失败且有备份时尝试恢复。成功的本机扩展变更使清单缓存失效，并发送 `extensions-updated`。

通用错误：`403 read_only`、`unauthorized_project`；`400 confirmation_required`、`unsupported_tool`、`unsupported_transport`、`invalid_name`、`invalid_spec`、`path_escape`、`symlink_rejected`；`404 not_found`；`409 conflict`；`422 parse_failed`；`500 io_error`。区分 JSON 提取失败和带 `parse_failed` 的目标文件解析失败。

## 6. 官方额度

[快照与历史账号](../crates/dm-server/src/quota/project.rs)、[采样与消耗查询](../crates/dm-server/src/quota/consumption.rs) 使用不同的设备和时间默认值。三类查询均可用 `provider`（别名 `tool`）和 `accountKey` 筛选。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/quota` | 读取本机缓存与可见对端的额度数据。本机不强制采样，但对端缓存陈旧时可后台发起拉取。`device` 为实际设备筛选，省略或 `all` 不限；`deviceScope` 默认 `all`，在响应中回显，不能代替 `device`。失败 `500 quota_unavailable` |
| `POST /api/quota/refresh` | 同样的查询参数，无 JSON 请求体；强制本机采样及对端刷新，返回同一快照结构。即使只显示一个设备，也不要把筛选当作采样范围控制 |
| `POST /api/quota/historical/remove` | `{provider, accountKey}` → `{ok, removed}`。用历史行的完整键；不合法为 `400 invalid_historical_account`，缓存中当前可用的同账号为 `409 account_currently_active`，任务失败为 `500 remove_failed` |
| `GET /api/quota/consumption` | `device?, range?, day?, start?, end?, from?, to?, tools?` → `{from, to, filteredByTools, items}`。默认全部可见设备、`today`；传入逗号分隔的 `tools`（支持 Kettu 沙盒工具键）时按关联账号筛选并附加各来源工具占比。窗口无效 `400 invalid_range`，非法工具键 `400 invalid_tool`，查询失败 `500 consumption_unavailable` |
| `GET /api/quota/samples` | `device?, window?, hours?, range?, changesOnly?, limit?, offset?` → `{samples, total}`。默认本机。失败可为 `500 samples_unavailable` |

**快照。** 顶层含 `fetchedAt, lastSampledAt, sampleError, devices:[{id,label,source}], deviceScope, providers, historicalProviders, hiddenQuotaCards, hiddenHistoricalQuotaCards, quotaTools, ompAccounts`。每项 `ProviderQuota` 含 `provider, tool, label, available, reason, source, transportSource?, freshness?, lastError?, planType, creditsBalance, accountKey, fetchedAt, device, deviceLabel, accountState?, windows:[{kind,label,usedPercent,resetsAt,amounts?}], balances?:[{currency,total,granted?,toppedUp?,label?,caption?,details?:[{label,value}]}]`。`transportSource` 区分传输途径（`remote-node` / `sync-peer`）与实际采集来源 `source`；`freshness`（`live`、`recorded`、`cached`、`expired`、`unavailable`）与 `lastError` 正交，避免缓存快照被误标为实时。可选的 `amounts` 为 `{used,total,unit}`，是 `usedPercent` 的来源，来源只报告比例时不返回；一次性额度的 `resetsAt` 是它到期的时间。可选的 `resetCredits` 含 `availableCount, observedAt, detailState, nextExpiryAt?, expiringWithin7d?, expires?`。先检查 `available`、`reason` 和观察时间，不能把缺少窗口或余额当作零。

`quotaTools:[{provider,tool,label,hidden,status,accounts,capabilities?}]` 列出全部已注册的提供方，包括被隐藏的。`status` 为 `available`、`unavailable` 或 `absent`；`accounts` 是隐藏前的卡片数；可选的 `capabilities:{mode,configurable,supportsAttribution}` 描述采集模式与交互能力。`hiddenQuotaTools` / `hiddenQuotaCards` 均以 `app_settings.json` 为单一真相源（卡片隐藏键新格式统一为 `provider::accountKey`，读侧兼容旧的 `tool:key` 与裸 `accountKey`），不出现在 `providers`、`historicalProviders` 和消耗接口的 `items` 中，但本机仍对它们采样，跨设备摘要也仍然包含它们。

**ZCode 的套餐余额。** 提供方 `zhipu`（`tool` 为 `zcode`）的卡片代表本机的 ZCode 账号，`accountKey` 固定为 `zhipu:default`，`source` 为 `zcode-log`，`fetchedAt` 是 ZCode 记录该余额的时刻。每轮采样读取所有 ZCode 根目录最近一天日志里的套餐余额并取最新一条，不发起网络请求。每个额度桶是一个窗口：`kind` 为 `one_time`（一次性额度）、`monthly`、`weekly` 或 `session`，同一时间有多个同类额度桶时为 `one_time:<名称>`，名称只含小写字母、数字和连字符；`label` 是额度桶的名称，例如模型名。卡片不可用时 `reason` 为 `no_recent_record`（最近一天没有记录）、`no_active_plan`（没有生效中的套餐）、`log_read_failed`（日志读取失败）或 `plan_unrecognised`（套餐的额度周期无法识别）。

**omp 记录的额度。** omp 没有自己的套餐，每轮采样会读取它最近 24 小时记录的账号额度。`ompAccounts:[{provider,label,accountKey,recordedAt,windows,status}]` 列出这些账号，`windows` 是尚未过重置时间的窗口数，`status` 说明该账号的卡片用了哪份读数：`merged` 表示本机官方额度可用且不早于 omp 的记录，`stored_newer` 表示额度库中已有更新的读数，`in_use` 表示本机官方额度不可用、改用 omp 的记录，`standalone` 表示只有 omp 记录到这个账号，`expired` 表示记录中的窗口都已重置。一个账号在本机只保留一张卡片。来自 omp 的卡片 `source` 为 `omp-history`，`fetchedAt` 是 omp 记录该读数的时刻；已过重置时间的窗口不会返回。`provider` 为 `google` 的卡片没有对应的命令行工具，其 `tool` 同为 `google`。

**DeepSeek 的余额。** 提供方 `deepseek`（`tool` 为 `dsh`）的卡片是 dsh 保存的 DeepSeek 密钥所属的账号。`accountKey` 为 `deepseek:default:<哈希>`，哈希取自密钥本身而不包含密钥；`source` 为 `api-key`。这类卡片不带窗口，`balances` 按币种列出 `total`（可用余额），以及 DeepSeek 给出时的 `granted`（赠送）与 `toppedUp`（充值）。余额不是窗口：没有额度样本，不进入消耗统计，也不进入「即将重置」。卡片不可用时 `reason` 为 `no_credentials`（本机没有保存密钥）、`balance_unavailable`（DeepSeek 没有返回余额，例如账号已停用）或请求失败的代码（`http_<状态码>`、`timeout`、`fetch_failed`）。

**阿里云百炼的余额。** 提供方 `aliyun`（`tool` 同为 `aliyun`，不关联单一 CLI）的卡片对应在额度配置中保存的只读 RAM 子用户。`accountKey` 为 `aliyun:default:<哈希>`（由 AccessKey ID 哈希派生，不含原始凭据），`source` 为 `bss-openapi`。卡片通过 `ACS3-HMAC-SHA256` 直连 `https://business.aliyuncs.com/` 并行查询 `QueryAccountBalance` 与 `QueryCashCoupons`，不带时间窗口，在单张账号卡的 `balances[]` 中并排展示多个带标签余额（`可用额度` 与带 `limit` 面额上限及线性进度条的 `代金券余额`）及悬停明细 `details`（现金/信控拆解、有效代金券剩余/面额/到期日）；两个接口局部失败互不影响。未配置凭据时不输出卡片；常见错误码映射为 `aliyun_not_authorized`、`aliyun_invalid_key`、`aliyun_signature_mismatch`、`aliyun_site_mismatch`、`http_429`、`timeout`、`fetch_failed`。

历史视图只收录本机归档，`accountState` 可为 `switched`、`signed-out`、`cached`；非空且不是 `all` 或 `local` 的 `device` 筛选使该数组为空。移除操作调用 [独立额度库](../crates/dm-store/src/quota_db/mod.rs) 的 `remove_historical_account`，不是删除旧 JSON 文件。`quota.sqlite3` 中找不到目标、账号仍为活动状态或仍关联采集通道时可返回 `removed:false`。处理器另尝试清理历史卡片隐藏设置；该操作不等同于注销账号或删除凭据。

**消耗。** 优先级是 `day` → 成对 `from/to` 或仅 `from`（截至现在）→ 成对 `start/end` → `range`。只传 `to` 无效；日期边界取本地日历，结束日到当日最后一毫秒。与用量不同，消耗窗口**包含结束毫秒**。预设为 `today`、`24h`、`7d`、`14d`、`30d`、`90d`、`all`；后两者均从当前时刻回溯 90 天。

`items[]` 含 `provider, tool, label, accountKey, window, status, attributionStatus, deltaPercent, startUsedPercent, endUsedPercent, observedStart, observedEnd, resetCount, crossedReset, sampleCount, inRangeSampleCount, hasOfflineGap, sampleCoverage, usageTokens, usageCostCny, devices?, planType?`。[消耗计算](../crates/dm-server/src/quota/estimator.rs) 区分 `no_samples`、`insufficient`、`available`、`reset`；跨重置或存在离线间隙时覆盖可能只有 `partial`。消耗百分比与用量归属是两个判断：不支持归因的提供方（如 `zhipu`、`deepseek`、`google`）以及同设备同提供方下存在多个账号且无账号级用量证据时，均返回 `no_attribution`，不要把缺失的 Token 或费用当成 0。

**采样。** `hours` 默认 24，仅 `range=7d` 将缺省值改为 168，限制 1–2160。`device=all` 合并可见摘要与本机数据；显式指定非 `local`、非 `all` 的设备或逗号列表时还会尝试查询匹配的已启用节点。`changesOnly=1` 按归一化账号分组和窗口，跳过百分比及重置时间都未变的连续样本。`total` 在分页前计算；仅传 `limit` 才倒序并应用 `offset`，`limit` 限制 1–500。样本含 `provider, window, sampledAt, usedPercent, resetsAt, accountKey, source, device?, captureSource?, identityKind?`。

## 7. 目录同步与清单应用

[目录同步处理器](../crates/dm-server/src/sync/mod.rs) 管理定时与手动任务；RemoteNode 的摘要拉取是另一条链路。部署和共享范围见 [同步说明](./sync.md)。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/sync` | `{settings, running, stage, lastAttemptAt, lastSync, error, peers:[{id,label,generatedAt}], manifestSync:{lastSync,error,count}}`，凭据仅返回状态 |
| `PUT /api/sync/settings` | 保存完整配置，成功 `{ok:true}`。已有任务时 `409 sync_busy`；配置或存储失败为 `400 invalid_sync_settings`、`500 sync_storage_failed` |
| `POST /api/sync/test` | 无请求体，测试**已保存**的后端配置，不读取编辑器里的草稿。成功 `{ok:true}`；另有 `409 duplicate_device_name`、`502 sync_connection_failed` |
| `POST /api/sync` | 无请求体，`{ok:true}` 仅表示排队成功。未启用 `400 sync_disabled`，无效配置 `400 invalid_sync_settings`，任务冲突 `409 sync_busy`，存储失败 `500 sync_storage_failed` |
| `POST /api/sync/cancel` | 无请求体，请求取消；没有运行任务也可返回 `{ok:true}`。以状态回到 `idle` 为准 |
| `GET /api/sync/manifests` | `{lastSync, error, manifests}`，只列可见设备的缓存清单。清单交换仅支持本地目录后端；`manifest_backend_local_only` 与摘要传输失败是两回事 |
| `POST /api/sync/manifests/apply` | `{peerDevice, sourceTool, name, targetTool, env?, headers?, allowMissingSecrets?, confirm:true}`。从缓存取 MCP 草案，写入目标工具的本机全局配置，返回 upsert 结果及 `appliedFromPeer`，广播 `extensions-updated`。不是 Skill 安装或远端写接口 |

保存体须包含 `enabled, backend, deviceName, syncIntervalSec, privacy, local, webdav, ssh`。`backend` 为 `local`、`webdav` 或 `ssh`，间隔限制 60–86400 秒。启用时设备名去空白后非空、不超过 80 字节，不含控制字符，不能是 `local`、`all`（忽略大小写）。

- `local:{path}` 使用绝对路径；`webdav:{url,username,password?,clearPassword?}`；`ssh:{host,port,user,remotePath,identityFile}`。顶层可另传 `workspaceSecret?`、`clearWorkspaceSecret?`。密码和工作区密钥留空保留旧值，清除标志优先。不要原样回写整个状态响应。
- `privacy` 含 `preset`（`standard`、`strict`、`custom`）、`workspaceMode`（`auto`、`hashed`、`none`）、`shareUsage, shareRequestDetails, shareToolPaths, shareQuotas, shareConfigManifest, advertiseSessionNode`。`strict` 禁用逐笔、工具路径、额度、配置清单和节点公告，工作区模式除 `none` 外归为 `hashed`。
- [清单应用](../crates/dm-server/src/sync/manifest.rs) 默认检查所需环境变量和请求头是否补齐，缺失为 `400 invalid_spec`；`allowMissingSecrets:true` 只放宽此校验，不会从对端取回密钥。应用后可用 `/api/extensions?refresh=1` 验证本机目标。

## 8. RemoteNode 管理、代理与部署

### 本机管理接口

`GET /api/remote-node` 的状态对象含 `running, enabled, allowRemoteRead, bindHost, port, listenAddr, listenUrl, advertiseUrl, hasToken, error, localVersion, outdatedPeerCount, remotePollIntervalSec, peers, otherDevices`。`peers[]` 含 `device, baseUrl, enabled, visible, unreachable, retryCount, maxRetries, hasToken, mode, tunnel, sshTarget, wslUpgradeable, wslDistro, remoteVersion, updateAvailable, summary:{status,syncedAt,error}`。`enabled` 控制连接，`visible` 控制业务页是否展示，二者都不等于删除配对。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `POST /api/remote-node/config` | `{enabled?, allowRemoteRead?, bindHost?, port?, advertiseUrl?, remotePollIntervalSec?}` → 状态对象。`bindHost` 必须能解析为 IP，否则 `400 invalid_bind_host`；轮询间隔限制 5–3600 秒。启用并允许读取且无令牌时尝试生成令牌。保存后尝试重新监听，`200` 仍须看 `running/error` |
| `POST /api/remote-node/rotate-token` | 无请求体，生成 32 字节随机值并编码为十六进制，返回 `{ok, token, status}`。旧令牌失效，更新所有调用方；失败可为 `500 token_generation_failed`、`settings_save_failed` |
| `PUT /api/remote-node/peers` | `{peers:[{device,baseUrl,token?,enabled?,sshTunnel?,sshTarget?}]}` → 状态对象。**全量替换**，空设备名或地址的条目会跳过，同名项空令牌保留旧值。直连用 HTTP(S)；`ssh-tunnel://` 需有新或既有隧道配置。非法 URL 为 `400 invalid_peer_url`。移除后清理相应远端摘要 |
| `PATCH /api/remote-node/peer-state` | `{device, enabled?, visible?}` → 状态对象。拒绝未知字段；设备名不能为空，至少提供一个状态，否则 `400 invalid_peer_state`。`enabled` 只针对已配对节点，`visible` 也可用于已知的其他设备。未识别为 `404 unknown_device`。成功后通知 `deviceStateChanged:true` |
| `POST /api/remote-node/sync` | 可无请求体或传 `{device?}`，返回状态对象。指定设备时尝试拉取该节点；未指定时并行请求本机刷新和所有节点的刷新摘要。检查各 `summary`，不要只看 HTTP 状态 |
| `POST /api/remote-node/peer/{device}/retry` | 重置失败计数及暂停状态，必要时重启隧道并尝试拉取，返回状态对象。未配对 `404 peer_not_configured`，已停用 `400 peer_disabled` |

配置持久化失败可为 `500 settings_save_failed`。`sshTunnel`、`sshTarget` 使用 `host, port, user, identityFile, remotePort`，不要将 `token`、密码或口令当作展示字段保存。

### 本机代理接口

路径段 `{device}` 使用 `peers[].device` 原值，不加 `peer:`。常规顺序为配对 → 可见性 → 启用状态 → 地址或隧道 → 发出请求。**额度配置读写跳过可见性检查**，仍检查配对和启用状态；写请求仍受本机只读保护。

| 方法与路径 | 转发与缓存行为 |
| --- | --- |
| `GET /api/remote-node/peer/{device}/sessions` | 按设备和去除 `refresh` 后的查询串缓存，陈旧阈值 20 秒。`refresh=1` 优先拉取，不转发该刷新标记 |
| `GET /api/remote-node/peer/{device}/sessions/preview` | 透传预览查询，不读列表缓存；对端 `sourcePath:null` |
| `GET /api/remote-node/peer/{device}/extensions` | 按设备缓存，陈旧阈值 30 秒；`refresh=1` 同时要求对端刷新 |
| `GET /api/remote-node/peer/{device}/quota` | 转发查询，`refresh=1` 要求对端刷新当前额度 |
| `GET /api/remote-node/peer/{device}/quota/samples` | 转发查询，只读取该节点自己的采样 |
| `GET /api/remote-node/peer/{device}/quota/config` | 读取对端额度采集配置视图 |
| `POST /api/remote-node/peer/{device}/quota/config` | 将 JSON 配置补丁发往对端，返回对端保存后的视图 |

列表及扩展命中陈旧缓存时可先返回、再后台刷新；即使指定 `refresh=1`，拉取失败时仍可回退缓存。普通代理关闭重定向，单次请求超时 12 秒，响应上限 8 MiB；独立的摘要拉取为 20 秒、32 MiB。有效 JSON 上游响应保留其 HTTP 状态。代理本身可返回 `404 peer_not_configured`、`peer_hidden`，`502 peer_disabled`、`peer_tunnel_unavailable`、`peer_timeout`、`peer_unreachable`、`peer_response_too_large`、`peer_read_failed`、`peer_invalid_json`，或 `500 http_client_error`。

### 独立监听端口

非旧库实例且 `enabled && allowRemoteRead`、令牌非空时才尝试监听。`remote_auth_guard` 的实际顺序是：**先检查方法**（只允许 GET 和指定的额度配置 POST，否则 `405 remote_read_only`）→ **尝试获取并发许可**（16 个，满时 `503 remote_concurrency_limit`）→ **校验令牌**（`401 invalid_remote_token`）。客户端在 `X-Dora-Session-Token` 头提交令牌本身，不是自算签名；服务端用临时密钥做 HMAC-SHA256 校验。该校验不加密传输，跨不可信网络应使用受保护的通道。

| 方法与路径 | 响应或约束 |
| --- | --- |
| `GET /api/remote/health` | `{ok:true, mode:"remote-read-only", version}`，同样要求令牌 |
| `GET /api/remote/summary` | 返回 v7 摘要，`refresh=1` 会先请求采集并最多等待 3 秒。构建失败 `500 remote_summary_failed`。直连构建时开启用量、请求明细和额度共享，工作区模式为空或 `none` 时改为 `auto`，不能用目录同步的隐私开关推断此端口的数据范围 |
| `GET /api/remote/sessions` | 查询参数和成功结构同本机列表，处理失败统一为 `400 remote_sessions_failed` |
| `GET /api/remote/sessions/preview` | 同本机预览但将 `sourcePath` 置空；处理失败 `400 remote_preview_failed` |
| `GET /api/remote/extensions` | 返回清单，处理条目展示路径与授权目录，将 MCP 条目标为不可写、Skill 条目标为只读。可传 `refresh=1`；`500 remote_extensions_failed` |
| `GET /api/remote/quota` | `{fetchedAt, providers}`，默认读缓存，`refresh=1` 强制读取当前提供方数据。无本机聚合端点的历史账号和设备数组 |
| `GET /api/remote/quota/samples` | `{samples, total}`，本节点采样；`500 remote_quota_samples_failed` |
| `GET /api/remote/quota/config` | `{codexQuotaOauth, enableAgyCliQuota, hasKimiApiKey, kimiQuotaAccounts:[{accountKey,label,hasApiKey}], aliyunQuota:{configured,label,accessKeyIdMasked,hasAccessKeySecret}, hiddenQuotaTools, hiddenQuotaCards, quotaTools, ompAccounts}`；`500 remote_quota_config_unavailable` |
| `POST /api/remote/quota/config` | 唯一写例外。`{kimiApiKey?, clearKimiApiKey?, kimiQuotaAccount?, removeKimiQuotaAccount?, aliyunQuota?, clearAliyunQuota?, codexQuotaOauth?, enableAgyCliQuota?, hiddenQuotaTools?, hiddenQuotaCards?}` → 同 GET 的视图。`400 invalid_quota_account`、`500 remote_quota_config_save_failed` |

### SSH 部署和 WSL 升级

[部署处理器](../crates/dm-server/src/remote_provision.rs) 的两种启动操作共用一个任务跟踪器；`202` 只是受理，`409 provision_already_running` 时读取已有状态。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `POST /api/remote-node/provision` | `{device, sshHost, sshPort?, sshUser?, identityFile?, sshPassword?, sshKeyPassphrase?, installSshKey?, mode?, remotePort?, webPort?, directUrl?, localPackagePath?, forceReinstall?}`。默认 SSH 端口 22、`installSshKey:true`、`mode:"direct"`、远端节点端口 3849、Web 端口 3848；隧道用 `tunnel`。`400 invalid_device_name`、`invalid_peer_url` 或 SSH 校验错误 |
| `POST /api/remote-node/upgrade-wsl` | `{device, distro?}`，仅 Windows 本地 WSL 升级；`400 invalid_device_name`、`invalid_wsl_distro`、平台或探测错误，`404 peer_not_configured` |
| `GET /api/remote-node/provision/status` | 同任务启动响应：`{running, ok, device, mode, steps:[{id,title,status,detail}], error, logs, updatedAt}`。先看 `running`，结束后再判 `ok` 和失败步骤 |
| `GET /api/ssh/config-hosts` | `{configPath, exists, hosts:[{alias,hostName,user,port,identityFile,identityEncrypted,hasProxy,source}]}` |
| `POST /api/ssh/install-key` | `{host, port?, user?, password?, keyPassphrase?, identityFile?}`，需提供临时密码或密钥口令。返回 `{ok, keyPath, createdNewKey, alreadyPresent, verifiedPasswordless, message}`。公钥已写入但免密验证未通过也可为 `200`，以 `verifiedPasswordless` 为准 |

## 9. 设置、价格与外部配置

### 应用设置与 WSL

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/settings` | `{dataDir, pricingFile, readOnly, includeWsl, wslDistros, skipSyncedDistros, scanIntervalSec, fxRate, customPrices, modelAliases, hiddenTools, workspaceAliases, app, catalog, sources}`；`sources[]` 含 `id, label, overrideEnv, roots, installed` |
| `PUT /api/settings/app` | 局部补丁，可传 `currency, scanIntervalSec, includeWsl, wslDistros, skipSyncedDistros, hiddenTools, hiddenQuotaCards, hiddenHistoricalQuotaCards, hiddenQuotaTools, workspaceAliases` 和上述额度配置补丁字段。返回 `{ok, reloaded, app, sources}`。设备显隐用 `PATCH /api/remote-node/peer-state` |
| `GET /api/wsl/distros` | `{supported, includeWsl, skipSyncedDistros, selectedDistros, distros}`，结合可达性和对端覆盖关系检查重复采集 |
| `PUT /api/settings/wsl` | `{includeWsl, wslDistros?, skipSyncedDistros?}` → 同应用设置补丁。WSL 开关、发行版选择、跳过已同步来源或扫描间隔改变时 `reloaded` 为真，不表示重扫完毕 |
| `PUT /api/settings/ui` | `{hiddenTools?, workspaceAliases?}` → `{ok, hiddenTools, workspaceAliases}`。按完整 UI 设置保存，省略集合会使用空默认值，不是局部补丁 |
| `GET /api/workspace-aliases` | `{aliases: 键值映射}`，只改展示名，不改变查询用的 `workspaceKey` |
| `PUT /api/workspace-aliases` | 请求体直接是 `{"工作区键":"显示名"}`，**不包 `aliases`**；替换整张映射、保留隐藏工具，响应同 UI 保存 |
| `PUT /api/settings/pricing` | `{fxRate, customPrices?, modelAliases?}` → `{ok, fxRate, customPrices, modelAliases}`。完整替换，省略集合会清空；未配置价格路径 `400 pricing_not_configured` |

[应用补丁](../crates/dm-server/src/app_settings.rs) 的 `kimiQuotaAccount` 为 `{accountKey,label,apiKey?}`，`removeKimiQuotaAccount` 为账号键。此处使用配置键，不加 `kimi:`；长度 1–64，以小写字母或数字开头，只含小写字母、数字、`._-`，不能为 `default`。不合法返回 `400 invalid_quota_account`。设置读写失败可能返回 `500 usage_unavailable`。

[价格设置](../crates/dm-core/src/pricing.rs) 的 `fxRate` 必须有限且在 `(0,1000]`，省略会因默认值 0 返回 `400 invalid_fx_rate`。`customPrices[]` 使用 `model, currency, input, output, cacheHit, cacheWrite, cacheWriteLong`，模型名不能为空，币种为空或 USD、CNY（忽略大小写），提供的费率须有限且非负；对应 `400 invalid_custom_price`、`invalid_currency`、`invalid_rate`。`modelAliases` 为字符串映射。保存后用相同筛选重查费用，不用改写历史请求。

### Kimi Code 配置与模型目录

[配置处理器](../crates/dm-server/src/kimi_config.rs) 操作本机 `config.toml`，不是会话文件或额度凭据配置。前五个写操作返回更新后的配置视图。删除前检查引用该项的模型、默认值，不能假定会级联修复。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/kimi-config` | `{exists, configPath, defaultModel, secondaryModel, providers:[{id,providerType,baseUrl,hasApiKey,envKeys,defaultModel}], models:[{alias,provider,model,maxContextSize}], providerTypes}`。能定位 Kimi 根目录但文件不存在时返回 `exists:false` |
| `POST /api/kimi-config/provider` | `{id, providerType, baseUrl?, apiKey?, clearApiKey?, defaultModel?}`。类型取自 `providerTypes`；空密钥保留，`clearApiKey:true` 清除 |
| `POST /api/kimi-config/provider/delete` | `{id, confirm:true}` |
| `POST /api/kimi-config/model` | `{alias, provider, model, maxContextSize?}`。`provider` 为提供方 ID，`model` 非空 |
| `POST /api/kimi-config/model/delete` | `{alias, confirm:true}` |
| `POST /api/kimi-config/defaults` | `{defaultModel?, secondaryModel?}`，省略保留，空字符串移除对应设置 |
| `GET /api/kimi-config/catalog` | `{source, fetchedAt, providerCount, modelCounts, providers}`；本地目录不可用时可返回内置目录，检查 `source` |
| `GET /api/kimi-config/catalog/prices` | `q?, limit?`，默认 80，限制 1–200 → `{source, fetchedAt, items:[{id,name,provider,providerName,inputUsd,outputUsd,contextLimit}]}` |
| `POST /api/kimi-config/catalog/refresh` | 重新获取模型目录 → `{source, fetchedAt, providers}`，不是带计数的 GET 视图；网络失败 `502 catalog_fetch_failed` |

提供方 ID 为 1–64 个 ASCII 字母、数字、连字符或下划线；别名非空、不超过 128 字节、无控制字符且不以 `__` 开头。错误包括 `400 invalid_id`、`invalid_alias`、`invalid_provider_type`、`invalid_spec`、`confirmation_required`，`404 not_found`、`422 parse_failed`、`500 io_error`。

### CC Switch 桥接

[桥接接口](../crates/dm-server/src/ccswitch.rs) 把“暂停”“写入”和“重置水位”分开处理。不要把两个重置端点当作重试按钮。

| 方法与路径 | 请求与响应 |
| --- | --- |
| `GET /api/ccswitch/status` | `{dbPath, dbExists, doraBridgeRows, remoteSyncRows, ledgerRows, conflictDetected, connectedPeers, lastSyncAt, lastError, lastSummary, bridgedDevices, watermarks, settings}` |
| `PUT /api/ccswitch/settings` | `{enabled?, dbPath?, intervalSec?, includeLocal?, allowCoexist?}` → `{ok, settings}`，间隔限制 30–86400 秒；失败 `400` 或 `500 ccswitch_settings_failed` |
| `POST /api/ccswitch/sync` | `{dbPath?, allowCoexist?, includeLocal?}`，使用默认值也需提交 `{}`。返回 `{ok, paused, pauseReason, dbPath, inserted, updated, skippedUnchanged, skippedArchived, skippedWatermark, peerRows, localRows, remoteSyncRows}`。失败 `400 bridge_sync_failed`（含 `message`）或 `500 bridge_failed` |
| `POST /api/ccswitch/reset` | `{dbPath?, confirm:true}` → `{ok, removed}`，清理桥接行；失败 `400` 或 `500 bridge_reset_failed` |
| `POST /api/ccswitch/watermark-reset` | `{confirm:true}` → `{ok, cleared}`，重置本机数据目录的水位账本，不按目标 `dbPath` 选择；失败 `400` 或 `500 watermark_reset_failed` |

两个重置操作缺少确认均返回 `400 confirmation_required`。

## 10. 接口变更与故障定位

修改端点时，先在 [本机路由](../crates/dm-server/src/routes.rs) 或 [独立路由](../crates/dm-server/src/remote_node.rs) 确认入口，再核对处理器的 `Query`、`Path`、`Json`、Serde 字段名和默认值，最后检查 [前端请求封装](../frontend/src/lib/api.ts) 与页面消费方式。新增变更操作应显式检查只读状态，区分补丁和整体替换；代理操作另核对设备可见性、超时和响应限制。先用只读请求记录状态，再在隔离数据目录验证一次变更、失败响应与重新读取的结果。不要把页面缓存、SSE 通知或任务受理当作持久化成功的证据。

| 症状 | 检查点 | 处置 |
| --- | --- | --- |
| `421`、`403 forbidden_origin` 或收到非 JSON | 实际 `url`、`Host`、URI authority、`Origin`、方法、`Content-Type` | 使用当前 `127.0.0.1:端口`，按原方法与字段类型重发；不要先对纯文本调用 JSON 解析 |
| `403 read_only` 或刷新未排队 | `meta.readOnly`、启动环境、`queued` | 旧库仅用于查看；切换到正常实例后再操作。刷新后对照 `revision` 和 `scannedAt` |
| 明细重复、汇总与热力图不一致 | `device` 省略与空值、`view`、`coverage.status`、游标类型、日期与毫秒边界 | 固定筛选重新取首页；使用响应游标，不混用 `offset`。对端只有汇总时不要补造逐笔数据 |
| 扩展编辑后密钥丢失或项目写入被拒绝 | `preserveEnvKeys`、`preserveHeaderKeys`、`authorizedProjects`、`scope` 与 `projectPath` | 从本机备份核对配置；只切换状态用 `toggle`，重新选择已授权的项目目录，强制重取清单 |
| `409 sync_busy`、`update_already_running` 或 `provision_already_running` | 分别查 `/api/sync`、`/api/update/status`、`/api/remote-node/provision/status` | 继续观察既有任务，按 `error`、`stage`、`steps` 处理，不重复启动 |
| 已保存节点但无法访问 | `running`、`listenUrl`、`hasToken`、`error`，再查对端 `enabled`、`visible`、`tunnel`、`unreachable` | `remote_bind_failed` 时检查地址和端口；`peer_hidden` 恢复可见，`peer_disabled` 先启用；修复网络或隧道后调用 `retry` |
| 独立端口 `405`、`503`、`401` | 按方法、并发、令牌顺序检查；即使健康请求也需鉴权 | 使用 GET 而非 HEAD，减少并发，检查令牌是否已轮换；不要在查询串或诊断记录中粘贴令牌 |
| 额度卡片未更新、桥接没有新增行 | 分别看 `lastSampledAt/sampleError/available/reason` 和 `paused/pauseReason/skippedWatermark` | 需要新样本才调用额度刷新；桥接先核对数据库、冲突与水位，不自动执行重置 |
