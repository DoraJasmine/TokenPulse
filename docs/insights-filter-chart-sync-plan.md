# 洞察筛选 / 图表 / 对端同步 — 需求整理与实施方案

> 版本: v1.3（2026-11-29）  
> 状态: **Phase A–D 已落地**（日历日五档、多选+prefs、趋势维切换+宽屏布局、同步 v7 `requests[].w` + 对端工作区请求明细）  
> 关联: [usage-insights-requirements.md](./usage-insights-requirements.md)（R1–R4 已落地基线）· [architecture.md](./architecture.md) · [sync.md](./sync.md) · [api.md](./api.md) · [features.md](./features.md) · [future-roadmap.md](./future-roadmap.md)

本文档整理洞察 / 总览相关 **15 项需求**（原 14 项 + 总览多选与筛选同步），对照当前代码给出根因与可行性，并给出可分阶段交付的详细方案。采集层、行存、`usage-merge`、同步 codec **允许按架构边界扩展**以满足对端工作区与请求级属性。

---

## 1. 目标一句话

把**总览 + 洞察**做成「**可多选、带图标与 Token、时间口径统一、跨页筛选信号同步、图表与表格联动、本机与对端工作区同级明细**」的用量分析面；同步协议补齐请求级工作区属性，支撑对端工作区筛选与对端设备明细。

---

## 2. 需求清单

| # | 截图 | 需求摘要 | 类型 |
| --- | --- | --- | --- |
| 1 | 图一 · 工具下拉 | 选项旁显示**工具图标** + **Token 量** | UI / 数据展示 |
| 2 | 图二 · 模型下拉 | 各模型增加**图标**（供应商/家族标）+ 建议同步显示 Token | UI |
| 3 | 图三 · 工作区下拉 | 先显示**所属设备**，再显示**Token 用量**（本机 + 对端） | UI / 数据 |
| 4 | 图四 / 图五 | 时间筛选统一为：**今天（当地 0 点后）/ 近 24h / 近 7d / 近 30d / 全部**；总览与洞察一致 | 产品口径 |
| 5 | 洞察筛选条 | **工具、设备、工作区、模型**均支持**多选**；需成熟交互 | 交互 + API |
| 6 | 图六 · 热力与趋势 | 热力与每日趋势的**排版**再斟酌（留白、比例、对齐） | 布局 |
| 7 | 热力图 hover | 稳定显示：日期 / Token / 请求数 / 金额 / 缓存命中；修「有时不显示」+ 换好看的浮层 | Bug + UI |
| 8 | 选工作区后 | 上方/明细区「详细信息」不刷新或不显示 | Bug |
| 9 | 图八 | 选工作区后下方 **请求日志 / 工具 / 模型** 无变化 | Bug（与 8 同源 + 对端缺口） |
| 10 | 图九 / 图十 | 点折线日期 → **筛选下方三表**；**不要**弹出「当日明细」聚焦卡/弹层 | 交互改写 |
| 11 | 每日趋势 | 可切换 **按工具 / 按模型**；显示**各分项曲线**，不能只有「合计」 | 图表数据 |
| 12 | 同步协议 | `requests[]` 增加**工作区**属性 | 协议 |
| 13 | 对端工作区 | **实现对端工作区**筛选与明细（与本机同级能力） | 功能 |
| 14 | 对端设备 | 对端信息像本机一样详细，且能同步过来 | 功能 / 协议 |
| 15 | 总览（补充） | 设备 / 工具下拉同样**多选 + Token**；与洞察的**筛选信号同步** | UI + 状态 |

---

## 3. 现状基线（代码调研）

### 3.1 筛选条

- 位置: `web/src/App.jsx` 洞察顶栏。
- 形态: 单选 `Select`（工具 / 设备 / 范围 / 工作区 / 模型）。
- 持久化: `localStorage` 键如 `kcd_ws`；工具/模型等同理。
- 图标: 表格内已用 `ProviderMark`（`web/src/components/usage/ProviderMark.jsx`，按**工具 id** 出标）；**下拉项本身无图标、无 Token 副文案**。
- 模型图标: `ProviderMark` 明确**不按模型供应商**选标；模型下拉目前纯文本。

### 3.2 时间范围

| 页面 | 当前选项 | 文件 |
| --- | --- | --- |
| 洞察 | `today` / `7d` / `30d` / `all` | `App.jsx` `RANGES` |
| 总览 | `24h` / `7d` / `30d` / `90d` | `HomePage.jsx` `RANGES` |
| 热力+趋势卡内 | 仅 `7d` / `30d` | `App.jsx` `insightRange` |

后端 `usageStartDay` / `store` 查询已支持 `today`、`7d`、`30d`、`all`；**`24h` 滚动窗**在洞察路径未统一，总览有独立 usage query。

### 3.2.1 总览筛选现状（需求 15）

- `HomePage.jsx`：`prefs = { metric, range, device, tool }`，键 `kcd_usagehome_prefs`。
- 工具下拉已有 `ProviderMark` 图标，**无 Token 列**；设备/工具均为**单选**。
- 与洞察 `App.jsx` 的 `tool` / `device` / `range` / `kcd_ws` **各自为政**，跨页不同步。

### 3.3 热力与趋势

- 布局: 已改为**单卡上下堆叠**（热力在上、趋势在下）；`dense` 热力仍 `max-w-xs|md|xl`，宽屏右侧易留白（图六问题）。
- 热力 hover: `Heatmap.jsx` 用浏览器原生 `title=`。已知问题：
  - 悬停延迟长、部分环境下不触发；
  - `hover:scale-125` 放大后指针易离开格子 → title 消失（「有时不显示」）；
  - 原生 tooltip 不可样式化（图七「不好看」）。
- 点击热力/趋势点: `setDayDetail(date)` → `DayDetailDialog`（图十「当日明细」弹层）。**这与需求 10 目标相反**。
- 趋势序列: `insightTrendChart` 在有 `dailyByModel` 时多序列；**工作区筛选开启时强制单条「合计」**（`App.jsx` 注释明确）。无「按工具 / 按模型」切换。

### 3.4 下方三表 `InsightTables`

- 入参: `range, tool, device, workspace, modelFilter` + `tools`/`models` 数组。
- 请求日志: `GET /api/usage/records`。
- 工具/模型 Tab: **完全依赖父组件传入的聚合数组**，自身不再按 workspace 二次拉取。
- 选中 `peer:*` 工作区时: `peerWorkspaceNoDetail=true`，日志区展示「对端工作区暂无请求明细」文案。

### 3.5 需求 8 / 9 根因（已确认）

```
选中 peer: 工作区
  → peerSelected === true
  → usageQuery effect 主动 setUsageData(null)   // App.jsx ~389–391
  → tools = usageData?.tools || … 退化为「未按工作区过滤」或空
  → visibleModels 走 peer 分支，明细能力阉割
  → /api/usage/records 在 peerWs 时强制 rows=[], peerWorkspaceNoRequestDetail

选中本机工作区
  → usageQuery 带 workspace= 应刷新 KPI/tools/models
  → 若 UI「看起来没变」：可能是列表仍回退到 data?.byTool（全局），
    或模型/日志接口与筛选态不一致；需在本机路径加回归用例钉死。
```

结论: **对端工作区路径是结构性缺口（不是偶发渲染 bug）**；本机路径应能工作，但要补测试与 UI 回退逻辑，避免 `usageData` 空时静默显示「全量」。

### 3.6 同步协议现状

- `SUMMARY_VERSION = 7`（`src/sync.js`）: `days` + `wsDaily`/`wsNames`/`wsSalt` + **近 7 日** `requests[]`（字段 `i,t,l,m,w?,iv,o,cr,cc,…`）；`w` 与 wsDaily 同槽哈希。
- **`requests[]` 无工作区字段**；还原 peer 请求时 `project: null`（`summaryToRecords`）。
- 日级对端工作区: `wsDaily` 已有（哈希槽 + `wsNames` 显示名），`/api/usage/peer-workspaces` 可列表。
- 请求级对端日志: 仅 7 日窗口，且**无法按工作区过滤** → 需求 12–14 的核心协议缺口。

隐私红线（保持）: 同步载荷**不传明文路径**；工作区只用盐哈希槽 + 可选显示名（已有 `wsNames`）。

---

## 4. 交互调研（多选 · 成熟产品模式）

参考: [Visa Multiselect](https://design.visa.com/components/multiselect/usage/)、[Visa Filters](https://design.visa.com/patterns/filters/)、[ServiceTitan Filter Bar](https://anvil.servicetitan.com/docs/components/filter-bar/web)、[Watermark Insights Filter Data](https://ripple.watermarkinsights.com/patterns/filter-data/)、Speckle Dashboard Filters。

### 4.1 推荐交互（洞察筛选）

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 控件 | **折叠式多选下拉 + Checkbox 行** | 选项多、空间紧；对齐现有 Select 槽位 |
| 选后菜单 | **保持打开**直到失焦/Esc | Visa: 选一项就关会挫败多选 |
| 触发器文案 | 0 选 /「全部」；1 选显示名称；≥2 显示「已选 N」或首项 +N | 避免触发器撑破 |
| 已选反馈 | 筛选条下方 **可移除 Chip** + 「清除筛选」 | 一眼看到生效条件 |
| 维内语义 | 同一维多选 = **OR** | 工具∈{Cursor,Codex} |
| 维间语义 | 跨维 = **AND** | 工具 ∩ 设备 ∩ 工作区 ∩ 模型 ∩ 日 |
| 与「全部」关系 | 「全部」= 空选择集；勾任意具体项时取消「全部」；清空具体项回「全部」 | 避免「全选所有 checkbox」与 all 语义冲突 |
| 即时性 | **即时应用**（无 Apply）；Chip 删除即时 | 洞察页筛选维度可控，延迟确认收益低 |
| 长列表 | 工作区/模型 ≥ ~12 项时菜单内 **搜索框** | Visa/Carbon 惯例 |

时间范围保持**单选**（互斥预设），不做多选。

设备多选: 「本机 + 若干 peer」OR；「全部设备」= 不限设备。与现有 `device=all|local|<name>` 扩展为列表。

### 4.2 下拉行信息架构（需求 1–3）

```
[☐] [icon]  名称（可截断）              12.4M
            副行: 设备名（仅工作区）      ↑ Token 右对齐 tabular
```

- 工具: 复用 `ProviderMark` + `usageData.tools[].totalTokens`（或当前 range 聚合）。
- 模型: 新增 `ModelMark`（按 resolved/provider 家族色块或字母标；有资产则用）；右侧 Token。
- 工作区: 左侧小设备点/徽章（本机 / peer 名）；右侧 Token；名称用别名优先。

---

## 5. 详细方案（分 Phase）

### Phase A — 修 Bug + 时间口径统一（优先，低协议风险）

**A1. 热力图 Tooltip（需求 7）**

- 去掉依赖原生 `title` 作为唯一信息源。
- 使用受控浮层（Portal + `position: fixed`，跟随格子 `getBoundingClientRect`）：
  - 字段: 日期、Token、请求数、金额、缓存命中率（已有 `cellTitle` 数据）。
  - `pointer-events: none`；`hover:scale` 时用 `mouseenter/leave` 绑在格子上，离开格子 100ms debounce 关闭，避免放大丢悬停。
- 空日格子: 仍可显示日期 + 「无用量」。

**A2. 日期点击 → 筛选而非弹层（需求 10）**

- 新增状态 `dayFilter: null | "YYYY-MM-DD"`（可持久化可选）。
- 热力 `onDayClick` / 趋势 `onPointClick`: `setDayFilter(date)`；**不再** `setDayDetail`。
- `DayDetailDialog` 从主路径移除（或仅保留从别处显式入口，默认不做）。
- 趋势图: 点击日时画**选中竖线**；下方 Chip「日期: MM-DD ✕」。
- Hover 浮层（轻量 tooltip）保留；**不要**再开图十那种大弹层。
- `InsightTables` / `fetchUsageRecords` / `usageQuery`: 增加 `from`/`to` 收紧到该日本地 0:00–次日 0:00（或与现有 range 求交）。

**A3. 本机工作区筛选回归（需求 8/9 本机侧）**

- `tools={usageData?.tools ?? []}`：**禁止**在 `wsActive` 时回退到全局 `data.byTool`。
- 加载中明确 skeleton；失败显示错误而非静默全量。
- 单测/冒烟: 选本机工作区 → tools/models/logs 计数变化。

**A4. 时间预设对齐（需求 4）**

统一枚举:

| value | 语义 |
| --- | --- |
| `today` | 当地日历日 00:00 → now |
| `24h` | 滚动近 24 小时 |
| `7d` | 近 7 个本地日历日（或与现网一致的 rolling，需在实现时钉死一种并写进 api.md） |
| `30d` | 近 30 日 |
| `all` | 不限 |

- 洞察顶栏 + 总览 `HomePage` `RANGES` 同步替换（去掉总览单独的 `90d`，或降为次要「更多」——**默认按你的五档**）。
- 热力/趋势卡内 range 与顶栏打通，或同样提供五档中的子集（建议: 跟随顶栏，卡内不再重复两档 Tabs；若保留卡内，至少扩到 today/24h/7d/30d）。

交付物: 前端 + 少量 `usageStartDay`/`HomePage` 查询参数；文档更新 `api.md`。

---

### Phase B — 筛选 UX：图标 / Token / 多选 + 跨页同步（需求 1–3、5、15）

**B1. 组件 `FilterMultiSelect`（总览与洞察共用）**

- Props: `options[{value,label,icon?,token?,meta?}]`, `value: string[]`, `onChange`, `allLabel`, `searchable`.
- 基于 Popover + Checkbox（shadcn），不绑死 Radix Select（单选关闭行为不适合）。
- 总览设备/工具、洞察四维全部换用此组件；时间仍为单选分段控件。

**B2. 跨页筛选信号同步（方便可落地方案）**

不做全局 Redux；沿用现有「偏好进 localStorage」扩展点，抽一层共享模块：

```
web/src/lib/filter-prefs.js   // 唯一读写入口
  KEY = "doramonitor_filters_v1"
  schema:
    version: 1
    range: "today"|"24h"|"7d"|"30d"|"all"
    tools: string[]           // [] = 全部工具
    devices: string[]         // [] = 全部设备；含 "local" | peer 名
    workspaces: string[]      // 洞察专用；总览忽略
    models: string[]          // 洞察专用
    day: string|null          // 洞察日下钻；切页可保留或进洞察时消费
    homeMetric: "cost"|"tokens"|"limits"  // 总览专用
```

| 信号 | 总览 | 洞察 | 同步策略 |
| --- | --- | --- | --- |
| `range` | ✅ | ✅ | **双向共享** |
| `tools` | ✅ 多选 | ✅ 多选 | **双向共享** |
| `devices` | ✅ 多选 | ✅ 多选 | **双向共享** |
| `workspaces` / `models` / `day` | — | ✅ | 仅洞察；总览不展示不覆盖 |
| `homeMetric` | ✅ | — | 仅总览 |

- 读写: `loadFilterPrefs()` / `patchFilterPrefs(partial)`；`storage` + 同页 `CustomEvent("doramonitor:filters")` 通知，保证同 SPA 内总览↔洞察即时一致。
- 迁移: 首次加载合并旧键 `kcd_usagehome_prefs`、`kcd_ws`、洞察 tool/device/range，写完后以 v1 为准（旧键可读一轮后废弃写入）。
- **交互底线**: 用户在总览勾选 Cursor+Codex，切到洞察必须仍是这两项；改 range 同理。若某页暂不支持某值（如洞察尚未接 `24h` 的过渡周），显示该档并尽快在 Phase A 对齐，**禁止静默丢弃选择**。

**B3. API 契约扩展**

- `/api/usage/query`、`/api/usage/records`、汇总入口:
  - `tool=a,b`（**逗号分隔**，与现网单值兼容）；同理 `device` / `workspace` / `model`。
- SQL: `WHERE tool IN (…) AND …`；空数组 = 不加该维条件。
- `store.recordsPage` / `usage-merge` / query 聚合同步支持数组（扩展现有端口，不另起平行 API）。

**B4. 下拉 Token**

- 边缘计数：应用**其余维**、不应用**本维**（避免勾上变 0）。
- 总览工具行 Token 与列表区同源（当前 range × 已选设备）。

**B5. 模型图标**

- `ModelMark`: 由 `modelResolved` / 名称启发式映射家族标；不与工具标混用。

---

### Phase C — 每日趋势多序列 + 布局（需求 6、11）

**C1. 维度切换**

- 趋势卡增加分段: **按工具 | 按模型**（默认按模型，或记住上次）。
- 数据:
  - 本机: `usageQuery` 扩展返回 `dailyByTool` / `dailyByModel`（按日 × 维聚合）。
  - 有筛选时仍出多序列（只含筛选命中的 key），**禁止**折叠成单条合计；可另提供「显示合计」开关默认关。
- Top N（如 8）+ 「其他」桶，颜色沿用 `MODEL_FALLBACK` / `TOOL_COLORS`。
- 堆叠 / 非堆叠控件保留。

**C2. 排版（需求 6）**

候选（实现前用一版可切换 CSS 验收）:

1. **宽屏左右**: 左热力（固定日历比例）、右趋势（flex-1）；窄屏仍上下。
2. **保持上下但热力通栏**: 去掉 `max-w-xl`，格子随容器变大，减少右侧空白。
3. **热力迷你条 + 趋势主视觉**: 热力高度压缩为「日历条」，趋势占主高度。

建议默认试 **2**（改动小、解决留白），宽屏再加 **1** 的 `lg:grid lg:grid-cols-[auto_1fr]`。

---

### Phase D — 同步协议 v7 + 对端工作区 / 对端明细（需求 12–14）

**D1. 协议 `SUMMARY_VERSION = 7`**

在 v6 `requests[]` 每行增加:

```json
{
  "i": "…",
  "t": 1730000000000,
  "l": "cursor",
  "m": "gpt-…",
  "w": "a1b2c3d4",
  "iv": 0, "o": 0, "cr": 0, "cc": 0
}
```

- `w`: 与 `wsDaily` **同一套** `wsSalt` 哈希槽（短 hex，与现网 `wsDaily` key 对齐）；未知工作区省略或 `"unknown"`。
- 旧 v6 对端无 `w`: 读端视为 unknown，不进具体工作区筛选。
- `wsNames` / `wsDaily` 继续提供显示名与日汇总（对端工作区 KPI 仍可走日汇总，不单靠 requests）。

**D2. 还原**

- `summaryToRecords`: `workspaceKey = peer:${w}`，`workspaceName = wsNames[w]`；保留 `peerRequest: true`。
- `peerRequestRecordsCached` 可按 workspace 过滤。

**D3. API**

- `/api/usage/records`: **删除**「peerWs 则清空 rows」短路；改为按 `w` 过滤 peer 请求。
- `/api/usage/query`: 对端或混合设备时，工作区/工具/模型聚合可来自:
  - 优先: 窗口内 peer requests 聚合；
  - 窗口外: `wsDaily` / `days` 降级（无逐请求、模型维可能变粗），UI 显示「对端逐请求仅近 N 日」。

**D4. 前端**

- 去掉 `peerSelected → usageData=null` 的一刀切；改为 `fetchUsageQuery` 支持 peer workspace，或专用 `fetchPeerWorkspaceQuery`。
- `InsightTables` 去掉「永远无明细」死文案；仅在无 `w` 的旧摘要时提示升级同步。

**D5. 对端设备「像本机一样详细」（需求 14）**

分层达成:

| 能力 | 近 7 日（有 requests） | 更早历史 |
| --- | --- | --- |
| 日 Token / 费用 | ✅ `days` | ✅ |
| 工作区日汇总 | ✅ `wsDaily` | ✅ |
| 逐请求日志 | ✅ + `w` | ❌（除非扩大窗口） |
| 工具/模型表 | ✅ 由 requests 或 days 聚合 | ⚠️ 仅 days（无工作区交叉时较粗） |
| 小时分布 | ✅ 有请求时间戳 | ❌ |

可选增强（单独评估体积）:

- `REQUEST_WINDOW_DAYS`: 7 → 14/30（摘要体积上涨，需上限与测试）。
- 或按工作区只同步 Top 请求 — 复杂度高，**不进 v7 最小集**。

额度/配额类对端字段维持现有 `codexQuota` / `quotaUsage` 路径，不与本需求混绑。

**D6. 兼容**

- 读: v4–v6 摘要继续可用；无 `w` 则对端工作区请求明细不可用。
- 写: 本机升 v7；文档与 `sync.md` / `SUMMARY_VERSION` 注释同步。

---

## 6. 建议实施顺序与依赖

```mermaid
flowchart LR
  A[Phase A 日筛选/Tooltip/时间/本机回归] --> B[Phase B 多选+图标Token]
  A --> C[Phase C 趋势多序列+布局]
  B --> D[Phase D 协议v7+对端工作区]
  C --> D
```

| Phase | 需求覆盖 | 预估体量 | 风险 |
| --- | --- | --- | --- |
| A | 4, 7, 8–9(本机), 10 | 中 | 低 |
| B | 1, 2, 3, 5, **15** | 中高 | API 多值 + 跨页 prefs |
| C | 6, 11 | 中 | 查询性能 |
| D | 12, 13, 14, 8–9(对端) | 高 | 协议/体积/隐私 |

**建议**: 先合 A → B（含总览多选与跨页同步）与 C 可并行 → D 单独版本说明。

---

## 7. 验收标准（摘要）

1. 工具/模型/工作区下拉可见图标（或家族标）与 Token；工作区可见设备归属。
2. **总览与洞察**时间档均为 今天 / 24h / 7d / 30d / 全部；总览无 90d。
3. 洞察四维 + 总览设备/工具均可多选；Chip 可删；维内 OR、维间 AND。
4. **跨页**: 总览改 tools/devices/range 后进洞察一致，反之亦然。
5. 热力 hover 稳定五字段浮层；不依赖原生 title。
6. 点趋势/热力某日 → 下方三表仅该日；无「当日明细」大弹层（小时分布仅次要入口）。
7. 趋势可切换工具/模型，默认多序列而非单一合计。
8. 本机选工作区 → KPI、三表、趋势均变化。
9. 对端选工作区（双方 ≥ v7）→ 近窗请求日志 + 工具/模型表有数据；旧对端有降级提示。
10. 同步 JSON 含 `requests[].w`；载荷无明文路径。

---

## 8. 明确不做 / 延后

- 自定义任意日期 range picker（五档之外）。
- 同步提示词、会话正文、绝对路径。
- 对端全历史逐请求（窗口保持 7，体积优先；若后续不够再开独立议题）。
- 筛选 Apply 批确认（即时应用）。
- **不上独立「日志平台」**（见 §11）；诊断沿用现有 console / 同步页失败原因。

---

## 9. 文档与测试义务

实施各 Phase 时同步更新:

- `docs/sync.md`（v7 `requests[].w`）
- `docs/api.md`（多值 query、day 边界、`24h`、日历日 `7d`/`30d`）
- `docs/features.md`（总览/洞察筛选、跨页同步）
- `docs/architecture.md`（`filter-prefs`、协议扩展点一句）
- 测试: sync round-trip；records/query 多值与 peer workspace；手测「总览↔洞察筛选一致」「选工作区三表变化」「点日期不下钻弹层」。

---

## 10. 已拍板口径（2026-11-29）

| # | 议题 | 决定 |
| --- | --- | --- |
| 1 | `7d` / `30d` | **本地日历日**（与 `today` 同日界）；仅 `24h` 为滚动小时窗 |
| 2 | 总览 `90d` | **去掉**；长尾用 **全部** |
| 3 | `REQUEST_WINDOW_DAYS` | **保持 7**（控制摘要体积）；对端明细靠 v7 `w` + 现有窗 |
| 4 | 热力布局 | **先通栏放大去留白**；宽屏再加左右分栏增强 |
| 5 | `DayDetailDialog` | **主路径移除**；可选次要「小时分布」入口，不挡日筛选 |
| 6 | 总览多选 / Token / 跨页同步 | **做**（需求 15）；prefs 共享模块 |
| 7 | 采集 / 同步改动 | **允许**：在 `tools/*` → `workspaces` → `store` → sync codec 链上扩展字段与查询，遵守分层与隐私红线 |
| 8 | 其余交互细节 | 按本文 Visa 式多选 + 即时 Chip；保证交互正确优先于完美同步拓扑 |

---

## 11. 架构可扩展性与「要不要建 log 系统」

### 11.1 现有扩展点（沿用，不另起炉灶）

架构上用量链路已是可插拔端口（见 [architecture.md](./architecture.md)）:

```
tools/*.js（采集）→ workspaces.js → store.js（行存）
                 ↘ sync.js buildSummary（codec）→ peer 缓存
usage-merge.js（本机+对端整理）→ /api/usage/* → web
```

本方案扩展方式:

| 层 | 怎么扩 | 原则 |
| --- | --- | --- |
| 采集 | 记录已有 `project`；归一仍走 `workspaces.js` | 新工具适配器只多字段、不改桶语义 |
| 行存 | `recordsPage` / query 增加 `IN` 列表参数 | 唯一 SQL 入口仍是 `store.js` |
| 同步 | summary **版本号 + 可选字段**（v7 `w`） | 旧版本可读；未知字段忽略 |
| 合并 | `usage-merge.js` 认多值 device/tool | 不把 peer 特例散落进 UI |
| 前端 | `filter-prefs.js` + `FilterMultiSelect` | 总览/洞察只消费同一契约 |

结论: **信息系统架构支持本需求扩展**；重大分叉（例如对端全量逐请求无限窗、明文路径）才需要再问你。

### 11.2 Log / 诊断

| 选项 | 结论 |
| --- | --- |
| 新建独立「日志系统 / 可观测平台」 | **不做**（过重，与个人本机看板不成比例） |
| 同步失败原因 | 继续 `sync.state` + 同步页展示（已有） |
| 开发期诊断 | `debug` / 现有测试断言；协议变更加 round-trip 单测 |
| 可选后续 | 若排障反复不够，再加「同步摘要自检」面板（字段版本、`requests` 有无 `w`、窗口天数）——仍非通用 log 管道 |

用户可见的「请求日志」Tab（`InsightTables`）是**用量明细表**，不是运维 log；Phase D 只扩展其数据源，不改成日志系统。

---

## 12. 实施进度

| Phase | 状态 | 备注 |
| --- | --- | --- |
| A | **已落地** | 五档时间、热力受控 tooltip、日 Chip 筛三表、去掉当日弹层主路径、本机 ws 不回退全局 byTool、`aggregate` 日历日 |
| B | **已落地主路径** | `FilterMultiSelect`、下拉图标/Token、`doramonitor_filters_v1` 跨页同步、query/records 逗号多值 + `list-filter.js` |
| C | 待做 | 趋势按工具/模型多序列 + 布局 |
| D | 待做 | 协议 v7 `w` + 对端工作区明细 |

## 13. 下一步

继续 **Phase C**（每日趋势按工具/模型多序列与排版），再 **Phase D**（同步 v7）。
