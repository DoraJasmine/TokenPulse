# HTTP API 参考

服务默认监听 `127.0.0.1:3847`（`--host` / `--port` 可改）。所有 `/api/*` 端点
同时接受 GET 与 POST（除非特别说明），响应统一为
`Content-Type: application/json; charset=utf-8` + `Cache-Control: no-store`。

- **无鉴权、无 CORS 头**：纯本机工具的设计前提，任何跨源请求会被浏览器拦截。
- 几乎所有端点都支持 `?home=<path>` 查询参数覆盖 Kimi 数据目录
  （优先级：query home > 启动参数 `--home` > 自动检测）。
- 错误统一为 `{ "error": "<code>", "message": "..." }` + 对应状态码。

## 端点总览

| # | 端点 | 用途 |
| --- | --- | --- |
| 1 | `GET /api/health` | 健康检查与单进程诊断 |
| 1b | `GET /api/events` | SSE：`hello`、`usage-updated`、`sync-updated`、`sessions-updated`、`quota-updated`、`config-updated` |
| 1c | `GET /api/usage/meta` | 洞察壳层元数据（工具、设备、同步、模型数），可 `?refresh=1` 触发采集 |
| 2 | `GET /api/locale` | 服务端语言探测 |
| 3 | `GET /api/paths` | 数据目录候选与工具检测 |
| 4 | `GET /api/summary` | 核心聚合数据 |
| 5 | `GET /api/settings` / `POST /api/settings` | 读取/保存全局设置 |
| 6 | `GET /api/prices` | 官方价目表 |
| 7 | `GET /api/quota` | 额度（Kimi 在线 / Codex 本地） |
| 8 | `GET /api/tools` | provider 列表 |
| 9 | `GET /api/sync` / `POST /api/sync` | 读取同步配置与最近结果 / 立即执行多设备同步 |
| 10 | `GET /api/sessions` | 会话/工作区列表 |
| 11 | `POST /api/sessions/archive` / `unarchive` | 归档 / 恢复 |
| 12 | `POST /api/sessions/delete` | 永久删除会话 |
| 13 | `GET /api/sessions/preview` | 安全文本预览 |
| 14 | `POST /api/workspaces/delete` | 删除空工作区 |
| 15 | `GET /api/config` | Kimi config.toml 掩码视图 |
| 16–21 | `/api/config/*` | Provider / 模型别名 / 默认模型 / 副模型管理 |
| 22 | `GET /api/catalog` | models.dev 目录 |
| 23 | `POST /api/catalog/import` | 从目录导入 provider |
| 24 | `GET /api/usage/query` | 行存与对端多维聚合 |
| 25 | `GET /api/usage/records` | 全历史逐请求分页明细 |
| 26 | `GET /api/usage/peer-workspaces` | 对端工作区按范围/工具日汇总 |
| 27 | `GET /api/workspace-aliases` / `POST` | 本机工作区别名读写 |
| 28 | `GET /api/summary` 行存扩展字段 | `storeEnabled` / `rangeModels` / `peerTools` 等 |
| 29 | `GET /api/version-check` / `POST /api/update/apply` / `GET /api/update/status` | 版本检查与一键自更新 |

## 1. GET /api/health

`200`，始终含 `ok: true`。单进程诊断字段：`mode`（`single-process`）、`pid`、`workerAlive`、`lastScanAt`、`lastScanMs`、`lastSyncAt`、`dataVersion`、`usageCache`、`sseClients`。

### GET /api/events

`Content-Type: text/event-stream`。连接后立即发送 `event: hello`，data 为 `{ revision, at }`。之后按事件名推送上面列出的更新通知，只含类型和时间，不含提示词、密钥或会话正文。手动同步期间额外推送 `sync-progress`（`{ stage, step, total }`，`stage` 为 `collect`/`prepare`/`transfer`/`manifests`）。约 25 秒一次注释心跳。有客户端时，主线程每 4 秒比对存储与对端缓存签名，用来发现本进程之外的写入。

### GET /api/usage/meta

给总览/洞察壳层的小 JSON：`storeEnabled`、`scannedAt`、`revision`、`tools`、`devices`、`peerTools`、`sync`、`allModelCount`。`refresh=1` 触发一次采集。与 `/api/usage/query`、`/api/tools`、`/api/sessions`、`/api/mcp`、`/api/skills` 一样支持弱 `ETag`：`If-None-Match` 命中时返回 `304`。

## 1b. GET /api/health 的兼容字段

`ok: true` 保持不变，旧客户端可以只看这一个字段。

## 2. GET /api/locale

按 `Accept-Language` 首段探测（zh* → `zh`，否则 `en`）。

→ `{ "detected": "zh" | "en", "messages": { ...完整 zh/en 词条对象 } }`

## 3. GET /api/paths

→

```json
{
  "current": "C:\\Users\\you\\.kimi-code",
  "valid": true,
  "candidates": [ { "path": "...", "valid": true } ],
  "tools": [ { "id": "kimi-code", "label": "Kimi Code", "available": true, "home": "...", "creditsOnly": false, "...": "工具元数据" } ],
  "env": { "KIMI_CODE_HOME": null, "KIMI_MODEL_NAME": null }
}
```

候选来自 `KIMI_CODE_HOME`、`~/.kimi-code`、`%USERPROFILE%\.kimi-code`（去重），
逐一用"目录存在且含 `config.toml` 或 `sessions/`"验证。

## 4. GET /api/summary（核心端点）

查询参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `range` | `30d` | `today` / `24h` / `7d` / `30d` / `all`（`7d`/`30d` 为本地日历日含今天；`24h` 滚动；`90d` 仍可读但 UI 已去掉）；非法值回落逐次计算 |
| `tool` | `all` | provider id 或逗号多选。`all`/省略时尊重 `settings.dashboard.hiddenTools`：**单设备**→排除该设备键下隐藏工具；**`device=all`/多设备**→保留 `tool=all`，按 `(device,tool)` 过滤记录与日桶（例：`wsl:codex` 只去掉 WSL 的 Codex）。显式 `tool=` 覆盖排除。空列表或 `__hidden__` → 空聚合（不回落 `all`） |
| `refresh` | — | `refresh=1` 强制重扫（绕过 15s 采集缓存与聚合缓存） |
| `device` | `all` | `all`=本机+全部 peer；`local`=仅本机；其他值须为 peer 设备名（亦可逗号多选） |

响应（节选）：

```json
{
  "valid": true,
  "home": "...",
  "scannedAt": 0,
  "fromCache": false,
  "meta": { "<toolId>": { "filesScanned": 0, "linesSeen": 0, "recordCount": 0, "duplicatesSkipped": 0, "errors": [] } },
  "range": "30d", "tool": "all",
  "tools": [ /* provider 列表 */ ],
  "byTool":  [ { "id": "kimi-code", "label": "...", "color": "#22c55e", "requests": 0, "totalTokens": 0, "costCny": 0, "credits": 0, "...": "" } ],
  "stats": {
    "totals": { "requests": 0, "inputOther": 0, "output": 0, "inputCacheRead": 0, "inputCacheCreation": 0, "costCny": 0, "credits": 0, "totalTokens": 0, "cacheHitRate": 0 },
    "daily":  [ { "date": "2026-10-24", "...": "同 totals + cacheHitRate" } ],
    "dailyByModel": { "dates": [], "totals": [], "series": [ { "key": "kimi-code\0k3", "label": "K3", "modelDisplay": "...", "values": [] } ] },
    "models": [ { "model": "...", "modelDisplay": "...", "requests": 0, "totalTokens": 0, "costCny": 0, "costEstimated": false, "cacheHitRate": 0 } ],
    "recent": [ /* 最近 500 条，字段裁剪 */ ],
    "recentTotal": 0, "recentLimit": 500
  },
  "toolEvents": { "byName": { "WebSearch": 3 }, "total": 3 },
  "device": "all",
  "devices": [ { "id": "local", "label": "本机", "available": true } ],
  "sync": { "enabled": false, "peers": [] },
  "heatmap": { "weeks": 53, "start": "...", "end": "...", "maxTokens": 0, "cells": [ { "date": "...", "dow": 0, "weekIndex": 0, "requests": 0, "totalTokens": 0, "costCny": 0, "cacheHitRate": 0, "level": 0 } ], "monthLabels": [ { "weekIndex": 0, "label": "10月" } ] },
  "heatmaps": { "7d": { "...": "近 7 天，周列与强度重算" }, "30d": { "...": "近 30 天" }, "1y": { "...": "同 heatmap" } },
  "dailyTrends": { "7d": { "daily": [], "dailyByModel": {} }, "30d": { "daily": [], "dailyByModel": {} } },
  "allModels": [ /* 全时期模型行，含 display 换算后 cost */ ],
  "allModelCount": 0,
  "rangeTotals": { "today": 0, "7d": 0, "30d": 0, "all": 0 }
}
```

要点：

- 无任何工具数据目录时返回 `200 { "valid": false, "home": "...", "tools": [],
  "message": "No AI tool data directories found" }`。
- 聚合缓存 key = `scannedAt|deviceKey|tool`；一次计算 4 个 range + 热力图；
  缓存超过 32 条整体清空。`heatmaps` 和 `dailyTrends` 让图表范围独立于顶部统计范围，
  前端切换时不需要重新扫描。
- peer 记录来自**磁盘缓存**（`~/.doramonitor/remote-cache/`），请求路径永不阻塞
  网络；peer 合成记录的请求数保留原始日汇总值。
- 成本字段：内部 `costCny`（CNY 账本），API 输出层按设置币种换算
  （`stats.models[].cost`、`allModels[].cost` 等已按显示币种给值）。

## 5. GET/POST /api/settings

- GET → 设置视图（结构见[配置与设置](./configuration.md)）；不返回 `sync.webdav.password`，以 `sync.webdav.hasPassword` 表示是否已保存密码。POST 响应同样脱敏。
- POST：body 与当前设置**浅合并**，`dashboard`、`quotaEstimation` 与 `sync` 段深合并；
  `sync.local`、`sync.ssh`、`sync.webdav`、`sync.privacy` 各自 merge。保存后 `invalidateCollect()` + `collect({force:true})`——
  **所有设置立即生效，无需重启**。
- 校验失败 → `400 { "error": "invalid_settings", "message": "..." }`。

## 6. GET /api/prices

→

```json
{
  "prices": [ {
    "id": "kimi-k3.1-pro", "cacheHit": 1.3, "cacheWrite": 13.0, "cacheWriteLong": 26.0,
    "cacheWritePeriod": "5min", "cacheWriteLongPeriod": "1h", "input": 13.0, "output": 68.0,
    "context": 1048576, "estimated": false, "period": null,
    "nativeCurrency": "CNY", "unit": "CNY / 1M tokens",
    "sourceUrl": "https://platform.kimi.com/docs/pricing/chat",
    "display": { "currency": "CNY", "symbol": "¥", "cacheHit": 1.3, "cacheWrite": 13.0, "cacheWriteLong": 26.0, "input": 13.0, "output": 68.0 }
  } ],
  "currency": "CNY", "currencySymbol": "¥", "fxRate": 6.67, "customPrices": []
}
```

- DeepSeek 模型会输出两行：`period: "peak"` 与 `period: "offPeak"`。
- `cacheWrite` 仅在官方单列缓存写入价时提供数值；未单列时为 `null`，前端显示 `—`，不代表免费。
- 双档写入模型另返回 `cacheWriteLong`、`cacheWritePeriod`、`cacheWriteLongPeriod`：Kimi/Claude 为 5min/1h，OpenAI 为 30m/12h；价目表在同一列分两行展示。
- `display.*` 已按用户币种换算好，前端直接展示。
- `estimated: true` 的行界面显示「估算」徽标。

## 7. GET /api/quota 与等效容量历史

参数：`refresh=1` 强制；`tool`（`kimi-code` 默认 / `codex`）；`accountKey` 可选，必须与当前
账号匹配，多账号场景缺失时返回 `account_required`，不匹配时返回 `account_unavailable`。Kimi 支持
`scope=all-clients|kimi-code-only`，Codex 支持 `scope=all-clients|codex-only`；未传时分别读取
`quotaEstimation.kimiCodeOnly` / `quotaEstimation.codexOnly`。

- `tool=kimi-code`：调用 Kimi 在线 usages API（`https://api.kimi.com/coding/v1/usages`，
  凭据在 `<home>/credentials/kimi-code.json`，过期自动刷新）。每个 home 独立缓存 60s。
  配置了 Kimi Code Console 的 API Key（`settings.kimiApiKey`，或账号级 `quotaAccounts[].apiKey`，
  账号级优先）时，跳过凭证文件直接以 `Bearer <api-key>` 调用同一端点——该端点同样接受
  Console API Key，响应结构不变，响应额外携带 `source: "api-key"` 标记。
  `GET /api/quota/accounts?tool=kimi-code` 返回配置的账号（不含 home）；额外账号仅开放官方额度、
  采样和历史，`capacity=null`，账号用量归属未可靠映射前禁用估算与校准。
- `tool=codex`：读取本地 rollout、同步缓存及主动轮询的 `rate_limits` 快照，采用
  `fetchedAt` 最新的一份。主动轮询使用本机 Codex 登录态请求 `wham/usage`，60s 节流。
- 无数据：`200 { "available": false, "reason": "no_data", "windows": [], "tool": "codex" }`
- 正常：`{ "fetchedAt": 0, "tool": "kimi-code", "available": true,
  "windows": [ { "kind": "session|weekly", "label": "5-hour", "usedPercent": 42.0,
  "resetsAt": "ISO 时间" } ], "capacity": { ... } }`
- 凭据失效：`reason: "token_expired" | "no_credentials" | "http_<status>"`。

`capacity` 包含 `tool`、`accountKey`、`usageScope`、`generatedAt`、`targets`、`longTermTargets`、
`maxima` 和 `calibrations`；`provider` 为旧客户端兼容字段，新前端不得依赖。**删除计划：随大版本逐步移除**，顺序为：① peer 摘要停止发送双字段 → ② 端点下线旧 `provider` 请求参数 → ③ 删除响应中的 `provider` 字段；每步独立发布。`targets` 固定覆盖
`session` / `weekly` 与缓存命中率 `0.85 / 0.90 / 0.95 / 0.98` 的组合；每项包含 `fullWindowTokens`、
`fullWindowCostCny`、`confidence`、`confidenceScore`、`confidenceReasons`、`method`、`sampleCount`、
`outlierCount`、`dataRange`、`modelMix` 和 `observations`。
每个 observation 包含起止时间、额度增量、实际 Token、CNY、缓存命中率及各模型 Token 组成。
费用密度显著偏离中位数的区间会被剔除，不计入 `observations`；此时 `outlierCount` 大于 0，
且 `confidenceReasons` 包含 `outliers_excluded`。`fullWindowCostCny` 主值按加权总费用 ÷ 加权总额度
消耗 ×100 计算，`lowCostCny` / `highCostCny` 使用逐区间容量的 25% / 75% 加权分位数。
人民币是 API 刊例价等效价值，不是真实账单。稀疏样本可用价格弱先验推算缺失档位，并标记
`modeled` / `extrapolated` 和低置信度。数据不足时数值字段为 `null` 或缺省，不能当作官方额度或
精确的零。`maxima` 仅记录完整覆盖、非外推且中高置信度的结果。`longTermTargets` 和
`estimateKind=long-term` 历史查询为兼容旧客户端与既有历史暂时保留；长程功能已退役，界面不再展示，
后台不再产生新的长程定期测算，既有历史文件不删除、不迁移。

`GET /api/quota/capacity/history` 查询参数为 `tool`、`accountKey`、`scope`、`window`、
`cacheHitRate`、`estimateKind`、`minConfidenceScore`、`limit`（默认 30，最大 200）和 `offset`，返回
`{ "history": [...], "total": 0, "limit": 30, "offset": 0, "tool": "codex" }`，按最新记录优先分页。
旧 `provider=openai|kimi` 在兼容期仍可使用；同时传 tool/provider 但语义冲突时返回
`400 conflicting_tool_provider`，未知工具返回 `400 unsupported_tool`。有新观测终点的测算结果追加到
`history.jsonl`，不设置 30 条上限；记录包含完整起止时间、上一次区间结束时间、观测区间、
模型结构、触发方式和算法元数据。`calculationStartAt` / `calculationEndAt` 是本次连续结算区间，
`dataRange` 是截至终点参与估算的有效观测范围，可能早于本次起点；`observations` 只包含本次区间的展示明细。
四个缓存档共用同一等效金额基准，
缓存档只改变 Token 换算所用的命中率和模型结构。界面按一次测算批次并列展示四个缓存档，不会拆成四套历史。

`GET /api/quota/samples` 查询参数为 `tool`、`accountKey`、`window`、`changesOnly=1`、`limit`
（默认 50，最大 200）和 `offset`，返回 `{ "samples": [...], "total", "limit", "offset", "tool" }`。
旧 `provider` 的兼容与冲突规则同历史接口。原始额度样本每 60 秒记录并保留 90 天；
`changesOnly` 仅在界面查询时过滤重复百分比和重复重置时间，不减少原始采样。
趋势图可传 `range=24h` 或 `range=7d`。此模式返回 `{ start, end, samples, tool }`，
其中 `start`、`end` 是毫秒时间戳，`samples` 按时间升序包含该范围的原始采样点，
保留百分比相同的样本以判断采样中断。此模式忽略 `changesOnly`、`limit` 和 `offset`。

`POST /api/quota/capacity/calibration` body：
`{ "action": "start|end|cancel", "tool": "kimi-code|codex", "accountKey": "...",
"scope": "all-clients", "window": "session|weekly" }`。旧 body.provider 仍兼容，冲突时同样返回 400。
`start` 刷新额度并记录精确起点；若已有
进行中的起点，先结算可用的上一段并以 `trigger=reanchor` 写入历史，再开始新段。`end` 要求至少
5 分钟、10K 有效 Token、额度增长 1 个百分点且 peer 覆盖完整，随后立即重算；没有显式起点时
从上次测算终点续算并标记 `trigger=manual-end`。`cancel` 放弃进行中的区间。校验失败保留起点。

Web 服务每 60 秒采样。5h/7d 标准测算分别有独立锚点：1 小时且增长 4%，或增长 10% 时触发；
失败或无有效结果保留重试锚点。普通读取只更新展示和缓存，不写历史；算法版本变化会立即使旧缓存失效。
长程定期调度已停用，旧长程锚点不会再触发计算。

## 8. GET /api/tools

→ `{ "tools": [ { "id", "label", "color", "creditsOnly", "home", "available", ... } ], "devices": [ { "id": "local", "label": "本机" }, { "id": "<对端>", "label": "<对端>", "peer": true } ] }`

`devices`（v1.4.3 新增）为轻量设备元数据（本机 + 已缓存对端），供总览首页的设备筛选条使用，无需拉取重型 `/api/summary`。

## 9. POST /api/sync

body 可空。未启用同步 → `400 { "ok": false, "error": "sync_disabled" }`。
强制 collect 后执行 `runSync`：

→ `{ "ok": true, "uploaded": true, "uploadError": null, "downloaded": 2,
"fromCache": false, "peers": ["laptop", "ubuntu"], "error": null }`

同步过程中 `GET /api/sync` 的 `progress` 字段给出当前阶段（`{ stage, step, total }`）。`POST /api/sync/cancel`（body 可空）请求中止正在进行的同步，运行会在下一个阶段边界停下并返回 `{ "ok": false, "cancelled": true, "peers": [] }`，不写同步状态。

## 10. GET /api/sessions

参数：`status`（`active` 默认 / `archived` / `all`）、`workspace`（工作区 id，可选）、`tool`（可选）、`device`（`local` 默认或 peer 名）。

- 须通过 `sessionNode` 门禁；`device≠local` 时本机代理对端只读。
- → 统一形状：

```json
{
  "device": "local", "peer": false,
  "workspaces": [ { "id": "...", "name": "...", "root": "...", "tool": "claude-code",
                    "activeCount": 3, "archivedCount": 0 } ],
  "sessions": [ { "tool": "claude-code", "id": "...", "workspaceId": "...",
                  "title": "...", "projectPath": "...", "createdAt": "...", "updatedAt": "...",
                  "status": "active",
                  "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0, "requests": 0 } } ]
}
```

**绝不返回** `lastPrompt` 或任何未脱敏消息正文（正文仅经 `/preview`）。`tokens` 由 `store.sessionTokenLookup()` 从 SQLite 缓存聚合，未命中行存记录时省略。

另：MCP/Skills 端点支持作用域与对端实时配置：
- `GET /api/mcp?device=&mode=`、`GET /api/skills?device=&mode=`（`mode=manifest|live`）及 `GET /api/hub-peers`；返回按全局（`scope: "global"`）、项目级（`scope: "project"` 含 `projectPath`/`projectName`）与插件/子技能分组，自动过滤工具内置与 `.system` 系统技能，并对账实时开关状态。
- 写接口（`POST /api/mcp*`、`POST /api/skills*`）支持携带 `scope`（`"global" | "project"`）、`projectPath` 与 `?device=<peer>`：本机回环写入始终放行，跨主机对端写入受 `sessionNode.allowRemoteRead && sessionNode.allowRemoteConfigWrite` + `X-Dora-Session-Token` 双重门禁保护；`manifest` 快照模式维持只读。

## 11. POST /api/sessions/archive 与 /api/sessions/unarchive

body：`{ "workspaceId": "wd_...", "sessionId": "session_..." }`
归档 = 移动到 `sessions/.kcd-archive/<wd>/<session>/`；恢复 = 反向移动并补写
`session_index.jsonl` 最小条目。成功后采集缓存失效。
错误：`404 not_found`、`400 invalid_workspace / invalid_session / path_escape`、
`409 exists`（目标已存在）。

## 12. POST /api/sessions/delete

body：`{ "workspaceId", "sessionId", "status": "active|archived", "confirm": true }`
—— **`confirm !== true` → `400 { "error": "confirm_required" }`**。
整目录移除磁盘数据并清理 `session_index.jsonl` 对应行。

## 13. GET /api/sessions/preview

参数：`workspaceId`、`sessionId`、`status`、`tool`、`device`、`full`（`1` 时完整加载消息与文本，详情页默认传入）、`limit`。

→ `{ "workspaceId", "sessionId", "status", "workDir", "createdAt",
"updatedAt", "messageCount": 0, "truncated": false,
"messages": [ { "role": "user|assistant|system", "time": 0, "text": "..." } ] }`

默认有界预览上限 80 条消息 / 2500 字符每条；传入 `full=1` 时提升至安全上限（5000 条消息 / 100000 字符每条）。疑似密钥仍整段替换为
`[redacted: possible secret content]`。重建与脱敏规则见[会话管理](./sessions.md)。

## 14. POST /api/workspaces/delete

body：`{ "workspaceId": "wd_...", "confirm": true, "force": false }`

- 仍有会话 → `409 { "error": "not_empty", "activeCount": n, "archivedCount": m }`
- 有非会话残留文件且未 `force` → `409 { "error": "not_empty", "leftovers": ["..."] }`
- 成功后从 `workspaces.json` 移除并记入 `deleted_workspace_ids`。

## 15–21. Kimi config.toml 管理

| 端点 | body / 参数 | 说明 |
| --- | --- | --- |
| `GET /api/config` | — | 掩码视图：`api_key` → `has_api_key` 布尔；`env` → `env_keys` 键名；`__` 前缀别名隐藏 |
| `POST /api/config/providers` | `{ id, type, apiKey, baseUrl, defaultModel }` | 创建时 type 必填；空串字段删除 |
| `DELETE /api/config/providers/:id` | — | 级联删模型别名、清 default/secondary 引用 |
| `POST /api/config/providers/:id/models` | 模型定义（`model|name` 之一 + `provider|provider_id|base_url` 之一；**`max_context_size` 必须为正整数**） | 保存模型别名 |
| `DELETE /api/config/models/:alias` | — | 删除别名 |
| `POST /api/config/default-model` | `{ "alias": "..." }`（空串清除） | |
| `POST /api/config/secondary-model` | `{ model, default_effort, ... }`（空 model 清除） | 副模型（实验特性） |

写操作流程统一为 读 → 改 → 原子写（先备份 `<config.toml>.kcd-bak`，临时文件
mode 0600，rename 替换），并保留 hooks/permission 等未知段。

错误码映射：`not_found`→404；`no_models`→422；`invalid_toml / read_failed /
write_failed / catalog_missing`→500；其他 `invalid_*`→400。成功一律 `200` 返回
**新的掩码视图**。

## 22. GET /api/catalog

参数：`refresh=1` 强制拉取。三级回退：models.dev 在线镜像 → 磁盘缓存
（`~/.kimicode-dashboard/catalog-cache.json`，沿用上游项目历史路径，兼容 `fetched_at` 蛇形命名）→
内置快照（`src/data/builtin-catalog.json`，193 provider / 7243 模型）。

→ `{ "source": "remote|cached|builtin", "fetchedAt": 0,
"providers": [ { "id", "name", "api", "type", "models": [归一化后的可用聊天模型] } ] }`

模型归一化：剔除 embedding / deprecated / 非文本输出；capabilities 顺序固定为
`image_in, video_in, audio_in, thinking, tool_use, dynamically_loaded_tools`；
`reasoning_options` 解析为 `supportEfforts / offEffort / alwaysThinking`。

## 23. POST /api/catalog/import

body：`{ "providerId", "apiKey", "baseUrl", "defaultModel }`。
原子写入 config.toml：创建 `[providers.<id>]` + 为每个可用模型建别名
（含 capabilities / efforts 元数据），可选设置 default_model。
错误：`404 not_found`（provider 不在目录）、`400 invalid_id`、`422 no_models`。

## 通用错误与限制

| 项 | 值 |
| --- | --- |
| 请求体上限 | 1,000,000 字节（超限 `body_too_large` 并断开连接） |
| 非法 JSON | `invalid_json` |
| 未知 API 路径 | `404 { "error": "not_found" }` |
| 未捕获异常 | `500 { "error": "internal_error", "message": "..." }` |
| 静态文件越界 | `403 Forbidden` |
| SPA 回退 | `/quota`、`/sessions`、`/models` 及其子路径（不含 `.`）→ `index.html` |

## 24. GET /api/usage/query（v1.1.0 新增）

行存与同步对端的多维聚合。参数（均可选）：`range`（today/**24h**/7d/**14d**/30d/90d/all，默认 30d；`today`/`7d`/`14d`/`30d` 为**本地日历日**窗口（含今天共 N 日）；`24h` 为滚动最近 24 小时，按记录时间过滤并填充小时序列）、`from`/`to`（**epoch 毫秒**的精确自定义窗口 `[from, to)`，精确到分钟，优先于 `range`/`start`；窗口 ≤48 小时时返回按小时序列（`hourly` / `hourlyByTool` / `hourlyByModel`），更长则保持按天；与 `day` 同传时取交集）、`start`/`end`（`YYYY-MM-DD` 自定义区间，优先于 range）、`day`（单日，等价 start=end 并填充 hourly；洞察页用其筛选下方三表而不再弹当日明细层）、`device`（`local` 默认 / `all` / 具体对端设备名；**逗号分隔多选**，如 `local,box`）、`tool` / `workspace` / `model` / `resolved`（均可 **逗号分隔多值**，维内 OR）。`tool=all` 时：单设备按该设备的 `hiddenTools` 收窄 `tool=`；合并/多设备则本机用 `local:` 排除、对端合并按各 peer 键过滤（`usage-merge` 的 `hiddenTools` 参数）。`tool=__hidden__` 或剥光后空列表 → 空结果，禁止回落全库。`perRange=1`（同时返回 today/7d/30d/all 四组 totals）、`prev=1`（同时返回等长的上一周期总量 `previous`，见下）。

响应：`totals`、`perRange?`、`previous?`（`prev=1` 时给出**环比**窗口：与当前窗口等长、紧邻其前；日历窗口回退同样的天数，毫秒窗口（`today`/`24h`/`from`+`to`）回退同样的毫秒数；`range=all` 或仅选对端工作区时不返回；`totals` 与当前 `totals` 同口径，含本机与已同步的对端日汇总）、`daily[]`、`hourly[]`（本机单日下钻，或 `today`/`24h` 小时窗；行含 `hour`/`day?`/`label`，轴从窗口起点零填充至当前小时）、`dailyByTool`（`{ dates[], totals[], series[] }`——连续日期零填充，**日期轴最多 90 个本地日历日**，供热力/趋势；`series[].values` 为每工具 token 序列、`valuesCost` 为费用序列）、`dailyByModel`（同形，按模型 Top 序列 +「其他」；洞察趋势「按模型」）、`hourlyByTool?` / `hourlyByModel?`（`today` 为当地 0 点→现在，`24h` 为滚动窗；`{ labels[], series[] }`，与 `hourly` 的 `label` 轴对齐）、`tools[]`（每工具聚合：`tool`/`label`/`color`、token 四分、`cost`、`cacheHitRate`、`cacheSaved`）、`sessions`（`{ total, byTool }`，按工具去重 session id；对端仅请求窗口内有 session 明细）、`models[]`（按 `modelResolved` 跨工具合并；含 `tool` 主工具、`tools[]` 全部使用工具、`cacheHitRate`、`cost`、`cacheSaved`）、`workspaces[]`（含 `tools[]` 贡献工具拆分）、`peerMerged?`（含 `requestDetail` 时表示对端工作区由 v7 请求级聚合）。`range=all` 时 `totals` / `daily[]` / `tools[]` / `models[]` 等仍为**全历史**；仅 `dailyByTool` / `dailyByModel` 日期轴封顶 90 天。金额字段同时提供内部 `costCny` 与展示币种 `cost`；`totals.cacheSaved` 与 `tools[].cacheSaved` 为**缓存节省**（缓存读取 × (输入价 − 缓存价)，查询时按 resolved 计价身份计算，对端请求级记录按 std 档估算）。

多设备口径（`device=all` 或对端）由 `src/usage-merge.js` 合并：对端数据并入 totals/daily/tools/dailyByTool/models/sessions，保证 `totals = Σtools`；24h 窗口内对端请求级记录按本地小时分桶并入 `hourly`/`hourlyByTool`。**仅选对端工作区**（`workspace=peer:<hash>` 或多值且全为 peer）时走 `mergePeerRequestDetail`，由近窗 `requests[]`（含 `w`）填充工具/模型/日序列；旧对端无 `w` 则明细为空并降级提示。

## 25. GET /api/usage/records（v1.1.0 新增）

全历史逐请求分页明细。参数：`from`/`to`（epoch ms）、`tool`、`workspace`、`model`、`resolved`、`device`、`limit`（≤500）、`offset`（`tool`/`workspace`/`model`/`device` 支持逗号多值）。响应：`rows[]`、`total`、`limit`、`offset`；对端工作区无请求级行时可能带 `peerWorkspaceNoRequestDetail`。对端逐请求仅近 7 日窗（同步摘要 `requests[]`），窗外不伪造。

## 26. GET /api/usage/peer-workspaces（v1.1.0 新增）

对端工作区日汇总（同步协议 v4 的 `wsDaily` 聚合）。参数：`device`（`all` 或对端设备名；`local` 返回空数组）、`tool`（`all` 或具体工具 id）、`range`（`today`/`7d`/`14d`/`30d`/`90d`/`all`，默认 `all`，按与 `/api/usage/query` 一致的本地日历起点过滤）、`from`/`to`（epoch 毫秒，按其所在本地日历日过滤，优先于 `range`）。响应：`rows[]`，每行含 `key`（`peer:<hash>`）、`workspaceName`（对端真实目录名，v4 `wsNames`）、`daily`（含 `i/o/cr/cc/c/req/credits`）、`tools[]`、`totalTokens`、`requests`、`costCny`、`cost`。

## 27. GET/POST /api/workspace-aliases（v1.1.0 新增）

工作区别名（仅本机展示，不同步）。GET 返回 `{aliases}`；POST 接收 `{workspaceKey, alias}`，`alias` 为空表示移除。

## 28. GET /api/summary 的行存与对端扩展字段

`storeEnabled`（行存是否可用）、`storeWorkspaces[]`（工作区筛选选项）、`rangeModels`（today/7d/30d/all 四组模型统计，供合并口径的模型筛选）、`peerTools`（当前设备视角下对端同步包含的工具 id 列表）。

## 29. 版本探测与一键自更新

- `GET /api/version-check`：参数 `force=1` 绕过 6 小时缓存。请求 `api.github.com` 失败或超限后回退 `github.com/.../releases/latest` 302 跳转（超时 10 秒）。返回 `{ current, latest, updateAvailable, enabled, releaseUrl, checkedAt, mode }`；`mode` 为 `"source"` 或 `"npm"`。
- `POST /api/update/apply`：body 须含 `{ "confirm": true }`（否则 `400 confirm_required`）。写入初始 `running` 状态并脱离进程启动 `self-update.js --run --port <当前端口> --host <绑定地址>`；若已有进行中更新（`running/fetching/installing/building/restarting`）则返回 `409`。
- `GET /api/update/status`：返回 `{ status, version }`，超过 10 分钟无心跳刷新时判定超时出错。
