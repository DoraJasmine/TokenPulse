# 配色方案（Design Colors）

本文是 **TokenPulse** 唯一配色约定。改色时先改代码入口，再同步本文；不要在组件里另起一套 hex。

## 1. 入口

| 层级 | 文件 | 用途 |
|------|------|------|
| CSS 语义色与表面变量 | `frontend/src/styles.css`（`:root` / `:root.light`） | 画布 `--background`、无边框柔灰块面 `--well` / `--well-strong`、凹槽控件 `--segment-track` / `--segment-thumb`、边框、热力图、`--tool-*`、`--chart-1..8`、`--chart-ghost`、`--chart-weekend`、`--chart-hover`、`--ring-tint`、`--ring-passed`、`--token-*` |
| 表面工具类与字阶 | `frontend/src/styles.css`（`@layer components`） | `.tp-well`、`.tp-well-sub`、`.tp-panel-card`、`.tp-tool-btn`、`.t-display` / `.t-strong` / `.t-label` / `.t-body` / `.t-caption` / `.t-micro` |
| 前端色板映射 | `frontend/src/lib/format.ts` 与 `frontend/src/components/Icons.tsx` | `TOOL_COLORS`、`CHART_FALLBACK_COLORS`、`TOKEN_TYPE_COLORS`、`toolColor()`、`seriesColor()` 与矢量图标 |

前端引用：

- 全站主页面板 → `.tp-well`（无沉重阴影与多余边框，靠明度差与 `12px` 圆角区隔）
- 浮层弹窗与下拉 → `--shadow-panel` / `.tp-panel-card`
- `ProviderMark`、总览排行 → `TOOL_COLORS` / `toolColor()`
- `TrendAreaChart`（柱状 / 曲线）→ `seriesColor()`、`--chart-ghost`、`--chart-weekend`、`--chart-hover`
- 总览「来自缓存 / Token 构成」微条 → `TOKEN_TYPE_COLORS`
- 洞察模型趋势 → `CHART_FALLBACK_COLORS` 序色

## 2. 主题语义色与表面层次（CSS 变量）

方向：**矢车菊蓝（Cornflower）主色 + 纯净画布（Clean Canvas）+ 无框柔灰凹槽（Borderless Well）**，消除杂乱背景纹理、过度卡片阴影与多级套娃边框。

### 表面分层规则（Surface Hierarchy）

1. **第一层（画布 Canvas `--background` / 侧栏）**：亮色模式使用纯净洁白 `0 0% 100%` 桌面（暗色模式 `220 16% 8.5%`），取消干扰阅读的径向纹理；侧栏使用微弱明度区隔（`--sidebar`）配合单道细竖线。
2. **第二层（容器 Well `.tp-well` / `--well`）**：页面主体统计块、表格区、配置分组默认落于柔和无重边浅灰（亮色 `220 18% 96.5%` / 暗色 `220 14% 12.5%`），`12px` 统一圆角（`--radius`），**禁用重外阴影**，靠细腻明度差呼吸分隔。
3. **第三层（激活控件与可点卡片 `--card` / `--segment-thumb`）**：凹槽分段滑块（Tray Segmented）、筛选器按钮、弹窗与悬浮提示卡使用纯白/高对比表面配合 `0.5px` 发丝边缘或 `--shadow-panel`，让交互焦点自然浮现。
4. **字阶落差与数值节律**：主 KPI 与重要汇总统一使用 `.t-display`（`24px` 粗体、`-0.02em` 字距），与标题 `.t-label`（`12px`）及说明 `.t-caption`（`11px`）拉开明确强弱梯度；全部动态数字强制附带 `.num`。

### 暗色（默认）

- Canvas `--background`: `220 16% 8.5%`；Well `--well`: `220 14% 12.5%`；Card `--card`: `220 14% 15%`
- 凹槽分段 `--segment-track`: `220 20% 6% / 0.65`；滑块 `--segment-thumb`: `220 14% 18%`（含顶部 `1px` 内高光）
- 主色 `--primary` / `--ring`: 矢车菊蓝 `222 91% 63%`；`--success`: `148 84% 34%`
- 图表辅助：`--chart-ghost`: `220 14% 22%`；`--chart-weekend`: `220 20% 100% / 0.03`；`--chart-hover`: `220 20% 100% / 0.05`
- 热力 `--heat-0…4`: 灰蓝底 → 亮蓝递进

### 亮色（`.light`）

- Canvas `--background`: `0 0% 100%`；Well `--well`: `220 18% 96.5%`；Card `--card`: `0 0% 100%`
- 凹槽分段 `--segment-track`: `220 16% 93.5%`；滑块 `--segment-thumb`: `0 0% 100%`（发丝框 + 轻量阴影）
- 主色略加深（`222 77% 56%`）以保证白底与柔灰底上的高对比可读性
- 图表辅助：`--chart-ghost`: `220 14% 91%`；`--chart-weekend`: `220 20% 10% / 0.03`；`--chart-hover`: `220 20% 10% / 0.045`
- 热力：浅灰 → 深蓝递进

阴影 `--shadow-panel` 仅用于浮层（菜单 / HoverCard / Modal / Tooltip），页面内常规区块严禁叠加重外阴影。

## 3. 工具品牌色（hex）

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

禁止再用前景/背景 `color-mix` 灰阶当条色（浅底上几乎看不见）。

## 6. 变更检查清单

1. 同步修改 `frontend/src/styles.css` 与 `frontend/src/lib/format.ts` 中的色值
2. 同步本表 §3–§5
3. 执行 `npm --prefix frontend run build` 后核对总览折线、洞察趋势、热力、明细工具列图标色
