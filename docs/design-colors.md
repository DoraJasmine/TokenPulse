# 配色方案（Design Colors）

本文是 **TokenPulse** 唯一配色约定。改色时先改代码入口，再同步本文；不要在组件里另起一套 hex。

## 1. 入口

| 层级 | 文件 | 用途 |
|------|------|------|
| CSS 语义色 | `frontend/src/styles.css`（`:root` / `:root.light`） | 背景、卡片、主色、边框、热力图层级 |
| 工具 / 图表 / Token 类型 | `frontend/src/lib/` 与 `frontend/src/components/Icons.tsx` | 工具品牌色、折线系列色、按类型分段条与矢量图标 |
| 后端工具元数据 | `crates/dm-core` 工具元数据定义 | 与前端工具品牌色 **必须同值** |

前端引用：

- `ProviderMark`、总览排行 → `TOOL_COLORS`
- `ProviderAreaChart` → `chartColor()`（工具色优先，否则 `MODEL_FALLBACK`）
- 总览「按类型统计的 token」→ `TOKEN_TYPE_COLORS`
- 洞察模型趋势 → `MODEL_FALLBACK` 序色

## 2. 主题语义色（CSS 变量）

方向：**矢车菊蓝（Cornflower）主色 + 冷蓝灰画布**，避免默认紫靛、奶油纸、报纸风。

### 暗色（默认）

- Canvas `--background`: `220 18% 9%`；卡片 `--card`: `220 13% 13%`
- 主色 `--primary` / `--ring`: 矢车菊蓝 `222 91% 63%`；`--success`: `148 84% 34%`
- 热力 `--heat-0…4`: 灰蓝底 → 亮蓝递进

### 亮色（`.light`）

- Canvas `--background`: `215 21% 97%`；卡片纯白 `0 0% 100%`；主色略加深以保证白底对比
- 热力：浅灰 → 深蓝递进

阴影 `--shadow-panel` 仅用于浮层（菜单 / tooltip）；总览折线卡片用淡边 + `bg-muted/25`，避免整块「浮岛」。

## 3. 工具品牌色（hex）

与 `TOOL_META` / `palette.TOOL_COLORS` 一致：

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

无工具 id 时（洞察「Top 模型」）用 `MODEL_FALLBACK`：

`#366AE5`, `#2753BF`, `#5D8DF7`, `#0284C7`, `#7C3AED`, `#DB2777`, `#EA580C`, `#64748B`

## 5. Token 类型分段条

| 类型 | 色值 |
|------|------|
| 输入 | `#64748B` |
| 缓存读取 | `#366AE5` |
| 缓存写入 | `#E19B1B` |
| 输出 | `#F97316` |

禁止再用前景/背景 `color-mix` 灰阶当条色（浅底上几乎看不见）。

## 6. 变更检查清单

1. 同步修改前端色板与 `crates/dm-core` 中对应工具色
2. 同步本表 §3–§5
3. 执行 `npm --prefix frontend run build` 后核对总览折线、洞察趋势、热力、明细工具列图标色
