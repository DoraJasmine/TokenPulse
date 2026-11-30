# 全量代码审查与修复进度（2026-11-29）

> 状态：**第一轮漏项 + §2 全部 P1/P2 + §3 quota/filter 审查与修复已完成，新增回归/单测已通过，待手动重启服务并按需提交业务代码（未提交）**。
>
> ⚠️ **本地个人文档提示**：本文档仅用于个人追踪审查进度，**不要 `git add` / `git commit` / `git push` 上传仓库**。另请注意 `package.json` 中 `"files"` 包含 `"docs"`，执行 `npm pack` / `npm publish` 前也需确保不打包本文件或先移出工作区。

## 0. 审查方法与范围

- **已完成审查与修复范围**：
  - 后端核心：`src/store.js`、`src/server.js`、`src/usage-merge.js`、`src/aggregate.js`、`src/assumed-cache.js`、`src/sync.js`、`src/collect.js`、`src/tool-visibility.js`、`src/list-filter.js`、`docs/api.md`
  - 前端 usage 域：`web/src/App.jsx`、`web/src/i18n.js`、`web/src/pages/HomePage.jsx`、`web/src/pages/UsageInsightsPage.jsx`、`web/src/components/FilterMultiSelect.jsx`、`web/src/components/usage/UsageFilterBar.jsx`、`web/src/components/usage/ProviderAreaChart.jsx`、`web/src/components/usage/BrandMark.jsx`、`web/src/components/usage/ProviderMark.jsx`、`web/src/components/usage/ModelMark.jsx`、`web/src/lib/filter-prefs.js`、`web/src/lib/heatmap-from-daily.js`
  - Quota 域与边界审查：`src/quota.js`、`src/quota-sampler.js`、`src/antigravity-quota.js`、`src/codex-quota.js`、`src/tool-quota-service.js`、`src/quota-accounts.js`、`src/quota-tool.js`、`web/src/lib/quota-cache.js`、`web/src/lib/quota-device.js`、`web/src/lib/quota-lite-overview.js`、`web/src/pages/QuotaDetailsPage.jsx`、`web/src/components/QuotaCard.jsx`、`web/src/pages/ToolsSettingsPage.jsx`
  - 测试补齐：`test/review-regressions.test.js`、`test/frontend-libs.test.js`

## 1. Pass-1 修复与续审补漏（全部已完成）

### 后端 Pass-1 + 补漏

| 文件 | 修复 |
| --- | --- |
| `src/store.js` | **models[].credits 双倍计数**：删除 `addTotals(m, mp)` 后重复的 `m.credits += cell.credits`。 |
| `src/store.js` | **perRange 性能**：合并为单次 day 粒度扫描 + 内存按 `day >= cutoff` 汇总，并补齐 perRange 行的 `cacheSavedCny`。 |
| `src/store.js` | **索引迁移 v4**：新增 `idx_rec_day`、`idx_rec_time`。 |
| `src/store.js` | **groupedCells legacy 查询加固**：legacy 分支改为显式按天粒度构建 where/group。 |
| `src/store.js` | **recordsPage model 过滤**：改为与 `filterSql` 一致的 `(model IN (…) OR model_resolved IN (…))`。 |
| `src/server.js` + `src/usage-merge.js` | **mergeRecordsPage device=all 分页**：无对端分支引入 `localPageOffset` 按相对偏移切片；服务端 fetchLimit 提升以覆盖混排窗口。 |
| `src/aggregate.js` | **aggregateByTool timing NaN**：行初始化改为 `...emptyTotals()`，避免 `durMs/ftMs/latMs` 为 `undefined` 导致 `NaN`。 |
| `src/aggregate.js` | **aggregateFromBuckets 重算配置对齐**（补漏）：`applyAssumedCacheToAggregate` 回调（`reprice` 与 `savedRateFor`）在传入 `fxRate` / `customPrices` 时透传使用，不再硬写 `{ skipSettings: true }`（`aggregate()` 保持 `{ skipSettings: true }`）。 |
| `src/assumed-cache.js` | **缓存节省与工具增量**：`applyAssumedCacheToAggregate` 新增 `savedRateFor` 回调与 `collectAssumedDeltaByTool(models)`。 |
| `src/aggregate.js` ×2 + `src/usage-merge.js` | 三处 `applyAssumedCacheToAggregate` 调用传入 `savedRateFor`。 |
| `src/server.js` | **byTool 事后修正**（补漏完成）：`collectAssumedDeltaByTool` 此前只 import 未在 `byToolRange` 调用；现已应用到 `/api/summary` 的 `byToolRange` 行（`inputOther/inputCacheRead/costCny/cacheSavedCny` + `totalTokens` 重算），消除 totals 与 ΣbyTool.cost 分歧。 |

### 前端 Pass-1 + 补漏

| 文件 | 修复 |
| --- | --- |
| `web/src/pages/UsageInsightsPage.jsx` | **hourly 图点击与 usageLoading 修复**（补漏）：修正此前壳转义丢反斜杠导致的 `/^d{4}-d{2}-d{2}$/`，恢复为 `/^\d{4}-\d{2}-\d{2}$/`；规范 `!insightsActive \|\| !storeEnabled` 早退分支 `setUsageLoading(false)` 缩进。 |
| `web/src/pages/HomePage.jsx` | **限额预热与明细表性能**（补漏）：统一换行符为 LF；`loadLimitsEntries(t)` `useEffect` 依赖补入 `t`；将 `modelTotal` 提为顶层 `useMemo`（移出 `modelRows.map()` 渲染循环）；`usageQueryCache` 维持 12 条容量上限。 |
| `web/src/components/usage/ProviderAreaChart.jsx` | **focusKey/hover 重置与编码修复**（补漏）：保留 `seriesKeySig` 重置效果；将字面量 `0x00` NUL 字节替换为 `"\u0000"`，消除二进制文件判定与潜在解析问题。 |
| `web/src/components/usage/ModelMark.jsx` | 品牌正则覆盖 `o[134]`（已保留，并并入 `BrandMark` 公共组件）。 |

## 2. §2 P1 & P2 修复清单（全部已完成）

### P1

- **`src/usage-merge.js` `mergePeerRequestDetail`**：
  - `dailyByTool.series` 已补齐 `valuesCost`。
  - `dailyByModel` 查找与 `topKeys` 统一对 `modelResolved || model` 做小写化（`String(m.modelResolved || m.model || "").toLowerCase()`）。

### P2 后端（8/8 已完成）

1. **`src/usage-merge.js` `mergePeerUsage`**：接入 `timingMs` 与 `timingAverages`（`zero()` 含 `durMs/ftMs/latMs`，`add()` 合并对端耗时，`totals` / `daily` / `models` 均重算 `avgTtft/avgLatency/avgSpeed`）。
2. **`src/store.js` `singleDay` 小时查询**：已套用 `assumeKeys` + `rewriteCellAssumedCache` + `cacheSavedCny` + `cacheHitRate`，与同日汇总口径一致。
3. **`src/store.js` `recordSig` 去重与迁移 v5**：新增迁移 v5（`unique-record-sig`），先按 `(tool, sig)` 保留 `MIN(id)` 去重再创建 `CREATE UNIQUE INDEX IF NOT EXISTS idx_rec_sig ON usage_records(tool, sig)`；`recordSig(rec)` 纳入 `rec.nativeId || ""` 并将前缀升级为 `fp13:`。
4. **`src/sync.js` `peerRecordsCached()` 缓存**：按 `(cacheDir, 排序后文件名 + mtimeMs + size, fxRate + customPrices)` 做 memoization（返回 `.slice()` 避免外部原地修改），新增 `invalidatePeerRecordsCache()` 并在 `savePeersToCache()` 的 `finally` 中失效缓存。
5. **`src/collect.js` 采集失败可观测性**：`catch (err)` 记录 `console.warn` 并将错误写入 `meta.errors`（即使 `cache.byTool` 已有旧缓存也显式上报，替换旧 `_collectFailure` 逻辑）；`invalidate()` 时清理 `cache.stamps.clear()`。
6. **`src/server.js` `POST /api/settings` 异步重扫**：请求处理器先同步调用 `invalidateCollect()` 后立即返回，通过 `scheduleSettingsRescan()`（`setImmediate`）在后台预热扫描。
7. **`src/server.js` + `src/store.js` `hiddenTools` 保留历史工具**：新增并导出 `store.distinctTools()`；在 `/api/summary`、`/api/usage/query`、`/api/usage/records`、`/api/usage/peer-workspaces` 中通过 `knownToolsFor()` 合并 `TOOL_IDS()`、`store.distinctTools()` 与当前采集/对端工具 ID，避免隐藏列表导致已下线历史库表工具丢失。
8. **`docs/api.md` 口径文档化**：在第 343 行明确注明 `sessions.total` 为各工具独立非空 session 计数的累加和（跨工具近似值）。

### P2 前端（10/10 已完成）

1. **`web/src/pages/UsageInsightsPage.jsx`**：将 `dailyTrend` 包入 `useMemo`。
2. **`web/src/pages/UsageInsightsPage.jsx`**：新增 30 秒 `agoTick` 定时器刷新 `"x 分钟前"` 显示。
3. **`web/src/components/FilterMultiSelect.jsx` + `UsageFilterBar.jsx` + `HomePage.jsx` + `web/src/i18n.js`**：为 `FilterMultiSelect` 增加 `clearLabel` prop，在 `i18n.js` 中补全 `filterClear` 与 `filterSearch` 键值并由上层传入本地化文案。
4. **`web/src/App.jsx`**：补充 `parsePath`、`history.pushState`（路径变化时推送）与 `window` `popstate` 监听，支持浏览器前进/后退切换页面。
5. **`web/src/App.jsx` + `UsageInsightsPage.jsx` + `web/src/lib/filter-prefs.js`**：全量 `localStorage` 读写包 `try/catch`（`App.jsx` 的 `readStorage`/`writeStorage`、`UsageInsightsPage.jsx` 的 `kcd_trend_dim`、`filter-prefs.js` 的 legacy keys）。
6. **`web/src/lib/heatmap-from-daily.js` + `src/aggregate.js`**：`heatmapFromDaily`、`buildHeatmap`、`buildHeatmapFromDaily` 均改用 UTC 日历日差（`Date.UTC(...)`）计算 `weekIndex`，修复 DST 时区周列漂移。
7. **`web/src/i18n.js`**：移除全部 6 个被遮蔽的重复键（`zh`：`aliasHint`、`workspace`；`en`：`filterRange`、`tool`、`aliasHint`、`workspace`），已验证零重复键。
8. **`web/src/pages/UsageInsightsPage.jsx`**：将手搓 `.replace(...)` 统一替换为 `fill()`。
9. **`web/src/components/usage/ProviderAreaChart.jsx`**：删除无引用者的 `@deprecated export const CHART_COLORS`。
10. **`web/src/components/usage/BrandMark.jsx` + `ProviderMark.jsx` + `ModelMark.jsx`**：抽出公共 `BrandMark` 与 `resolvePublicAssetUrl`，统一 `aria-hidden={!title}`、`role={title ? "img" : undefined}` 及 SVG `<title>` 无障碍属性。

## 3. §3 Quota 域与 `list-filter.js` 审查结论及修复（已完成）

### 已审已修项

- **`src/quota.js`**：
  - `refreshAccessToken(home)` 增加 `inflightRefresh` 并发合并，防止多请求同时刷新旋转 refresh token 导致竞态失效。
  - `refreshAccessTokenOnce` 与 `fetchUsagesWithBearer` 的超时定时器统一加 `try/finally` `clearTimeout(timer)`。
  - API Key 缓存键改为经 trim 后计算的 SHA-256 `apiKeyFingerprint`。
  - OAuth 凭证在无有效 `expires_at` 或提前吊销触发 401 时，自动执行一次刷新并重试。
- **`src/quota-sampler.js`**：
  - `startQuotaSampler` 调用 `fetchQuota(...)` 时传入 `apiKey: account.apiKey || settings.kimiApiKey || null`，使仅配置 Kimi API Key 的用户也能正常采样限额历史。
- **`src/list-filter.js` + `src/usage-merge.js`**：
  - `resolveDeviceScope` 对 `deviceParam` 先 `trim()`，纯空白按 `local` 处理。
  - `mergeRecordsPage` 将不安全的 `device.includes("local")` 替换为 `resolveDeviceScope(device).includeLocal`，修复类似 `"localhost-mac"` 对端名误判为包含本机的问题。
- **`src/antigravity-quota.js`**：
  - 已审查无越界问题；`bucketMeta` 中的 `"5 小时"` / `"每周"` 保留原样（`test/antigravity-quota.test.js` 显式断言）。
- **`web/src/lib/quota-cache.js`**：
  - `!lite` 缓存条目的键按 `usageScope` 与 `deviceScope` 双维度隔离；`!lite` 写入时即使 `!quota.available` 也同步更新 `lite` 槽位。
- **`web/src/pages/QuotaDetailsPage.jsx`**：
  - `enrichOverviewEstimates` 合并 `{ ...full, capacity: full.capacity || null }`；组件卸载时取消未决概览请求；若当前 `tab` 被设置隐藏则自动重置回 `"overview"`；非默认 Kimi 账号隐藏容量估计片段；容量加载完成但无 target 时渲染 `"—"` 而非永久 `"…"`。
- **`web/src/components/QuotaCard.jsx`**：
  - `QuotaSampleHistory` 在 `queryKey` 变化时重置 `failed`；`deviceScope` 选择器补充 `antigravity`，`scope` 下拉限定为 `kimi-code` / `codex`；`changeScope` 同步触发 `onSettingsChanged`；`saveApiKey` 后刷新 `setCachedQuota`；`fetchSettings` effect 增加卸载清理，API Key 输入框支持回车保存。
- **`web/src/pages/ToolsSettingsPage.jsx`**：
  - `persistHidden` 增加 `mountedRef` 守卫；所选对端消失时自动将 `device` tab 重置回 `"local"`。

### 新增测试覆盖（2 个测试文件，19 条用例）

- **`test/review-regressions.test.js`（15 条回归测试）**：覆盖 `credits` 不双计、`perRange` 单扫与全量扫描一致性、`singleDay` assumed-cache 折算、SQLite 迁移 v5 去重 + `nativeId` 指纹、`collectAssumedDeltaByTool`、`mergeRecordsPage`（无对端相对分页 + `"localhost-mac"` 误判回归）、对端 `valuesCost` 与模型名大小写折叠、对端 `timingAverages`、`peerRecordsCached` memoization 与失效、Kimi 401 刷新重试与并发刷新合并、`/api/summary` `byTool` 对齐 + `/api/settings` 异步失效重扫、`collect.js` 错误可见性、`hiddenTools` 保留非注册表历史库工具、`/api/usage/records`（`fetchOffset` 作用域、多端混排/逗号列表/仅对端/peer 工作区分页）。
- **`test/frontend-libs.test.js`（5 条前端纯模块单测，基于 `esbuild` CJS 转换）**：覆盖 `heatmap-from-daily.js`、`time-range.js`、`quota-device.js`、`quota-cache.js`、`filter-prefs.js`、`tool-visibility.js`。

## 4. 当前工作树状态与生效步骤

- **已改/新增代码文件**：
  - 后端：`src/aggregate.js`、`src/assumed-cache.js`、`src/collect.js`、`src/list-filter.js`、`src/quota-sampler.js`、`src/quota.js`、`src/server.js`、`src/store.js`、`src/sync.js`、`src/usage-merge.js`、`docs/api.md`
  - 前端：`web/src/App.jsx`、`web/src/i18n.js`、`web/src/components/FilterMultiSelect.jsx`、`web/src/components/QuotaCard.jsx`、`web/src/components/usage/BrandMark.jsx`、`web/src/components/usage/ModelMark.jsx`、`web/src/components/usage/ProviderAreaChart.jsx`、`web/src/components/usage/ProviderMark.jsx`、`web/src/components/usage/UsageFilterBar.jsx`、`web/src/lib/heatmap-from-daily.js`、`web/src/lib/filter-prefs.js`、`web/src/lib/quota-cache.js`、`web/src/pages/HomePage.jsx`、`web/src/pages/QuotaDetailsPage.jsx`、`web/src/pages/ToolsSettingsPage.jsx`、`web/src/pages/UsageInsightsPage.jsx`
  - 测试：`test/review-regressions.test.js`、`test/frontend-libs.test.js`
  - 个人文档（勿提交）：`docs/code-review-2026-11-29.md`
- **生效步骤**：
  1. `npm test`（`node scripts/run-tests.js`）
  2. `npm run build`（`vite build`，已产出于 `dist/`，被 `.gitignore` 忽略）
  3. 重启 daemon + web（Windows 使用 `scripts/start-windows.bat`，WSL 使用 `systemctl --user restart doramonitor-daemon.service doramonitor-web.service`）
  4. 提交业务代码时**只暂存代码/测试/`docs/api.md`**，确保 `docs/code-review-2026-11-29.md` 保持未跟踪或移出后再提交。

## 5. 最新验证基线

- **全量测试**：`node scripts/run-tests.js` → 396 tests / 10 suites，**396 pass / 0 fail / 0 skipped**（原基线 376 → +20 新用例）。
- **前端构建**：`vite build` → 1797 modules transformed，打包输出 `dist/` 无报错。
- **代码基准**：v2.2.1（`origin/main = 0f6cfd9`）之上工作树未提交。
