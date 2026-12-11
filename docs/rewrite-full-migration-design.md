# DoraMonitor 新版全功能迁移与完善方案

> **历史归档**：本项目现已更名为 **TokenPulse**，全功能迁移已完成并取代旧版（`legacy-node-v1`）。最新功能总览请查阅 [docs/features.md](./features.md)。

> 适用分支：`工作分支`（Rust + Tauri v2 + React/TS 重构版）  
> 目标：在已完成的增量采集/存储底层（Schema v8 + 8 工具并发扫描 + 无金额日桶 + 原生目录监听）与 Tauri v2 桌面壳基础上，**彻底完成旧版 DoraMonitor 全部核心产品能力的迁移**，同时修正当前看板交互细节。

---

## 0. 总体目标与模块全景

```mermaid
flowchart TB
    ui["Tauri v2 桌面端 / 浏览器 Web (6 导航页)"]
    ui --> api["dm-server (Axum HTTP + SSE + Origin/Host 守卫)"]

    subgraph core_engine["核心数据引擎（已完成基线）"]
        collect["dm-collect · 8 工具增量采集"]
        store["dm-store · SQLite WAL + 日桶 + 会话索引"]
        core["dm-core · 口径 + 计价 + 缓存节省"]
    end

    subgraph new_modules["本次全量迁移模块"]
        trend["自适应趋势分桶 (1h / 2h / 3h / 1d)"]
        quota["额度采集与等效容量估算 (Codex / Kimi / Antigravity)"]
        hub["MCP & Skills 全托管 (9 工具读写 + JSON-RPC 探活)"]
        sync["多设备同步 (Local / SSH / WebDAV) + 隐私分级"]
        crypto["ws_crypt (scrypt + AES-256-GCM 字节级兼容旧版)"]
        cfg["统一设置中心 (通用 / 价目 / 工具与 WSL / 同步 / 隐私 / 生态)"]
    end

    api --> core_engine
    api --> new_modules
    quota --> store
    quota --> core
    sync --> store
    sync --> crypto
    sync --> hub
    cfg --> collect
    cfg --> sync
    cfg --> quota
```

### 顶栏导航最终形态（对齐旧版）

删除冗余的独立「请求明细」页签（明细已完整内嵌在洞察页底部三合一表的「请求日志」Tab 中），主导航收敛为 **6 项**：

| 序号 | 页签 | 定位 |
| --- | --- | --- |
| 1 | **总览** | T3 Code 风格首页：大数字 + 工具排行 + 趋势图 + 缓存节省 KPI + Token 构成 + 明细表 + 「限制」轻量额度视图 |
| 2 | **洞察** | 全维分析：多选筛选 + 自定义日历区间 + 可折叠工作区面板 + 汇总/90天热力图/自适应趋势图 + 底部三合一表（请求日志弹窗详情 / 工具 / 模型） |
| 3 | **额度** | Codex / Kimi / Antigravity 官方窗口余量 + 24h/7d 趋势 + 四档缓存命中等效容量测算 + 手动校准 + 历史 |
| 4 | **会话** | 7 工具会话索引、按工作区/状态/搜索筛选、按需只读脱敏正文预览、Kimi 安全归档/恢复/删除 |
| 5 | **扩展（MCP / Skills）** | 9 工具全局与项目级 MCP 服务器 CRUD + JSON-RPC 探活 + 启停矩阵；Skills 浏览/编辑/分发 |
| 6 | **设置** | 统一多分区设置中心：价目与币种 / 工具与 WSL / 工作区别名 / 多设备同步 / 隐私与加密 / 生态联动 |

---

## 1. P0 · 趋势图自适应时间粒度 & 删除「请求明细」独立页

### 1.1 现状问题

- 当前选择「今天」「近 24h」或短自定义区间并切到「按模型」时，后端仅返回 `dailyByModel` 与 `hourlyByTool`，导致「按模型」视图退化成单根日期柱（如 `12-11`）。
- 洞察页图表标题写死为「每日趋势」，在小时粒度下语义不准确。
- 顶栏「请求明细」独立页与洞察页底部「请求日志」Tab 高度重复。

### 1.2 自适应分桶规则（后端 `dm-server::usage_query`）

统一在 `/api/usage/query` 新增 `trendByTool` 与 `trendByModel`（同时保留 `dailyByTool` / `dailyByModel` / `hourlyByTool` 以维持 CLI 与旧测试兼容）：

| 查询时间跨度 `span` | 分桶粒度 `granularity` | 桶宽 `bucketMs` | 点数区间 | X 轴标签格式 |
| --- | --- | --- | --- | --- |
| `today`、`24h` 或自定义 `span <= 36h` | `"1h"` | `3_600_000` | 12–36 | 同日 `HH:00`；跨日首点/零点 `MM-DD HH:00` |
| 自定义 `36h < span <= 72h`（≤3 天） | `"2h"` | `7_200_000` | 18–36 | `MM-DD HH:00` |
| 自定义 `72h < span <= 120h`（≤5 天） | `"3h"` | `10_800_000` | 24–40 | `MM-DD HH:00` |
| `7d` / `14d` / `30d` / `all` 或自定义 `span > 5d` | `"1d"` | `86_400_000` | 7–90（上限 90 天） | `MM-DD` |

**后端实现要点**：
- 扩展 `Reader::timed_points(filter, pricing)`（在 `dm-store` 中仅在 `granularity != "1d"` 时执行，窗口 ≤5 天、记录数极少，耗时 <2 ms），返回 `(time_ms, tool, model_resolved, model_display, total_tokens, cost_cny)`。
- 在 `usage_query.rs` 统一按 `bucketMs` 对齐本地整点（`today` 从当地 00:00 到当前整点；`24h` 从 `now - 24h` 向下取整点到当前整点；自定义区间从 `from` 向下取整到 `to`），**同时生成 `trendByTool` 与 `trendByModel`（Top 8 模型 + 其余折叠为「其他」）**。
- 响应新增结构：
  ```json
  {
    "trend": {
      "granularity": "1h",
      "bucketMs": 3600000,
      "labels": ["00:00", "01:00", "..."],
      "rawKeys": ["2026-12-11T00:00", "..."],
      "byTool": [ { "key": "antigravity", "label": "Antigravity", "values": [], "valuesCost": [] } ],
      "byModel": [ { "key": "gemini-4-neon", "label": "Gemini 4 Neon", "values": [], "valuesCost": [] } ]
    }
  }
  ```

### 1.3 前端改动

- **标题与副标题**：洞察页与总览页统一改称 **「趋势图」**，副标题随 `trend.granularity` 动态渲染：
  - `"1h"` → `按 1 小时聚合`
  - `"2h"` → `按 2 小时聚合`
  - `"3h"` → `按 3 小时聚合`
  - `"1d"` → `按日聚合（上限近 90 天）`
- **交互**：
  - `1d` 粒度点击曲线点 → 筛选该单日（与热力图联动）。
  - `1h / 2h / 3h` 粒度点击曲线点 → 在下方「请求日志」聚焦该时间桶 `[bucketStart, bucketStart + bucketMs)`（带可清除时段 Chip）。
- **删除「请求明细」独立页**：
  - 移除 `ShellHeader` 中的「请求明细」按钮与 `frontend/src/pages/RequestsPage.tsx`。
  - 把原 `RequestsPage` 的 **请求详情弹窗 (`RequestDetailModal`)** 抽取为独立组件，直接挂载到 [InsightTables.tsx](file:///D:/DoraMonitor-rewrite/frontend/src/components/InsightTables.tsx) 的「请求日志」Tab 行点击事件上（支持完整双币费用、定价规则 `priceId`、6 宫格 Token 拆解、5m/1h 缓存写、延迟/TTFT/耗时、工作区/会话 ID/原生 ID/扩展属性）。
  - 总览页、模型详情弹窗、会话抽屉的下钻按钮统一跳转至 `洞察` 页，自动带入筛选并平滑滚动/切换到「请求日志」Tab。

---

## 2. P1 · 统一设置中心、工具可见性与 WSL 设置

### 2.1 统一持久化配置文件（`<data_dir>/config.json`）

将当前分散的 `pricing.json` + `ui-settings.json` + `config.json` 整合为清晰的统一配置读取层（保持对既有 `pricing.json` / `DORAMONITOR_REWRITE_*` 环境变量的 100% 向后兼容，不破坏 `rewrite-parity.cjs`）：

```json
{
  "currency": "CNY",
  "fxRate": 6.67,
  "customPrices": [],
  "modelAliases": {},
  "scan": { "intervalSec": 30 },
  "wsl": {
    "enabled": false,
    "includeAntigravity": false,
    "includeCursor": false,
    "skipSyncedDistros": true
  },
  "dashboard": {
    "hiddenTools": [],
    "hiddenQuotaCards": [],
    "workspaceAliases": {}
  },
  "quota": {
    "kimiApiKey": "",
    "kimiCodeOnly": false,
    "codexOnly": false,
    "accounts": []
  },
  "sync": {
    "enabled": false,
    "backend": "local",
    "deviceName": "",
    "syncIntervalSec": 300,
    "workspaceSecret": "",
    "local": { "path": "" },
    "ssh": { "host": "", "user": "", "port": 22, "remotePath": "~/.doramonitor-sync", "identityFile": "" },
    "webdav": { "url": "", "username": "", "password": "" },
    "privacy": {
      "preset": "standard",
      "shareUsage": true,
      "shareRequestDetails": true,
      "workspaceMode": "auto",
      "shareToolPaths": true,
      "shareQuotas": true,
      "shareConfigManifest": true,
      "advertiseSessionNode": false
    }
  },
  "sessionNode": {
    "enabled": true,
    "allowRemoteRead": false,
    "allowRemoteConfigWrite": false,
    "token": "",
    "peers": []
  },
  "ccSwitch": {
    "enabled": false,
    "dbPath": "",
    "intervalSec": 60,
    "includeLocal": false
  }
}
```

### 2.2 WSL 专属设置与防双算机制

- **默认策略**：`wsl.enabled = false`（仅扫描本机 Windows，启动 ~230 ms，绝不触发 `\\wsl.localhost` 扫描）。
- **WSL 发行版探测接口 (`GET /api/wsl/distros`)**：
  - 通过 `reg.exe query HKCU\...\Lxss` 枚举已安装发行版（不启动休眠发行版），返回每个发行版的可读用户家目录、不可读 `/root` 提示，以及是否已通过「多设备同步（Local 模式）」存在对应 WSL peer。
- **防双算保护 (`skipSyncedDistros: true`)**：
  - 当检测到某 WSL 发行版已配置独立 DoraMonitor 同步并写入 `remote-cache/<wsl-device>.json` 时，自动跳过该发行版的 `\\wsl.localhost` 采集，避免「合并视图」双算；用户可在设置中显式覆盖。
- **热重载生效**：修改 `wsl.*` 或工具自定义路径并保存后，通知后台 `Worker` 重建对应工具的 `Locations` 与 `Watcher` 并立即重扫，**无需重启桌面端**。

### 2.3 工具可见性 (`hiddenTools`) 升级

- 键格式升级对齐旧版：`local:<toolId>` 与 `<peerDevice>:<toolId>`（向后兼容无前缀的 `<toolId>` 视作 `local:<toolId>`）。
- 仅影响界面与查询默认排除，不停止后台采集与同步；全部工具都被隐藏时返回空结果（哨兵 `__hidden__`），绝不回落成全库。

---

## 3. P2 · 额度监控与等效容量估算（`/quota` + 总览「限制」）

### 3.1 数据源与采集架构（新增 `crates/dm-server/src/quota/` 模块）

复用本地 Cargo 缓存中已存在的 `reqwest = "0.12"`（零外网拉取依赖）：

| 工具 | 额度来源 | 刷新节流 | 凭据与安全边界 |
| --- | --- | --- | --- |
| **Codex** | ① 本地 rollout 日志最新 `rate_limits` 快照（零网络）；② 可选本机 Codex OAuth 调 `wham/usage` | 60s | 仅内存使用本机登录态，永不落盘新明文、永不经 API 返回 |
| **Kimi Code** | `https://api.kimi.com/coding/v1/usages`（优先设置中的 `kimiApiKey` / 多账号 `apiKey`，否则读 `<kimi_home>/credentials/kimi-code.json` 并自动 OAuth 刷新，原子写 `0600`） | 60s / 账号 | API 返回脱敏 `hasApiKey`；支持多账号 `accountKey` 隔离 |
| **Antigravity** | 按旧版 `antigravity-quota.js` 规则读取本地状态/配额元数据 | 60s | 纯本地只读 |

### 3.2 后台采样与等效容量估算引擎

1. **原始样本落盘**：后台 Worker 每 60s 采样一次，去重键 `(quotaProvider, accountKey, window, sampledAt, source)`，追加写入 `<data_dir>/quota-estimator/samples.jsonl`（自动滚动保留 90 天）。
2. **等效容量估算算法（1:1 移植 `src/quota-estimator.js`）**：
   - `buildIntervals`：配对严格增长的相邻样本，按 `deviceScope`（全部已同步 / 仅本机 / 指定 peer）与 `usageScope`（全部客户端 / 仅本工具）统计区间内各模型 Token 与刊例价费用；计算 `peerCoverage`（`complete` / `provisional` / `pending`）。
   - **异常剔除**：有效费用样本 ≥ 5 时，对 `log(cost / dp)` 计算中位数与 `MAD`，剔除超过 `3.5 × max(1.4826 × MAD, 0.25)` 的异常区间并输出 `outlierCount` 与 `outliers_excluded`。
   - **两步换算**：
     1. 加权等效满额费用：`fullWindowCostCny = Σ(w × cost) / Σ(w × dp) × 100`，附 25%/75% 加权分位数波动范围。
     2. 四档缓存命中率（`85% / 90% / 95% / 98%`）构造 1000-token 输入批次按实际模型结构与输出比反推 `fullWindowTokens`。
   - **置信度评分（0–100）**：样本数(≤25) + 跨度(≤20) + 覆盖率(20/8) + 方法分(4–15) + 残差分(≤20) − 异常扣分(≤10)。总览页高置信门槛：Kimi ≥ 95，Codex ≥ 80。
   - **手动校准与历史**：支持 `start` / `end` / `cancel`（`end` 要求 ≥5 分钟、≥10K Token、≥1% 增长），写入 `<data_dir>/quota-estimator/history.jsonl` 与定期自动锚点（≥1h 且 ≥4%，或 ≥10%）。

### 3.3 HTTP API 与前端页面

- **API**：
  - `GET /api/quota?tool=&accountKey=&scope=&deviceScope=&refresh=1`
  - `GET /api/quota/samples?tool=&window=&range=24h|7d&changesOnly=1&limit=50&offset=0`
  - `GET /api/quota/capacity/history?tool=&window=&limit=30&offset=0`
  - `POST /api/quota/capacity/calibration`（`{ action, tool, accountKey, scope, window }`）
- **UI**：
  - 新增 **额度页**（`QuotaPage.tsx`）：顶部工具/账号概览卡（5h / 7d 进度条 + 重置倒计时 + 「在首页显示」开关）；展开详情含 24h/7d 消耗折线图、四档缓存命中等效估算表、手动「设为测算起点 / 结束并测算」控制条、历史测算批次与采样明细。
  - **总览页** 指标切换由 `Token / 费用` 补齐为 **`费用 / Token / 限制`**（对齐旧版 `HomePage.jsx`），「限制」视图复用同一额度组件展示各工具余量条与高置信等效值。

### 3.4 新版使用与数据边界

- 打开「额度」或直接访问 `/quota`。在「额度来源设置」配置 Kimi API Key（默认或命名账号），或使用本机 Kimi CLI 登录态。Codex 默认读取本机日志；可单独启用官方 OAuth 额度查询。Antigravity 运行本机 hub 时显示分组窗口余量。
- 「在首页显示」只影响总览的「限制」视图，不停止采样。额度采样保留 90 天；官方查询失败时，缓存余量会标记为旧数据，不计入估算。
- 等效容量使用新版已采集的本机记录，不是官方保证。命名 Kimi API Key 账号独立显示官方余量和历史采样；用量尚无可验证的账号归属，不为这些账号估算或手动校准。Antigravity 暂仅展示官方窗口与采样。跨设备估算归入 Phase E。
- 手动测算结束条件为同一额度窗口、至少 5 分钟、至少 10,000 Token 和 1 个百分点增长。条件未满足时保留起点，可继续积累用量或取消。

---

## 4. P3 · MCP 与 Skills 完整托管中心

### 4.1 9 工具适配器与作用域矩阵（`crates/dm-server/src/extensions/`）

基于已缓存的 `serde_json` 与 `toml_edit = "0.25"`（保注释、保格式的 TOML 编辑），升级现有只读扫描器为完整托管引擎：

| 工具 | 全局 MCP 配置 | 项目级 MCP | Skills 目录 | 写入格式 |
| --- | --- | --- | --- | --- |
| Claude Code | `~/.claude.json` / `~/.claude/settings.json` | `<project>/.mcp.json` | `~/.claude/skills` / `<project>/.claude/skills` | JSON |
| Codex | `~/.codex/config.toml` | `<project>/.codex/config.toml` | `~/.codex/skills` / `<project>/.codex/skills` | TOML (`toml_edit`) |
| Kimi Code | `~/.kimi-code/mcp.json` | — | `~/.kimi-code/skills` | JSON |
| Cursor / Grok Build | `~/.cursor/mcp.json` / `~/.grok/config.toml` | `<project>/.cursor/mcp.json` | `~/.cursor/skills` / `~/.grok/skills` | JSON / TOML |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` | — | `~/.gemini/antigravity/skills` | JSON |
| Gemini CLI | `~/.gemini/settings.json` | `<project>/.gemini/settings.json` | `~/.gemini/skills` | JSON |
| DSH / OMP / ZCode | 各自主目录对应配置 | — | 各自主目录 `skills/` + `~/.agents/skills`（共享） | JSON |

### 4.2 核心能力与安全写入

1. **MCP 增删改与跨工具应用矩阵**：
   - 统一规范模型：`{ name, transport: "stdio"|"http"|"sse", command, args, url, env, headers, disabled }`。
   - **写入前强制备份**到 `<data_dir>/backups/<timestamp>-<tool>-<filename>`，原子写（临时文件 + rename）。
   - **密钥绝不回显**：`GET /api/mcp` 仅返回 `envKeys` / `headerKeys`；编辑更新时，未修改的既有密钥自动保留，仅覆盖用户新填写的值。
2. **MCP JSON-RPC 握手探活 (`POST /api/mcp/health`)**：
   - `stdio`：启动子进程发送标准 JSON-RPC `initialize` + `notifications/initialized` + `tools/list`，5s 超时后立即 kill 子进程，返回 `{ ok, latencyMs, serverInfo, toolCount, tools[], error }`。
   - `http` / `sse`：通过 `reqwest` 发起超时 5s 的握手探测。
3. **Skills 完整管理 (`GET/POST/PUT/DELETE /api/skills`)**：
   - 扫描全局 + 活跃工作区项目级 Skills（自动排除 `.system` 内置技能）。
   - 支持在线阅读/编辑 `SKILL.md`（frontmatter + Markdown 正文）、新建 Skill、跨工具一键启用/分发（复制或目录链接）、删除前需 `confirm: true` 与备份。
4. **对端清单与应用**：支持在 MCP/Skills 页顶部切换设备（本机 / 对端同步清单 / 对端实时只读），浏览对端配置并带二次确认弹窗一键应用到本机（密钥占位 `***` 提示本机补填）。

---

## 5. P4 · 多设备同步、隐私分级控制与端到端加密

### 5.1 端到端工作区加密（`ws_crypt.rs` — 100% 字节级兼容旧版 Node）

与旧版 [src/ws-crypt.js](file:///D:/DoraMonitor-rewrite/src/ws-crypt.js) 保持**完全一致的算法与线格式**，确保 Rust 端与既有 Node/Linux/macOS 端无缝互通，且**零外网新依赖**（全部使用本地缓存的 `ring = "0.17"` + `base64 = "0.22"`）：

- **密钥派生（KDF）**：
  - `scrypt(password = secret.trim().as_bytes(), salt = b"doramonitor-ws-crypt-v1", N = 16384, r = 8, p = 1, dk_len = 32)`
  - 基于 `ring::pbkdf2`（HMAC-SHA256）+ 纯安全 Rust RFC 7914 Salsa20/8 ROMix（~90 行，附与 Node `crypto.scryptSync` 黄金测试向量单元测试）。
  - 进程内按 `secret` 缓存派生后的 32 字节密钥（上限 8 槽）。
- **对称加密**：
  - 算法：`ring::aead::AES_256_GCM`，每次加密由 `ring::rand::SystemRandom` 生成 12 字节随机 `iv`。
  - 密文线格式：`v1.` + `base64url_nopad(iv[12] || tag[16] || ciphertext)`（与 Node `Buffer.concat([iv, authTag, ct]).toString("base64url")` 完全等价）。
- **工作区哈希槽**：
  - 每份摘要生成随机 `wsSalt`，槽位 `w = HMAC-SHA256(wsSalt, workspaceKey)[0..8].hex()`，作为稳定的不可逆关联键；仅当两端配置相同 `workspaceSecret` 且 `workspaceMode == "auto"` 时，才额外携带 `wsEnc[w] = encrypt(JSON.stringify({ key, name }))` 并在接收端本地解密还原。

### 5.2 隐私分级控制（`sync.privacy`）与本机脱敏防线

1. **三档同步隐私预设 + 7 项细粒度开关**：

| 开关字段 | 标准同步 (`standard`) | 严格隐私 (`strict`) | 说明 |
| --- | :---: | :---: | --- |
| `shareUsage` | `true` | `true` | 上传按天×工具×模型汇总 Token 与费用 |
| `shareRequestDetails` | `true` | `false` | 上传近 7 天单次请求明细（时间戳/模型/延迟/槽位） |
| `workspaceMode` | `"auto"` | `"hashed"` | `"auto"`（有口令 AES 加密，无口令仅目录名）/ `"hashed"`（仅不可逆哈希）/ `"none"`（完全剔除工作区） |
| `shareToolPaths` | `true` | `false` | 上传本机工具安装路径 |
| `shareQuotas` | `true` | `false` | 上传官方额度与 1 分钟测算桶 |
| `shareConfigManifest` | `true` | `false` | 上传脱敏后的 `<device>.mcp-skills.json` |
| `advertiseSessionNode` | `false` | `false` | 广播跨端实时互访端口（永不含 Token） |

2. **本机安全与隐私加固**：
   - **会话预览强脱敏**：[session_preview.rs](file:///D:/DoraMonitor-rewrite/crates/dm-server/src/session_preview.rs) 增加正则过滤，匹配 `api[_-]?key`、`sk-[a-zA-Z0-9]{12,}`、`ghp_`/`github_pat_`、`BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY` 的段落自动替换为 `[redacted: possible secret content]`。
   - **写请求 Origin 防护**：在 `routes.rs` 的 `loopback_only` 中间件中，对所有 `POST/PUT/DELETE` 写接口校验 `Origin` 头（若存在必须与当前 `http://127.0.0.1:<port>` 同源），阻断跨站请求伪造（本机 CLI/脚本无 `Origin` 头仍正常放行）。
   - **所有配置响应零明文秘密**：`GET /api/settings` 永远只返 `hasWebdavPassword`、`hasWorkspaceSecret`、`hasKimiApiKey`、`hasSessionToken`；前端留空提交时后端保留原秘密，显式传清空标记才清除。

### 5.3 多设备同步传输引擎（`crates/dm-server/src/sync/`）

1. **摘要 v7 构建与合并**：
   - 写端：`build_summary_v7(reader, pricing, quota_store, settings, privacy)` 生成与旧版 `docs/sync.md` 兼容的 `<device>.json`（附 `<data_dir>/device-id` 持久化 UUID 防止同名覆盖）。
   - 读端：拉取其他设备摘要存入 `<data_dir>/remote-cache/<safe_device>.json`；看板查询**永不联网**，在 `usage_query.rs` 将本机 SQLite 与 `remote-cache/` 内存合并（缓存 key 含 peer 签名，对端更新立即失效）。
   - **设备筛选回归**：当存在已同步 peer 时，总览与洞察顶部自动显示 **设备多选下拉框**（全部合并 / 本机 / 各 peer 设备），与工具、时间、工作区、模型全维联动。
2. **三大共享存储后端**：
   - **Local（本地/挂载/Windows↔WSL 共享目录）**：`<local.path>/ai-usage-monitor/`，设备级 `.lock` 文件（60s 过期自愈）+ 随机 `.tmp` 原子 rename + `deviceId` 冲突检测（返回 `duplicate_device_name`）。
   - **WebDAV**：基于 `reqwest`，支持 `MKCOL` + `PUT` 上传与 `PROPFIND` XML 解析 + 并发 `GET` 拉取（15s 超时，单文件损坏跳过）。
   - **SSH / SCP**：调用系统 `ssh` / `scp`（Windows 隐藏控制台窗口 `CREATE_NO_WINDOW`），`BatchMode=yes`、`ConnectTimeout=10`、`StrictHostKeyChecking=accept-new`，`~` 按远端 `$HOME` 解析，支持自定义端口与私钥文件。
3. **后台调度 + 手动同步 + 可取消进度（SSE）**：
   - `GET /api/sync`（状态与最近结果）、`POST /api/sync`（立即执行，经 `/api/events` 推送 `sync-progress` 阶段事件）、`POST /api/sync/cancel`（`CancellationToken` 在阶段边界优雅中止）、`POST /api/sync/test`（连接测试不落盘）。
   - Worker 按 `max(60, syncIntervalSec)` 自动后台同步，在线失败自动降级沿用 `remote-cache` 且不抹掉上次成功时间。
4. **跨端实时互访（`sessionNode` & `sessionPeers`）**：
   - `X-Dora-Session-Token` 常量时间比对鉴权（`ring::constant_time::verify_slices_are_equal`）；支持一键复制/粘贴配对口令包，开启 `allowRemoteRead` 后可在会话页 / MCP / Skills 页实时只读查看对端数据（写操作严格仅限本机回环）。

### 5.4 新版同步的使用与边界

- 在「设置 → 多设备同步」为每台设备设置不同的名称，选用同一共享目录、WebDAV 或 SSH 存储。保存后可测试连接、立即同步或取消；后台按所设间隔运行。Local 的根目录须已存在，两端都要能访问，不能直接把本机路径当成跨机器共享。
- 对端摘要只进入本机对端缓存，不写进本机用量库，也不会再转发。共享存储暂不可用时，继续展示上一轮成功缓存。「总览」和「洞察」可切换全部设备、本机或指定设备。
- 对端日汇总参与设备合计；小时趋势只纳入能定位到时间的逐笔数据。会话正文和「请求日志」仍只读本机。严格隐私不共享逐笔、工具路径、明文工作区或额度。标准同步使用相同工作区口令时，可在接收端解密工作区信息；不要把同步摘要目录当成可公开分享的目录。
- 跨端会话实时互访、MCP／Skills 清单分发和对端额度合并展示不属于当前同步入口。

---

## 6. P5 · 进阶生态能力（按需收尾）

1. **Kimi Code `config.toml` 代管**（`/settings#kimi`）：基于 `toml_edit` 只修改 `[providers.*]`、`[models.*]`、`default_model`、`[secondary_model]`，保留 hooks/permissions 未知段；保存前备份 `.kcd-bak`，API 严格掩码，支持内嵌 `src/data/builtin-catalog.json` 模型目录一键导入。
2. **CC Switch 桥接**（`/settings#ccswitch`）：按确定性 `request_id = dora_bridge:<device>:<tool>:<model>:<day>` + 侧车账本 `cc-switch-bridge-state.db` 幂等写入 `cc-switch.db`（独立 `data_source = 'dora_bridge'`），带速度/TTFT 聚合与 30 天归档防复活保护。
3. **Kimi 会话安全写操作**：归档 (`POST /api/sessions/archive`)、恢复 (`POST /api/sessions/unarchive`)、删除 (`POST /api/sessions/delete`，强制 `confirm: true` + 路径防穿越双校验)。

---

## 7. 离线 Rust 依赖核查（100% 无需外网拉包）

已实测核对本机 `%USERPROFILE%\.cargo\registry\cache`，本次全部模块所需 Crate 均已本地缓存：

| Crate | 本地缓存版本 | 用途 |
| --- | --- | --- |
| `ring` | `0.17.14` | AES-256-GCM、PBKDF2-HMAC-SHA256、HMAC-SHA256、CSPRNG、常量时间比对 |
| `reqwest` | `0.12.28` | Kimi/Codex 额度 HTTP、WebDAV 同步、HTTP MCP 探活、对端只读代理 |
| `toml_edit` | `0.25.21` / `0.20.2` | 保格式编辑 Codex / Kimi / Grok `config.toml` |
| `base64` | `0.22.1` | `ws_crypt` base64url 编解码、WebDAV Basic Auth |
| `sha2` / `hex` / `uuid` | `0.10.9` / `0.4.3` / `1.26.1` | `device-id` 生成、工作区哈希槽、内容哈希 |

---

## 8. 分阶段实施顺序与验收标准

| 阶段 | 交付内容 | 核心验收标准 |
| --- | --- | --- |
| **Phase A（P0）✅** | 趋势图自适应 `1h/2h/3h/1d`（按工具 + 按模型）、标题改「趋势图」、删除「请求明细」独立页、请求详情弹窗迁入洞察页「请求日志」Tab | 「今天」「24h」与自定义 ≤5 天在按工具/按模型下均呈现平滑小时级曲线；点击日志行弹出完整详情；`rewrite-parity.cjs` 零回归 |
| **Phase B（P1）✅** | 统一 `app-settings.json` 与脱敏读写 API、设置页多分区重构、WSL 可视化开关 + 发行版探测 + 热重载、设备级 `hiddenTools`、Origin 写保护、会话预览脱敏正则 | 开关 WSL 无需重启即时生效；保存密钥后回显无明文；跨站 Origin 写请求返回 `403` |
| **Phase C（P2）** | Codex / Kimi 额度采集 + 60s 采样 + 90 天样本 + 等效容量估算引擎 + 手动校准 + 额度页 UI + 总览「限制」视图 | 离线单测覆盖 `buildIntervals` / MAD 异常剔除 / 四档缓存换算 / 置信度；本机实测正确显示 Codex/Kimi 官方余量条 |
| **Phase D（P3）** | MCP 9 工具读写适配器（全局 + 项目级）+ 备份 + JSON-RPC 探活 + 跨工具矩阵 UI；Skills 在线查看/编辑/分发/删除 | 修改 TOML/JSON 保留原有注释与字段并生成备份；`POST /api/mcp/health` 实测返回真实工具数与耗时；脱敏测试通过 |
| **Phase E（P4）** | `ws_crypt`（与 Node `v1.` 黄金向量互解）+ 隐私 3 预设 7 开关 + Local/WebDAV/SSH 三后端同步 + 摘要 v7 + 对端合并与设备多选 + MCP/Skills 清单同步 + `sessionNode` 互访 | Rust 加密 → Node `src/ws-crypt.js` 解密双向通过；Local 后端双设备同步完整冒烟；严格隐私模式下导出文件无明文路径/明细/密钥 |
| **Phase F（P5）** | Kimi `config.toml` 代管、CC Switch 桥接、Kimi 会话归档/删除 + Release 桌面端打包验证 | 全量 `cargo clippy -D warnings`、`cargo test`、`rewrite-parity.cjs`、Release `dm-desktop.exe` 端到端冒烟通过 |
