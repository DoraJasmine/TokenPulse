# 配色方案（Design Colors）

本文是 **TokenPulse** 唯一配色取值表。改色时先改代码入口，再同步本文；不要在组件里另起一套 hex。变量的**使用规则**（表面层级、字阶、控件、容器查询、动效）以 [前端设计系统与 UI 工程规范](./frontend-design-system.md) 为准，本文只负责登记每个变量在亮 / 暗主题下的取值与用途。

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
- `ProviderMark`、用量页工具贡献台账与趋势图 → `TOOL_COLORS` / `toolColor()`
- `ModelMark`（请求日志、模型表与弹窗）→ `--model-*` 成对语义变量 + `resolveModelFamily()`（与工具色 `--tool-*` 解耦）；Gemini 使用单份静态 `/models/gemini-sparkle.svg`，Kimi 使用前景深色 `K` + 品牌蓝右上圆点双色内联矢标，OpenAI / Claude / Cursor / Grok / DeepSeek 使用 `MODEL_VECTORS` 内联 SVG，Qwen / GLM / 未知模型使用首字母色块
- `ActivityHeatmap` → 全 90 天统一品牌蓝连续色阶（`--heat-focus-0..4` / `--heat-past-0..4`，`0` 为中性底色，`1..4` 为四级品牌蓝；两套变量当前取值相同，分别用于当前范围内高亮日与其余日）与 `--heat-focus-ring`（今天 `1.5px` 内描边；选中单日使用 `2px` `--primary` 外轮廓）
- 额度账号卡 → `--glow-a` 配合 `toolColor()` 实现左上角微光与 `30×30px` 工具色图标底座（内部使用 `20px` 纯透明 SVG 图标，无白底方框）；设备徽标使用 `--chip-device / --chip-device-fg / --chip-device-ring`（`.tp-device-chip`）
- `QuotaConsumptionSection` → `QuotaConsumptionBar`（普通 `--primary`，超 100% 溢出段渐变 `--warning`，无采样 `2px` 虚线轨）；`QuotaRemainingBar` → `--success` / `--warning` / `--destructive` 按剩余等级切换，轨道 `--well-sub`
- `TrendAreaChart` / `TrendBarPlot`（柱状 / 曲线）→ `seriesColor()`、`toolColor()`、`--chart-ghost`、`--chart-weekend`、`--chart-hover`
- 用量概况「各工具贡献」台账 `4px` 占比条 → `toolColor()`；Token 构成仅在「缓存命中」`HoverCard` 中以数值列出
- 用量页按模型趋势与模型排行 → `CHART_FALLBACK_COLORS` 序色
- `ModelDetailModal` → `TokenShareBar` 使用 `TOKEN_TYPE_COLORS`（`--token-input` / `--token-cache-read` / `--token-cache-write` / `--token-output`）
- 新请求行高亮 → `--request-fresh-accent`（首列 2px 竖条与淡底）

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
| 设备微标表面 / 文字 / 描边 | `--chip-device` / `--chip-device-fg` / `--chip-device-ring` | `220 16% 95%` / `220 9% 36%` / `220 13% 87%` | `220 13% 17.5%` / `217 10% 74%` / `220 11% 25%` |
| 微光强度 | `--glow-a` | `7%` | `11%` |
| 图表辅助 | `--chart-ghost` / `--chart-weekend` / `--chart-hover` | `hsl(220 14% 90.5%)` / `rgb(15 23 42 / 0.025)` / `rgb(15 23 42 / 0.045)` | `hsl(220 13% 23%)` / `rgb(255 255 255 / 0.025)` / `rgb(255 255 255 / 0.048)` |
| 遮罩 | `--overlay-scrim` | `hsl(224 22% 10% / 0.42)` | `hsl(224 28% 4% / 0.58)` |
| 浮层阴影 | `--shadow-panel` | 三层 `oklch` 低透明度阴影（最重 `0 12px 32px oklch(0.45 0.05 264 / 0.1)`） | `0 0 0 1px oklch(1 0 0 / 0.05), 0 12px 40px oklch(0 0 0 / 0.45)` |

筛选菜单展开或筛选条件生效时，触发器使用 `--primary` 描边。分段控件保留凹槽轨道。表格吸顶表头使用不透明的 `--table-head`，吸顶筛选栏使用不透明的 `--background`。

菜单、HoverCard、Modal 和 Tooltip 使用 `--shadow-panel`，页面常规区块禁用重阴影。表头固定列沿用表头色，正文固定列沿用一级表面色。减少动态效果时，新请求以静态竖条与浅底提示。图表辅助色使用 `--chart-ghost`、`--chart-weekend`、`--chart-hover`；90 天活动热力图全周期使用统一品牌蓝连续色阶（`--heat-focus-0..4` / `--heat-past-0..4`），今天与选中单日通过正交轮廓标识；额度账号卡左上角通过 `color-mix()` 与 `--glow-a` 叠加极淡的工具色微光，并在 `30×30px` 工具色浅底底座内居中渲染 `20px` 纯透明 SVG 图标（仍在单一 L1 表面内）。

## 3. 工具与模型语义品牌色

### 3.1 工具品牌色（`--tool-*`）

与 `frontend/src/styles.css` 及 `frontend/src/lib/format.ts` 中的 `TOOL_COLORS` 一致（`TOOL_COLORS` 的值形如 `var(--tool-<id>)`）：

| 工具 id | 暗色 `:root` | 亮色 `:root.light` | 备注 |
|---------|------|------|------|
| `kimi-code` | `#00A0E9` | `#0095DA` | |
| `zcode` | `#3B82F6` | 同暗色 | |
| `codex` | `#10A37F` | 同暗色 | |
| `claude-code` | `#D97757` | 同暗色 | |
| `dsh` | `#4D6BFE` | 同暗色 | |
| `antigravity` | `#1A73E8` | 同暗色 | |
| `omp` | `#D946EF` | 同暗色 | |
| `cursor` | `#E8710A` | 同暗色 | |
| `gemini` | `#4285F4` | 同暗色 | 仅 MCP / Skills 页面图标与 `--model-gemini` 使用 |
| 未登记工具回退 `--tool-fallback` | `#94A3B8` | `#64748B` | |

用量页趋势图：**图例色 = 面积/描边色**。

### 3.2 模型图标语义色（`--model-*`）

与 `frontend/src/styles.css` 及 `frontend/src/lib/modelIdentity.ts` 一致；`ModelMark` 的渲染分支见[前端设计系统 §5.2](./frontend-design-system.md#52-组件规范)，亮暗双主题各自满足图形对比度：

| 模型族 | 变量 | 暗色 `:root` | 亮色 `:root.light` | 渲染方式 |
| --- | --- | --- | --- | --- |
| Gemini 族 | `--model-gemini-blue` / `-red` / `-yellow` / `-green` | `#3186FF` / `#FC413D` / `#FBBC04` / `#00B95C` | 同暗色 | 静态资源 `/models/gemini-sparkle.svg`（`<img>`） |
| Claude 族 | `--model-claude` | `#D97757` | `#C75D38` | `MODEL_VECTORS` 内联 SVG |
| OpenAI 族（GPT / Codex / o 系列） | `--model-openai` | `#10A37F` | `#08785E` | `MODEL_VECTORS` 内联 SVG |
| Grok 族 | `--model-grok` | `hsl(var(--foreground))` | 同左 | `MODEL_VECTORS` 内联 SVG |
| Cursor 族 | `--model-cursor` | `#E8710A` | `#C56006` | `MODEL_VECTORS` 内联 SVG |
| Kimi 族 | `--model-kimi`（圆点）；`K` 取 `hsl(var(--foreground))` | `#00A0E9` | `#0095DA` | 内联双色矢标 |
| DeepSeek 族 | `--model-deepseek` | `#859AFF` | `#4D6BFE` | `MODEL_VECTORS` 内联 SVG |
| Qwen 族 | `--model-qwen` | `#AFA0FF` | `#6643C4` | 首字母色块（`color-mix` 底与描边） |
| GLM 族 | `--model-glm` | `#86B9FF` | `#155DA9` | 首字母色块 |
| 未知模型 | `--model-fallback` | `#97ACBE` | `#4F657C` | 首字母色块 |

## 4. 模型趋势回退色

按模型维度绘制趋势或排行时（无工具 id 可取色）使用 `seriesColor()` 轮转 `CHART_FALLBACK_COLORS`（与暗色主题 `--chart-1..8` 取值一致）：

`#366AE5`, `#3F6BD8`, `#5D8DF7`, `#0284C7`, `#874AEE`, `#DB2777`, `#EA580C`, `#64748B`

## 5. Token 类型分段条

| 类型 | 变量 | 暗色 `:root` | 亮色 `:root.light` |
|------|------|------|------|
| 输入 | `--token-input` | `#64748B` | 同暗色 |
| 缓存读取 | `--token-cache-read` | `#366AE5` | 同暗色 |
| 缓存写入 | `--token-cache-write` | `#E19B1B` | `#BA8016` |
| 输出 | `--token-output` | `#F97316` | `#EA6406` |

禁止再用前景/背景 `color-mix` 灰阶当进度条色（浅底上几乎看不见）；品牌色 `color-mix()` 仅允许用于图标浅底底座与卡片微光晕染。

## 6. 会员等级徽章色（`.plan-tier-*`）

`PlanTierBadge` 的色调类定义在 `frontend/src/styles.css`，每类在暗色下给出 `border-color` / `background-color` / `color`，并以 `:root.light` 覆盖文字色：

| 类名 | 色相（暗色） | 亮色文字色 |
| --- | --- | --- |
| `.plan-tier-ultra-5x` | `24 92% 52%` | `22 86% 38%` |
| `.plan-tier-ultra` | `38 92% 50%` | `34 88% 34%` |
| `.plan-tier-ultra-max` | `292 84% 60%` | `292 72% 38%` |
| `.plan-tier-pro` | `262 83% 58%` | `262 72% 42%` |
| `.plan-tier-trial` | `199 89% 48%` | `201 86% 36%` |
| `.plan-tier-enterprise` | `217 91% 60%` | `221 83% 44%` |
| `.plan-tier-allegretto` | `173 80% 40%` | `175 80% 30%` |
| `.plan-tier-plus` | `160 84% 39%` | `161 84% 28%` |
| `.plan-tier-neutral` | `--border` / `--secondary` / `--muted-foreground` | 同左 |

## 7. 变更检查清单

1. 同步修改 `frontend/src/styles.css`（`:root` 与 `:root.light` 成对）、`frontend/tailwind.config.cjs` 与 `frontend/src/lib/format.ts` 中的色值与语义类名
2. 同步本表 §2–§6，并在新增结构类、字阶或容器时更新 [前端设计系统与 UI 工程规范](./frontend-design-system.md)
3. 执行 `npm --prefix frontend run build`，并在暗色 / 亮色主题下核对用量页趋势图与工具台账、90 天热力图、额度账号卡微光与图标底座、请求日志模型列图标色
