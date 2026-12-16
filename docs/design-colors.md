# 配色方案（Design Colors）

本文是 **TokenPulse** 唯一配色约定。改色时先改代码入口，再同步本文；不要在组件里另起一套 hex。

## 1. 入口

| 层级 | 文件 | 用途 |
|------|------|------|
| CSS 语义色与表面变量 | `frontend/src/styles.css`（`:root` / `:root.light`）与 `frontend/tailwind.config.cjs` | 画布 `--background`、一级表面及悬停色 `--well` / `--well-strong`、凹槽控件 `--segment-track` / `--segment-thumb`、设备微标 `--chip-device*`、边框、热力图语义色（`--heat-past-0..4` / `--heat-focus-1..4` / `--heat-focus-ring`）、微光强度（`--glow-a`）、`--tool-*`、`--model-*`、`--chart-1..8`、`--chart-ghost`、`--chart-weekend`、`--chart-hover`、`--ring-tint`、`--ring-passed`、`--token-*` |
| 表面工具类与字阶 | `frontend/src/styles.css`（`@layer components`） | `.tp-well`、`.tp-well-sub`、`.tp-panel-card`、`.tp-tool-btn`、`.tp-device-chip`、`.tp-quota-card*`、`.tp-accounts-grid`、`.tp-quota-grouped`、`.tp-qdetail-*`、`.tp-qconfig-*`、`.t-display` / `.t-metric` / `.t-quota-value` / `.t-strong` / `.t-label` / `.t-body` / `.t-caption` / `.t-micro` |
| 布局与响应式容器 | `frontend/src/pages/usageLayout.css` 与组件级 `@container` | `usage` / `sum` / `quota` / `accounts` / `qcard` / `acard` / `qdetail` / `tl` 容器断点规则 |
| 前端色板与模型映射 | `frontend/src/lib/format.ts`、`frontend/src/lib/modelIdentity.ts`、`frontend/src/lib/quotaPresentation.ts` 与 `frontend/src/components/Icons.tsx` | `TOOL_COLORS`、`MODEL_VECTORS` / `resolveModelFamily()`、`CHART_FALLBACK_COLORS`、`TOKEN_TYPE_COLORS`、`toolColor()`、`seriesColor()`、套餐徽章映射与矢量图标 |

前端引用：

- 全站主页面板 → `.tp-well`（统一 12px 圆角与极淡描边）
- 浮层弹窗与下拉 → `--shadow-panel` / `.tp-panel-card`
- `ProviderMark`、用量页排行与趋势图 → `TOOL_COLORS` / `toolColor()`
- `ModelMark`（请求日志、模型表与弹窗）→ `--model-*` 成对语义变量 + `resolveModelFamily()` 内联矢量 SVG（与工具色 `--tool-*` 解耦；Gemini 使用单份静态 `/models/gemini-sparkle.svg` 四色渐变星，Kimi 使用前景深色 `K` + 品牌蓝右上圆点双色矢标）
- `ActivityHeatmap` → 全 90 天统一品牌蓝连续色阶（`--heat-focus-0..4` / `--heat-past-0..4`，`0` 为中性底色，`1..4` 为四级品牌蓝）与 `--heat-focus-ring`（今天内描边；选中单日使用 `2px` `--primary` 外轮廓）
- 额度账号卡 → `--glow-a` 配合 `toolColor()` 实现左上角微光与 `30×30px` 工具色图标底座（内部使用 `20px` 纯透明 SVG 图标，无白底方框）；设备徽标使用 `--chip-device / --chip-device-fg / --chip-device-ring`（`.tp-device-chip`）
- `QuotaConsumptionSection` → `QuotaConsumptionBar`（普通 `--primary`，超 100% 溢出段渐变 `--warning`，无采样 `2px` 虚线轨）
- `TrendAreaChart`（柱状 / 曲线）→ `seriesColor()`、`--chart-ghost`、`--chart-weekend`、`--chart-hover`
- 用量概况「各工具贡献」台账 `4px` 占比条 → `toolColor()`；Token 构成仅在「缓存命中」`HoverCard` 中以数值列出
- 用量模型趋势 → `CHART_FALLBACK_COLORS` 序色

## 2. 主题语义色与表面层次（CSS 变量）

持久结构仅有 L0 画布和 L1 业务模块两层。侧栏以细线区隔。每个独立模块使用同级 `.tp-well`，留出 16px 间距。内部用透明行、标题、分割线和留白组织信息，禁止再套带边框或底色的分组卡。

| 用途 | 变量 | 亮色 `:root.light` | 暗色 `:root` |
| --- | --- | --- | --- |
| L0 画布 | `--background` | `220 20% 97.5%` | `220 16% 8.5%` |
| 侧栏 | `--sidebar` | `220 20% 97.5%` | `220 18% 7.2%` |
| L1 一级表面 | `--well` | `0 0% 100%` | `220 14% 12%` |
| 1px 发丝边 | `--well-ring` | `220 15% 89% / 0.85` | `var(--border) / 0.55` |
| 悬停 | `--well-strong` | `220 18% 96.8%` | `220 14% 15.2%` |
| 局部轨道 | `--well-sub` | `220 18% 95.5%` | `220 14% 15.2%` |
| 不透明表头 | `--table-head` | `220 20% 97.6%` | `220 14% 14.2%` |
| 新请求竖条与淡底 | `--request-fresh-accent` | `29 92% 46%` | `36 98% 62%` |
| 控件与浮层 | `--card` | `0 0% 100%` | `220 14% 14.5%` |
| 表面按钮与筛选触发器 | `--control-surface` | `0 0% 100%` | `220 14% 16%` |
| 表面按钮悬停 | `--control-surface-hover` | `220 18% 97.5%` | `220 14% 19%` |
| 表面按钮描边与阴影 | `--control-surface-ring` | `0 0 0 1px hsl(var(--border) / 0.9), 0 1px 2px rgb(15 23 42 / 0.04)` | `0 0 0 1px hsl(var(--border) / 0.8), 0 1px 2px rgb(0 0 0 / 0.25)` |
| 分段轨道 | `--segment-track` | `220 16% 93.5%` | `220 20% 6% / 0.72` |
| 分段滑块 | `--segment-thumb` | `0 0% 100%` | `222 14% 18%` |
| 主色与焦点环 | `--primary` / `--ring` | `222 77% 56%` | `222 91% 63%` |
| 热力图品牌蓝色阶 | `--heat-past-0..4` / `--heat-focus-0..4` | `220 14% 94%` → `222 78% 48%` | `220 12% 16.5%` → `220 92% 65%` |
| 热力图今天描边 | `--heat-focus-ring` | `222 78% 34% / 0.9` | `215 28% 94% / 0.9` |
| 额度卡工具色微光强度 | `--glow-a` | `7%` | `11%` |
| 设备微标表面 / 文字 / 描边 | `--chip-device*` | `220 14% 94%` / `220 12% 38%` / `220 14% 85%` | `220 14% 18%` / `215 14% 72%` / `220 14% 26%` |

筛选菜单展开或筛选条件生效时，触发器使用 `--primary` 描边。分段控件保留凹槽轨道。表格吸顶表头使用不透明的 `--table-head`。

菜单、HoverCard、Modal 和 Tooltip 使用 `--shadow-panel`，页面常规区块禁用重阴影。表头固定列沿用表头色，正文固定列沿用一级表面色。减少动态效果时，新请求以静态竖条与浅底提示。图表辅助色使用 `--chart-ghost`、`--chart-weekend`、`--chart-hover`；90 天活动热力图全周期使用统一品牌蓝连续色阶（`--heat-focus-0..4` / `--heat-past-0..4`），今天与选中单日通过正交轮廓标识；额度账号卡左上角通过 `color-mix()` 与 `--glow-a` 叠加极淡的工具色微光，并在 `30×30px` 工具色浅底底座内居中渲染 `20px` 纯透明 SVG 图标（仍在单一 L1 表面内）。

## 3. 工具与模型语义品牌色

### 3.1 工具品牌色（`--tool-*`）

与 `frontend/src/styles.css` 及 `frontend/src/lib/format.ts` 中的 `TOOL_COLORS` 一致：

| 工具 id | 色值 | 备注 |
|---------|------|------|
| `kimi-code` | `#00A0E9` | |
| `zcode` | `#3B82F6` | |
| `codex` | `#10A37F` | |
| `claude-code` | `#D97757` | |
| `dsh` | `#4D6BFE` | |
| `antigravity` | `#1A73E8` | |
| `omp` | `#D946EF` | |
| `cursor` | `#E8710A` | |
| `gemini` | `#4285F4` | 仅 MCP / Skills 页面图标使用 |

总览 / 洞察折线：**图例色 = 面积/描边色**；非堆叠默认、堆叠可选。

### 3.2 模型图标语义色（`--model-*`）

与 `frontend/src/styles.css` 及 `frontend/src/lib/modelIdentity.ts` 一致；`ModelMark` 品牌图标全部采用内联 SVG 渲染，亮暗双主题各自满足图形对比度：

| 模型族 | 暗色 `:root` | 亮色 `:root.light` | 备注 |
| --- | --- | --- | --- |
| Gemini / Gemma / Neon / Hydrogen / Argon | `--model-gemini-blue/red/yellow/green`（`#3186FF` / `#FC413D` / `#FBBC04` / `#00B95C`） | 同左四色渐变星 | 独立 `useId()` 渐变四角星 |
| Claude / Anthropic / Fable | `#D97757` | `#C75D38` | 内联矢量星芒 |
| GPT / Codex / o1 / o3 / o4 | `#10A37F` | `#08785E` | OpenAI 矢量 |
| Grok（含 `grok-build` 变体） | `hsl(var(--foreground))` | `hsl(var(--foreground))` | 单色高对比轮廓 |
| Cursor / Composer / `auto` | `#E8710A` | `#C56006` | 内联单色立方矢标 |
| Kimi / Moonshot / `k2` / `k3` | `K` 随 `--foreground` + 蓝点 `#00A0E9` | `K` 随 `--foreground` + 蓝点 `#0095DA` | 双色内联 K 标识 |
| DeepSeek | `#859AFF` | `#4D6BFE` | 内联矢量标 |
| Qwen / QwQ | `#AFA0FF` | `#6643C4` | 柔tint首字母 `Q` |
| GLM / ChatGLM / Zhipu | `#86B9FF` | `#155DA9` | 柔tint首字母 `Z` |
| 未知模型 | `#97ACBE` | `#4F657C` | 柔tint中性首字母 |

## 4. 模型趋势回退色

无工具 id 时（洞察「Top 模型」）使用 `CHART_FALLBACK_COLORS`（暗色主题 `--chart-1..8` 值，按交错序轮转）：

`#366AE5`, `#3F6BD8`, `#5D8DF7`, `#0284C7`, `#874AEE`, `#DB2777`, `#EA580C`, `#64748B`

## 5. Token 类型分段条

| 类型 | 色值 |
|------|------|
| 输入 | `#64748B` |
| 缓存读取 | `#366AE5` |
| 缓存写入 | `#E19B1B` |
| 输出 | `#F97316` |

禁止再用前景/背景 `color-mix` 灰阶当进度条色（浅底上几乎看不见）；品牌色 `color-mix()` 仅允许用于图标浅底底座与卡片微光晕染。

## 6. 变更检查清单

1. 同步修改 `frontend/src/styles.css`、`frontend/tailwind.config.cjs` 与 `frontend/src/lib/format.ts` 中的色值与语义类名
2. 同步本表 §1–§5 与 `docs/engineering-spec.md` §4
3. 执行 `npm --prefix frontend run build` 并在暗色/亮色主题下核对总览折线、洞察工具占比/热力图、额度账号卡微光与明细工具列图标色
