# 配色方案（Design Colors）

本文是 DoraMonitor **唯一配色约定**。改色时先改代码入口，再同步本文；不要在组件里另起一套 hex。

## 1. 入口

| 层级 | 文件 | 用途 |
|------|------|------|
| CSS 语义色 | `web/src/styles.css`（`:root` / `:root.light`） | 背景、卡片、主色、边框、热力图层级 |
| 工具 / 图表 / Token 类型 | `web/src/lib/palette.js` | 工具品牌色、折线系列色、按类型分段条 |
| 后端工具元数据 | `src/tools/base.js` → `TOOL_META.color` | 与前端 `TOOL_COLORS` **必须同值** |

前端引用：

- `ProviderMark`、总览排行 → `TOOL_COLORS`
- `ProviderAreaChart` → `chartColor()`（工具色优先，否则 `MODEL_FALLBACK`）
- 总览「按类型统计的 token」→ `TOKEN_TYPE_COLORS`
- 洞察模型趋势 → `MODEL_FALLBACK` 序色

## 2. 主题语义色（CSS 变量）

方向：**青绿（teal）主色 + 冷灰画布**，避免默认紫靛、奶油纸、报纸风。

### 暗色（默认）

- Canvas `--background`: 近黑冷灰；卡片 `--card` 略亮
- 主色 `--primary` / `--success` / `--ring`: teal `162 72% 42%`
- 热力 `--heat-0…4`: 灰底 → 加深 teal

### 亮色（`.light`）

- Canvas 近白，卡片纯白；主色略加深以保证白底对比
- 热力：浅灰 → 深绿 teal

阴影 `--shadow-panel` 仅用于浮层（菜单 / tooltip）；总览折线卡片用淡边 + `bg-muted/25`，避免整块「浮岛」。

## 3. 工具品牌色（hex）

与 `TOOL_META` / `palette.TOOL_COLORS` 一致：

| 工具 id | 色值 | 备注 |
|---------|------|------|
| `kimi-code` | `#00A0E9` | |
| `zcode` | `#3B82F6` | |
| `qoder-cn` | `#F59E0B` | |
| `qoder-cn-cli` | `#EAB308` | |
| `codex` | `#10A37F` | |
| `claude-code` | `#D97757` | |
| `dsh` | `#4D6BFE` | |
| `gemini` | `#8E75B2` | |
| `antigravity` | `#1A73E8` | |
| `omp` | `#D946EF` | |
| `cursor` | `#E8710A` | |

总览 / 洞察折线：**图例色 = 面积/描边色**；非堆叠默认、堆叠可选。

## 4. 模型趋势回退色

无工具 id 时（洞察「Top 模型」）用 `MODEL_FALLBACK`：

`#0D9488`, `#0284C7`, `#7C3AED`, `#DB2777`, `#EA580C`, `#059669`, `#4F46E5`, `#64748B`

## 5. Token 类型分段条

| 类型 | 色值 |
|------|------|
| 输入 | `#64748B` |
| 缓存读取 | `#0EA5E9` |
| 缓存写入 | `#F59E0B` |
| 输出 | `#F97316` |

禁止再用前景/背景 `color-mix` 灰阶当条色（浅底上几乎看不见）。

## 6. 变更检查清单

1. 改 `palette.js` 与（若涉及工具）`src/tools/base.js`
2. 同步本表 §3–§5
3. `npm run build` 后核对总览折线、洞察趋势、热力、明细工具列图标色
