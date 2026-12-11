# DoraMonitor 旧版（v2.7.0）vs 新版重写（Rust + Tauri + React）深度差距评估与后续路线

> **历史归档**：本项目现已更名为 **TokenPulse**，本文识别的功能与交互差距均已完成收口并合入 `main`。最新文档入口见 [docs/README.md](./README.md)。

> **评估基准**
> - **旧版实时对照**：本地运行中的 `http://127.0.0.1:3847/`（`v2.7.0 · DoraJasmine`，逐页实机检查全部 7 个一级路由、4 个设置分区与交互弹窗）+ 旧版文档（`README.md`、`docs/*.md`）+ 旧版源码（`src/*`、`web/src/*`）。
> - **新版基线**：`工作分支` commit `66f98ca`（已完成 R0a–R7 全路线，前端已脱耦构建，Rust workspace 全部测试与 parity 通过）。
> - **目标**：客观区分「**已做完且优于旧版**」「**已有骨架但存在缺陷/断链**」「**真正尚未补齐的旧版功能**」与「**有意不再照搬的设计差异**」，给出可直接执行的分批补齐清单（P0–P3）。

---

## 1. 总体评估结论

新版重写已经完成了**底层架构跃迁**与**主干功能闭环**：
- **核心账本与性能已大幅领先旧版**：Rust Schema v8 增量入库 + 原生目录监听 + 8 工具采集 + 官方价目/长上下文/双写缓存/DeepSeek 高峰空闲定价 + 缓存加速（冷扫快 5.4×、热启动快 5.2×、无缓存查询 P50 0.28ms 快 9.4×）。
- **新版独有优势**：原生 Tauri v2 桌面端（托盘、单实例、开机自启）、Windows WSL 发行版发现与多设备去重、精确 `(session, sessionScope)` 请求钻取、洞察区间实际耗额（`quotaConsumption`）、回环 `Origin` CSRF 防护、独立脱耦的 `frontend/` 构建、离线只读 `doramonitor usage summary/records`。

但对照运行中的旧版 `v2.7.0` 各个页面与文档，**当前仍有约 5 类阻断级半成品/Bug、以及约 30 项高价值旧版功能尚未达到 1:1 体验对齐**，主要集中在：
1. **跨端协同体验断链**：后端已写好 `RemoteNode` 代理接口，但会话页/扩展页前端未接入对端切换与配对码粘贴；`.mcp-skills.json` 清单通道目前仅支持 Local 后端（WebDAV/SSH 会报错）；`SyncSettingsPanel` 存在复选框回填 Bug。
2. **CC Switch 桥接与旧版目标偏差较大**：目前只能手动触发且仅截取最近 500 条本机记录，尚未按旧版逻辑后台定时桥接对端多机汇总、读取 CC Switch 自有 `model_pricing`、写入耗时/TTFT 与维护每工具 `ccs-ssh-sync` 水位。
3. **MCP / Skills 托管深度不足**：新版目前是「按工具平铺卡片 CRUD」，尚未做到旧版的「9 工具 SSOT 启用矩阵、从已装应用一键导入、插件/嵌套 Skill 发现、项目自动发现与项目级 Skills、`~/.grok/` 覆盖、`symlink/copy/auto` 同步方式、清单 Diff 预览」。
4. **高频分析与配置细节缺失**：洞察页缺环比（`+X% WoW`）与表格密度切换；定价页缺 `models.dev` 7,500+ 在线价目搜索一键导入与 `cacheWriteLong` 编辑；Kimi 配置页缺删除 Provider、模型别名 CRUD 与 `models.dev` 一键导入；额度页缺 `deviceScope`/`usageScope` 切换与对端同步额度聚合；全站 6 个页面尚未接入 `useI18n()`（切英文只翻译顶栏）。
5. **CLI 与状态栏生态断层**：`doramonitor status` 语义从旧版 shell/tmux 单行摘要变成了 JSON 服务健康检查，且缺少后台定时写入 `~/.doramonitor/status.cache` 和离线独立 `doramonitor sync`。

---

## 2. 必须优先修复的已知缺陷 / 半成品断链（P0）

在扩展新功能前，以下 6 个具体问题属于「已暴露给用户但行为不完整或有 Bug」的条目，应最先修复：

| # | 位置 | 现象与根因 | 修复方向 |
| --- | --- | --- | --- |
| **B1** | `frontend/src/components/SyncSettingsPanel.tsx:86-94` | `toDraft()` 未从 `saved.privacy` 回填 `shareConfigManifest` 和 `advertiseSessionNode`，页面刷新后两个开关必定重置为未勾选，再次点保存会把已开启的清单同步静默关掉。 | 在 `toDraft()` 中补齐两字段回填并加单元测试。 |
| **B2** | `crates/dm-server/src/ccswitch.rs:506-572` | `collect_usage_rows_for_bridge()` 调用 `query.records(..., limit: 500)`：最多只桥接最近 500 条本机请求（重度用户会静默截断，且完全没有桥接同步对端的多设备用量），与旧版「将多设备同步汇总写入 CC Switch」核心意图背离。 | 改为遍历本地+对端已提交的按日/按模型/按工具完整汇总（支持 `includeLocal` 默认关闭、读取 CC Switch `model_pricing`、支持后台定时调度与每工具 `ccs-ssh-sync` 水位）。 |
| **B3** | `frontend/src/pages/SessionsPage.tsx` & `ExtensionsPage.tsx` | 后端 `remote_node.rs` 已提供 `/api/remote-node/peer/{device}/sessions`、`/preview`、`/extensions`，但前端仅在设置页提供了「只读连通测试」按钮，用户**无法在会话页和扩展页真正切换查看对端设备**。 | 在 `SessionsPage` 和 `ExtensionsPage` 增加设备选择器（`本机` / 已配对对端），并在 `RemoteNodePanel` 补齐旧版「一键复制/粘贴配对码」体验。 |
| **B4** | `crates/dm-server/src/sync/manifest.rs:351-355` | `.mcp-skills.json` 清单通道写死 `if settings.backend != "local"` 返回 `manifest_backend_local_only`，使用 WebDAV 或 SSH 同步的用户无法同步扩展清单。 | 在 `sync/transport.rs` 复用 WebDAV / SSH 传输方法支持 `.mcp-skills.json` 独立读写与独立错误隔离。 |
| **B5** | `frontend/src/pages/QuotaPage.tsx:348-351` vs `OverviewPage.tsx` | 额度页每个账号卡片上仍有「在首页显示」开关并持久化 `hiddenQuotaCards`，但总览页在 R0a 移除了「限制/额度」页签，导致该开关当前无任何视觉效果。 | 明确二选一（推荐按旧版 `v2.7.0` 恢复总览页第三个模式 `额度` 轻量视图，或在确认不需要时移除无效开关）。 |
| **B6** | `frontend/src/lib/i18n.tsx` & `frontend/src/pages/*.tsx` | 顶栏有中/英切换按钮，但 `i18n.tsx` 仅覆盖 ~47 个壳层词条，6 个主页面全部硬编码简体中文，切换 `EN` 后页面主体仍全是中文。 | 抽离全站双语字典，逐步让 6 个页面与弹窗全部接入 `useI18n()`。 |

---

## 3. 逐页与逐模块详细差距对照

### 3.1 全局壳层、导航、错误边界与版本更新

| 功能点 | 旧版 `http://127.0.0.1:3847/` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| 一级导航 | 7 项：`总览 / 洞察 / 额度 / 会话 / MCP / Skills / 设置` | 6 项：将 MCP 与 Skills 合并为 `扩展` | 可保留 6 项或拆回 7 项（路由 `/mcp`、`/skills` 已兼容映射）；若后续补强 MCP/Skills 矩阵，拆为独立导航更直观。 |
| 页面错误边界 | `PageErrorBoundary.jsx` 捕获单页崩溃并允许重试，不白屏 | **缺失** | **建议 P0 补齐**（极低成本，防单页异常导致整页白屏）。 |
| 版本检查与更新 | 顶栏显示版本号 `v2.7.0`，`/api/version-check`（6h 缓存检查 GitHub Releases）+ `UpdateDialog` 一键更新 | 顶栏无版本号；状态弹层明确提示「更新渠道未接入」 | **建议 P3**：先补纯只读 GitHub Releases 版本检查与下载引导（桌面端后续接入 Tauri Updater 签名渠道）。 |
| GitHub 源码入口 | 顶栏快捷图标跳转仓库 | **缺失** | 可选小项。 |
| SSE 事件粒度 | `hello` / `usage-updated` / `sync-updated` / `sync-progress` / `sessions-updated` / `quota-updated` / `config-updated` | 仅 `hello` / `usage-updated` / `sync-progress`（同步面板退化为 2 秒轮询） | **建议 P2 补齐**细粒度事件，消除前端轮询。 |

---

### 3.2 总览页（`/`）

| 功能点 | 旧版 `http://127.0.0.1:3847/` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| 首次使用引导卡 | `FirstRunCard`（3 列说明：读本机日志 / 存本机 SQLite / 默认不上传，可点击「知道了」永久关闭） | **缺失** | **建议 P3 补齐**，提升新用户隐私信任感。 |
| 视图模式切换 | 3 项：`费用 / Token / 额度`（其中 `额度` 展示 Kimi/Codex/Antigravity 精简进度条与倒计时，受 `hiddenQuotaCards` 控制） | 2 项：`费用 / Token` | 与 **B5** 联动：建议恢复轻量 `额度` 页签，使额度页「在首页显示」开关闭环生效。 |
| 假定缓存徽标 (`AssumedBadge`) | 对零缓存大流量模型（>2M）与 Grok Build 展示 `92.4%（假定 90%）` 徽标与底部说明 | **缺失**（`assumed-cache.js` 未迁移） | **建议 P1 补齐**，否则 Grok Build / 无缓存上报工具的费用估算与旧版有明显偏差。 |
| 数字跳动动效 (`CountUp`) | 切换时间区间时总金额/Token 平滑过渡 | 静态替换 | 低优先级视觉打磨。 |
| 核心图表与排行 | 工具排行、按日/小时趋势（堆叠/非堆叠）、5 项 Token KPI、类型占比条、按模型/按天明细 | **已对齐且增强**（支持 1h/2h/3h/1d 自适应趋势与 WSL/对端混合设备） | 已达标。 |

---

### 3.3 洞察页（`/usage`）

| 功能点 | 旧版 `http://127.0.0.1:3847/usage` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| 环比增减（Period-over-Period） | 摘要顶部展示 `+13.7% WoW`（依赖 `/api/usage/query?prev=1` 计算上一等长区间对比） | **缺失**（无 `prev=1` 参数与环比徽标） | **建议 P1 补齐**，洞察页高频核心指标。 |
| 表格密度切换 | 请求日志/工具/模型表支持 `紧凑 / 舒适`（`DensityToggle`） | **缺失** | **建议 P1 补齐**，纯前端组件、开发量小。 |
| 顶部「立即同步」快捷按钮 | 筛选栏右侧直接有「立即同步」按钮 | 需跳去设置→多设备同步触发 | **建议 P1 补齐**（多设备已启用时显示）。 |
| 工作区折叠与别名 | 支持展开/折叠、设备徽标（`本机`/`对端`）、弹窗编辑别名并说明仅本机生效 | **已对齐**（行内编辑） | 基本达标，可补充对端工作区无逐请求明细提示。 |
| 热力图、趋势、模型弹窗、CSV 导出、区间耗额 | 90 天热力图、按模型/按工具趋势、模型明细弹窗、逐请求明细、CSV 导出 | **已对齐且增强**（新增精确会话钻取芯片、区间实际耗额 chips、游标分页、`RequestDetailModal`） | 已达标。 |

---

### 3.4 额度页（`/quota`）

| 功能点 | 旧版 `http://127.0.0.1:3847/quota` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| 视图组织 | 顶部子页签：`总览 / Kimi 额度 / Codex 额度 / Antigravity 额度` | 卡片网格 + 点击「查看详情」下方展开 | 布局略有差异，功能主体对齐；可按需优化为顶部分 tab 以减少大屏滚动。 |
| `deviceScope` 与 `usageScope` | 额度详情支持选择「设备用量范围」（全部已同步设备 / 本机 / 单台对端）和「工具用量范围」（全客户端 vs 单工具）用于等效金额估算 | **缺失**（后端 `quota/mod.rs` 与 `estimator.rs` 仅读本机） | **建议 P1 补齐**，多设备共用同一账号时直接影响等效额度估算准确性。 |
| 对端同步额度合并 | 同步摘要中的 `quotas[]` / `quotaUsage` / `quotaSamples` 会合并进额度页与估算器 | `sync/summary.rs` 仅解析保留了 v7 字段，**额度服务未消费对端快照与样本** | **建议 P1 补齐**。 |
| 测算详情与置信度 | 展开「详细信息」显示假定缓存率 + 模型构成比例（如 `95% cache · modelA 57% + modelB 43%`）、置信度评分、有效/剔除异常区间数、历史峰值、批次历史 | 有容量估算表、采样/校准历史、手动起止校准与区间耗额 | **建议 P1 补充**置信度/异常区间/模型构成明细展示。 |
| 刷新与采样错误 | 自动 60s 采样 + 读写分离 | **新版已超越旧版**（严格 `GET` 只读、`POST /refresh` 显式刷新、`sampleError` 可见不静默） | 已达标。 |

---

### 3.5 会话页与详情页（`/sessions` & `/sessions/:tool/:id`）

| 功能点 | 旧版 `http://127.0.0.1:3847/sessions` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| **跨设备对端会话浏览** | 顶部 `设备` 下拉可切换 `本机` / 已配对对端（如 `wsl`），实时查看对端会话列表与正文详情 | **前端缺失**（仅后端 `remote_node.rs` 写了代理路由） | **P0 必补**：接通 `SessionsPage` 设备选择器到 `/api/remote-node/peer/{device}/sessions` 与 `/preview`。 |
| 排序控制 | 支持按 `最近修改 / 创建时间 / Token 用量` × `升序 / 降序` 排序 | **缺失**（固定按更新时间降序） | **建议 P1 补齐**（`dm-store` `list_sessions` 增加 `sortBy` + `order`）。 |
| 工具标签计数 | 工具筛选直接带各工具会话数（如 `Codex 268`） | `meta.sessions.byTool` 已有数据，下拉未展示计数 | **建议 P1 补齐**（极小改动）。 |
| 详情页「全部 / 仅提问」筛选 | 可一键只看用户 Prompt，快速回溯对话脉络 | **缺失**（仅全量消息 + 搜索 + 大纲） | **建议 P1 补齐**（纯前端过滤，体验提升明显）。 |
| 删除 Kimi 空工作区 UI | 空工作区行提供删除按钮 | 后端 `POST /api/sessions/kimi/delete-workspace` 已写，**前端未暴露入口** | **建议 P1 补齐**。 |
| 正文安全渲染、分页、搜索、大纲、续聊命令、Kimi 归档/删除 | 七源预览、Markdown/原文、搜索跳转、大纲、复制续聊命令、Kimi 写操作 | **已对齐且增强**（纯 React 无 HTML 注入 `SafeMarkdown` + 游标向前分页 + 精确会话请求日志钻取） | 已达标。 |

---

### 3.6 MCP 托管（旧版 `/mcp` vs 新版 `/extensions`）

| 功能点 | 旧版 `http://127.0.0.1:3847/mcp` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| **9 工具 SSOT 启用矩阵** | 一份 MCP 定义一行，右侧 9 列开关直接勾选启用到哪些工具 +「写回各应用」 | 按单个工具分散为独立卡片，跨工具启用同一个 MCP 需手动重复录入 | **建议 P2 升级**为本地 SSOT（`mcp-hub.json`）+ 9 工具矩阵视图，兼容保留现有原子写与备份引擎。 |
| **从已安装应用一键导入** | 顶部「从应用导入」自动聚合各工具已有 MCP 到统一清单 | **缺失** | **建议 P2 补齐**。 |
| **插件与扩展 MCP 发现** | 自动发现 `~/.claude/plugins` 与 `~/.gemini/config/plugins` 下的 MCP，支持只读展示与「导入全局」 | **缺失** | **建议 P2 补齐**。 |
| **自动项目发现** | `project-discovery.js` 自动从最近工作区发现项目级 MCP | 仅依赖 `dm-store` 已有工作区手动授权且只覆盖 3 工具 | **建议 P2 增强**项目发现并保留安全授权边界。 |
| **`~/.grok/config.toml` 支持** | Grok Build 同时覆盖 `.cursor/mcp.json` 与 `~/.grok/config.toml` | 仅覆盖 `~/.cursor/mcp.json` | **建议 P2 补齐**。 |
| **跨设备 Live 查看 & 清单 Diff 预览** | 顶部 `设备` 切换 +「拉取清单」+ Diff 预览后确认应用 | 仅支持缓存的 `.mcp-skills.json` 草稿导入；未接入 `RemoteNode` 实时 `/extensions` 查看，无 Diff 对比弹窗 | **P0 接通实时查看** + **P2 补齐 Diff 弹窗与独立拉取清单按钮**。 |
| 原子写、备份回滚、真实 JSON-RPC 探活 | 均支持 | **新版已达到或超越旧版**（`toml_edit` 保注释、`tools/list` 计数、进程树强杀、密钥零回显） | 已达标。 |

---

### 3.7 Skills 托管（旧版 `/skills` vs 新版 `/extensions`）

| 功能点 | 旧版 `http://127.0.0.1:3847/skills` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| **SSOT 与同步方式 (`copy / symlink / auto`)** | 统一源目录 `~/.doramonitor/skills`，支持 9 工具矩阵开关与 `copy`/`symlink`/`auto` 同步方式 | 仅支持工具目录间手动「复制分发」，且扫描时跳过符号链接 | **建议 P2 补齐** SSOT、9 工具矩阵与可控符号链接模式。 |
| **4 作用域分类** | `全局 / 项目级 / 嵌套子 Skill / 插件扩展`（带项目折叠与「导入全局」） | 仅扫描全局 `~/.<tool>/skills` 一层目录 | **建议 P2 补齐**项目级 Skills、嵌套子 Skill 与插件 Skills 只读发现。 |
| **从目录/应用导入 & 批量写回** | 顶部「从目录导入」「写回各应用」 | **缺失** | **建议 P2 补齐**。 |
| **`~/.grok/{skills,commands}` & `.claude/commands`** | 扫描并展示 Grok/Claude/Cursor 命令与技能 | 仅扫描 `skills/` | **建议 P2 补齐**。 |
| **对端清单应用 Skill** | 可预览对端 Skills 并在 `live` 模式下查看/应用 | 对端清单仅展示 MCP 草稿导入，未展示对端 Skills 列表 | **建议 P1/P2 补齐**对端 Skills 只读清单展示。 |
| 仓库 (`owner/repo`) & `skills.sh` 市场 | 旧版 `v2.7.0` 亦标为「二期规划功能」 | 未实现 | 属于未来增量特性，不构成迁移缺口。 |

---

### 3.8 设置页 — 模型定价、Kimi `config.toml` 与 `models.dev` 目录

| 功能点 | 旧版 `http://127.0.0.1:3847/settings#prices` & `src/config-store.js` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| **联网更新价目 (`models.dev` 7,500+ 模型)** | 设置→模型定价内置在线目录搜索 + 一键「导入」到自定义定价（自动按当前币种换算 USD/1M） | `kimi_config.rs` 已拉取并缓存 `models.dev` 目录，但**缺少 `/api/catalog/prices` 搜索端点与定价页导入 UI** | **建议 P1 补齐**，后端数据已在手边，开发成本低。 |
| **自定义价目 `cacheWriteLong` 编辑** | 完整编辑 `input / cacheHit / cacheWrite / cacheWriteLong / output` | 后端支持 `cacheWriteLong`，前端自定义定价表格未暴露该列 | **建议 P1 补齐**。 |
| **官方价格表链接与高峰/空闲分行** | 显示官方定价文档链接 `sourceUrl`、DeepSeek 高峰/空闲独立行、5min/1h 缓存写 | 前端展示精简表，缺 `sourceUrl` 与分时段标注 | **建议 P1 补齐**。 |
| **Kimi `config.toml` 完整管理 UI** | Provider 增删改、模型别名 `[models.*]` 增删改、`[secondary_model]` 完整字段、`models.dev` 一键导入 Provider+模型 | 后端有 Provider 删改与 Model upsert，但**缺少 `DELETE /api/kimi-config/model`、缺少 `POST /api/kimi-config/catalog/import`、前端缺少删除 Provider 与模型别名管理表格** | **建议 P1 补齐**。 |

---

### 3.9 设置页 — 多设备同步、跨端互访（`RemoteNode`）与工具管理

| 功能点 | 旧版 `http://127.0.0.1:3847/settings#sync` & `#tools` | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| 隐私开关持久化 | 7 项隐私开关完整持久化回显 | **Bug (B1)**：`toDraft()` 漏了 `shareConfigManifest` 和 `advertiseSessionNode` | **P0 立刻修复**。 |
| 同步后端清单通道 | Local / WebDAV / SSH 均可同步 `.mcp-skills.json` | 仅 Local 后端（**B4**） | **P0 补齐 WebDAV/SSH**。 |
| **一键配对码（生成 / 复制 / 粘贴自动解析）** | `复制配对码` 一键生成含 URL+Token 的配对包；对端「粘贴对端配对码」自动填充设备名、URL、令牌 | 需手工分 3 栏复制粘贴 | **建议 P0/P1 补齐**（纯封装现有 `listenUrl`/`advertiseUrl` + 一次性轮换令牌）。 |
| 工具管理「检测工具」按钮与对端路径 | 支持按设备 tab（`本机`/`wsl`）查看各工具路径并一键「检测工具」 | 有 WSL 发现与多设备工具可见性切换，缺本地路径手动「立即检测」按钮 | **建议 P1 补齐**。 |

---

### 3.10 CC Switch 联动、Cursor/Grok 采集与 CLI 运维

| 功能点 | 旧版 (`src/ccswitch-bridge.js`, `src/cursor-usage.js`, `src/cli.js`) | 新版现状 | 差距评估 |
| --- | --- | --- | --- |
| **CC Switch 桥接** | 后台定时调度、默认桥接**对端多机汇总**（`includeLocal` 默认关）、读取 CC Switch `model_pricing`（BigInt）、写入 `duration_ms/latency_ms/first_token_ms`、每工具 `ccs-ssh-sync` 水位与进程级冲突检测、`watermark-reset`、持久化配置 UI | 仅手动触发、仅查本机前 500 条记录（**B2**）、无后台调度/配置持久化、无耗时字段与每工具水位 | **P0/P1 重点重构补齐**。 |
| **Cursor / Grok Build 在线对账** | 自动读 Cursor 本机鉴权并请求 `cursor.com` 官方用量 API，与本地 Grok CLI 逐轮对账去重 | `crates/dm-collect/src/cursor.rs` 仅读本地缓存文件 `cursor-usage.json`，无在线 API 拉取（`reconcile()` 仅在 `#[cfg(test)]`） | **建议 P3 补齐**（需注意凭据隐私与只读降级）。 |
| **CLI `status` 与 `status.cache`** | `doramonitor status` 输出紧凑单行文本（支持 `--style tmux`、`--range`、`--tool`、`--plan-price`、`--currency`），后台每 30s 刷新 `~/.doramonitor/status.cache` 供 tmux `cat` | `doramonitor status` 输出服务 JSON，无 `status.cache` 写入 | **建议 P3 补齐**：保留 `status --json` / `daemon-status`，恢复紧凑单行 `status`（`--style plain\|tmux`）与 `status.cache` 后台写出。 |
| **CLI 便捷性与离线 `sync`** | 裸 `doramonitor` 默认启动 `web`；支持 `-d`/`-p`/`--host`/`--no-scheduler`；`doramonitor sync` 可完全离线运行无需先启 `web` | 必须显式子命令；`doramonitor sync` 依赖运行中的 `web` 服务 | **建议 P3 补齐**默认子命令、短参数与离线 `sync` 运行模式。 |

---

## 4. 有意保留的新版设计差异（无需照搬旧版）

以下差异属于新版架构升级时**有意收紧或改进的边界**，不应为了 1:1 复古而倒退：

1. **严格回环监听 + `Origin` 同源 CSRF 校验**：新版主服务默认仅绑 `127.0.0.1` 并拦截跨站写请求；`RemoteNode` 默认关闭且使用独立端口与常量时间 HMAC 鉴权，**不默认开放远程写本机 MCP/Skills**（避免被入侵对端横向修改本机可执行命令）。
2. **安全会话正文渲染 (`SafeMarkdown`)**：不引入任意 HTML 渲染或外链图片自动加载，杜绝会话正文 XSS/SSRF。
3. **移除旧版 `daemon` 独立进程**：由单进程 `web --background` 与 Tauri 桌面端统一托管调度、监听和托盘。
4. **独立只读 `GET /api/quota`**：打开页面永不暗中触发外部网络请求或写盘，彻底消除旧版打开页面卡顿与静默丢错误问题。
5. **独立解耦的前端工程**：`frontend/` 不再依赖 `../web/` 与根 `package.json`，便于彻底退场旧版 Node 构建。

---

## 5. 推荐后续分批实施路线（P0 → P3）

建议按「**先止血修断链 → 再补高频体验 → 再升级扩展矩阵 → 最后收口全站生态**」分 4 批推进，每批均可独立验证提交：

### 批次 P0 · 缺陷修复与跨端闭环（建议 1–2 次提交，最高优先级）
1. 修复 `SyncSettingsPanel.tsx` `toDraft()` 漏回填 `shareConfigManifest` / `advertiseSessionNode`（**B1**）。
2. 补齐 WebDAV / SSH 传输层的 `.mcp-skills.json` 清单通道（**B4**）。
3. 接通 `SessionsPage.tsx` 与 `ExtensionsPage.tsx` 的 **RemoteNode 对端设备切换**（读取 `/api/remote-node/peer/{device}/sessions`、`/preview`、`/extensions`），并在 `RemoteNodePanel` 补齐「一键复制/粘贴配对码」（**B3**）。
4. 重构 `ccswitch.rs` + `KimiAndBridgePanel.tsx`：改为按全量已提交日汇总（默认对端 + 可选 `includeLocal`）桥接、移除 500 行截断、增加持久化配置（开关/路径/周期/`includeLocal`）与后台定时调度、写入 `duration_ms`/`latency_ms`/`first_token_ms`、补齐每工具 `ccs-ssh-sync` 水位与 `watermark-reset`（**B2**）。
5. 为前端增加 `PageErrorBoundary`，并收口总览页 `额度` 轻量视图与 `hiddenQuotaCards` 开关联动（**B5**）。

### 批次 P1 · 高频分析、额度与配置体验对齐（建议 2 次提交）
1. **洞察页增强**：后端 `/api/usage/query` 支持 `prev=1` 返回上一等长周期汇总，前端展示 WoW/环比徽标；补齐表格密度切换（`紧凑/舒适`）与顶部「立即同步」快捷按钮。
2. **假定缓存 (`assumed-cache`)**：在 `dm-core` 补齐零缓存 >2M / Grok Build 的 90% 假定缓存计算与 `AssumedBadge` 展示。
3. **额度页多端对齐**：支持消费同步对端的 `quotas[]`/`quotaSamples`，增加 `deviceScope`（全部/本机/单对端）与 `usageScope`（全客户端/单工具）切换及模型构成/置信度详情。
4. **会话页补完**：增加排序（更新时间/创建时间/Token × 升降序）、工具计数徽标、详情页「全部/仅提问」过滤、以及 Kimi 删除空工作区 UI 入口。
5. **定价与 Kimi 配置补完**：新增 `GET /api/kimi-config/catalog/prices` 与 `POST /api/kimi-config/catalog/import`、`POST /api/kimi-config/model/delete`；在定价页接入 `models.dev` 7,500+ 在线价目搜索一键导入与 `cacheWriteLong` 编辑列；在 Kimi 配置页补齐删除 Provider 与模型别名 CRUD 界面。

### 批次 P2 · MCP / Skills SSOT 矩阵与深度治理（建议 2 次提交）
1. **MCP SSOT 与 9 工具矩阵**：引入本地 `mcp-hub.json` 统一清单，提供 9 工具开关矩阵、「从应用导入」「写回各应用」、插件 MCP 发现（`~/.claude/plugins`、`~/.gemini/config/plugins`）、`~/.grok/config.toml` 支持、自动项目发现及清单 Diff 预览弹窗。
2. **Skills SSOT 与 4 作用域**：引入 `~/.doramonitor/skills` SSOT、`copy / symlink / auto` 同步模式、9 工具启用矩阵、项目级 Skills / 嵌套子 Skill / 插件 Skills 发现、「从目录导入」与对端 Skills 清单浏览。
3. **SSE 细粒度事件**：补齐 `quota-updated` / `sessions-updated` / `sync-updated` / `config-updated` 事件推送，移除同步面板 2 秒轮询。

### 批次 P3 · 全站国际化、CLI 生态与发布打磨（建议 1–2 次提交）
1. **全站 `zh-CN` / `en` 双语覆盖**：将 6 个主页面与全部弹窗接入 `useI18n()`，并同步本地化 Tauri 托盘菜单（**B6**）。
2. **CLI 与 tmux 生态对齐**：支持裸 `doramonitor` 默认启动 `web`、`-p`/`-d`/`--no-scheduler`、`doramonitor sync` 离线独立执行、紧凑单行 `doramonitor status --style plain|tmux` 及后台每 30s 刷新 `~/.doramonitor/status.cache`。
3. **Cursor 在线对账 & 版本检查 & 新手引导**：补齐 Cursor `cursor.com` 可选在线对账、只读 GitHub Releases 版本检查提示与总览页 `FirstRunCard`。
4. **多平台实机验收**：在 Windows / macOS / Linux 实机验证安装包启动、升级恢复、回退，以及真实 WSL/SSH/LAN 联调与宽窄屏视觉截图回归。
