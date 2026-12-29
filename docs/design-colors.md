# 主题令牌与配色取值表

本文回答“值从哪里取、以何种类型使用、如何验证”。视觉层次、排版、组件状态和布局见[前端设计系统](./frontend-design-system.md)。不要从截图取样，也不要把下面的色值复制进 TSX。

## 读取与覆盖规则

[styles.css](../frontend/src/styles.css) 的 `:root` 提供默认值，`:root.light` 只覆盖有差异或需要显式声明的属性。下表按声明顺序列出，折叠多行空白；**继承**指亮色块未重声明，并不表示引用到的其他变量也不变。根元素的主题类和浏览器控件的 color-scheme 应一致。修改时同时检查两种主题。

| 右值类型 | 用法 | 常见错误 |
| --- | --- | --- |
| 三个 HSL 通道，可含斜杠和透明度 | 以 `:root` 下的通道作为输入，例如 `hsl(var(--well))`；优先用 [Tailwind 映射](../frontend/tailwind.config.cjs) 的 `bg-well` | 暗色 `--segment-track` 自带透明度，不再追加第二个斜杠 |
| 完整颜色表达式，包括十六进制、函数及其引用 | 直接 `var(--chart-1)`、`var(--overlay-scrim)` | 禁止再包一层 HSL；不要从变量名前缀推断类型 |
| 阴影列表、长度、比例 | `box-shadow: var(--well-ring)`；`border-radius: var(--radius)`；`--glow-a` 用作混色权重 | `--ring` 是颜色通道，`--well-ring` 是阴影列表，不能互换 |

## 双主题基准值

### 结构与文字

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--background` | `220 16% 8.5%` | `220 20% 97.5%` |
| `--sidebar` | `220 18% 7.2%` | `220 20% 97.5%` |
| `--foreground` | `215 13% 95%` | `220 14% 12%` |
| `--well` | `220 14% 12%` | `0 0% 100%` |
| `--well-sub` | `220 14% 15.2%` | `220 18% 95.5%` |
| `--table-head` | `220 14% 14.2%` | `220 20% 97.6%` |
| `--request-fresh-accent` | `36 98% 62%` | `29 92% 46%` |
| `--well-strong` | `220 14% 15.2%` | `220 18% 96.8%` |
| `--card` | `220 14% 14.5%` | `0 0% 100%` |
| `--card-foreground` | `215 13% 95%` | `220 14% 12%` |

### 交互与状态

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--primary` | `222 91% 63%` | `222 77% 56%` |
| `--primary-foreground` | `0 0% 100%` | `0 0% 100%` |
| `--secondary` | `220 13% 16.5%` | `220 15% 92.5%` |
| `--secondary-foreground` | `215 7% 87%` | `220 10% 19%` |
| `--muted` | `220 12% 16%` | `220 18% 95%` |
| `--muted-foreground` | `217 8% 61%` | `220 8% 46%` |
| `--accent` | `220 30% 20%` | `220 80% 95%` |
| `--accent-foreground` | `216 100% 78%` | `223 64% 48%` |
| `--destructive` | `359 72% 55%` | `359 67% 52%` |
| `--destructive-foreground` | `0 0% 98%` | `0 0% 98%` |
| `--warning` | `39 78% 50%` | `39 78% 32%` |
| `--success` | `148 84% 34%` | `148 84% 34%` |
| `--popover` | `220 14% 14.5%` | `0 0% 100%` |
| `--popover-foreground` | `215 13% 95%` | `220 14% 12%` |
| `--border` | `220 11% 20%` | `220 13% 89%` |

### 遮罩、开关、尺寸与表面边缘

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--overlay-scrim` | `hsl(224 28% 4% / 0.58)` | `hsl(224 22% 10% / 0.42)` |
| `--switch-thumb` | `hsl(0 0% 100%)` | `hsl(0 0% 100%)` |
| `--switch-thumb-ring` | `hsl(220 20% 8% / 0.16)` | `hsl(220 20% 10% / 0.10)` |
| `--input` | `220 12% 16%` | `215 37% 99%` |
| `--switch-off` | `220 12% 26%` | `215 16% 85%` |
| `--switch-off-hover` | `220 12% 32%` | `215 16% 79%` |
| `--switch-off-border` | `220 12% 34%` | `215 14% 78%` |
| `--ring` | `222 91% 63%` | `222 77% 56%` |
| `--radius` | `0.75rem` | 继承 |
| `--control-radius` | `8px` | `8px` |
| `--control-inner-radius` | `6px` | `6px` |
| `--control-checkbox-radius` | `3px` | `3px` |
| `--control-surface` | `220 14% 16%` | `0 0% 100%` |
| `--control-surface-hover` | `220 14% 19%` | `220 18% 97.5%` |
| `--control-surface-ring` | `0 0 0 1px hsl(var(--border) / 0.8), 0 1px 2px rgb(0 0 0 / 0.25)` | `0 0 0 1px hsl(var(--border) / 0.9), 0 1px 2px rgb(15 23 42 / 0.04)` |
| `--segment-track` | `220 20% 6% / 0.72` | `220 16% 93.5%` |
| `--segment-thumb` | `222 14% 18%` | `0 0% 100%` |
| `--segment-thumb-shadow` | `inset 0 1px 0 hsl(220 100% 98% / 0.10), inset 0 -1px 0 rgb(0 0 0 / 0.24), 0 1px 2px rgb(0 0 0 / 0.32)` | `inset 0 1px 0 rgb(255 255 255 / 0.95), 0 0 0 0.5px rgb(15 23 42 / 0.065), 0 1px 2px rgb(15 23 42 / 0.07), 0 2px 6px -2px rgb(15 23 42 / 0.06)` |
| `--btn-surface-shadow` | `inset 0 1px 0 rgb(255 255 255 / 0.065), 0 0 0 1px rgb(255 255 255 / 0.085), 0 1px 2px rgb(0 0 0 / 0.24)` | `0 0 0 1px rgb(15 23 42 / 0.08), 0 1px 2px rgb(15 23 42 / 0.035)` |
| `--nav-active` | `220 14% 16.5%` | `220 16% 91.8%` |
| `--nav-active-ring` | `inset 0 1px 0 rgb(255 255 255 / 0.05), 0 0 0 1px rgb(255 255 255 / 0.055)` | `inset 0 1px 0 rgb(255 255 255 / 0.45), 0 0 0 1px rgb(15 23 42 / 0.035)` |
| `--search-trigger-shadow` | `inset 0 1px 0 rgb(255 255 255 / 0.04), 0 0 0 1px hsl(var(--border) / 0.72), 0 1px 2px rgb(0 0 0 / 0.18)` | `0 0 0 1px rgb(15 23 42 / 0.08), 0 1px 2px rgb(15 23 42 / 0.035)` |
| `--search-trigger-shadow-hover` | `inset 0 1px 0 rgb(255 255 255 / 0.07), 0 0 0 1px hsl(var(--border) / 0.96), 0 2px 6px rgb(0 0 0 / 0.24)` | `0 0 0 1px rgb(15 23 42 / 0.13), 0 2px 6px -1px rgb(15 23 42 / 0.06)` |
| `--skeleton-base` | `hsl(var(--muted-foreground) / 0.14)` | `hsl(var(--muted-foreground) / 0.13)` |
| `--skeleton-highlight` | `hsl(var(--foreground) / 0.075)` | `rgb(255 255 255 / 0.55)` |
| `--well-ring` | `inset 0 1px 0 hsl(220 100% 98% / 0.06), 0 0 0 1px hsl(var(--border) / 0.56), 0 1px 2px rgb(0 0 0 / 0.24), 0 8px 24px -6px rgb(0 0 0 / 0.26)` | `inset 0 1px 0 rgb(255 255 255 / 0.8), 0 0 0 1px rgb(15 23 42 / 0.065), 0 1px 2px rgb(15 23 42 / 0.035), 0 8px 24px -6px rgb(15 23 42 / 0.055)` |
| `--well-ring-hover` | `inset 0 1px 0 hsl(220 100% 98% / 0.09), 0 0 0 1px hsl(var(--border) / 0.82), 0 2px 6px rgb(0 0 0 / 0.28), 0 10px 28px -6px rgb(0 0 0 / 0.34)` | `inset 0 1px 0 rgb(255 255 255 / 0.9), 0 0 0 1px rgb(15 23 42 / 0.11), 0 2px 6px -1px rgb(15 23 42 / 0.055), 0 12px 28px -8px rgb(15 23 42 / 0.08)` |
| `--card-ring` | `0 0 0 1px hsl(var(--border) / 0.65), 0 1px 2px rgb(0 0 0 / 0.35)` | `0 0 0 0.5px hsl(var(--border) / 0.85), 0 1px 2px rgb(15 23 42 / 0.04)` |

### 图表辅助色、热力图与设备

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--chart-ghost` | `hsl(220 13% 23%)` | `hsl(220 14% 90.5%)` |
| `--chart-weekend` | `rgb(255 255 255 / 0.025)` | `rgb(15 23 42 / 0.025)` |
| `--chart-hover` | `rgb(255 255 255 / 0.048)` | `rgb(15 23 42 / 0.045)` |
| `--ring-tint` | `0.16` | `0.14` |
| `--ring-passed` | `0.32` | `0.28` |
| `--heat-past-0` | `220 12% 16.5%` | `220 14% 94%` |
| `--heat-past-1` | `222 52% 28%` | `221 88% 89%` |
| `--heat-past-2` | `222 68% 40%` | `222 86% 76%` |
| `--heat-past-3` | `222 82% 53%` | `222 82% 62%` |
| `--heat-past-4` | `220 92% 65%` | `222 78% 48%` |
| `--heat-focus-0` | `220 12% 16.5%` | `220 14% 94%` |
| `--heat-focus-1` | `222 52% 28%` | `221 88% 89%` |
| `--heat-focus-2` | `222 68% 40%` | `222 86% 76%` |
| `--heat-focus-3` | `222 82% 53%` | `222 82% 62%` |
| `--heat-focus-4` | `220 92% 65%` | `222 78% 48%` |
| `--heat-focus-ring` | `215 28% 94% / 0.9` | `222 78% 34% / 0.9` |
| `--glow-a` | `11%` | `7%` |
| `--chip-device` | `220 13% 17.5%` | `220 16% 95%` |
| `--chip-device-fg` | `217 10% 74%` | `220 9% 36%` |
| `--chip-device-ring` | `220 11% 25%` | `220 13% 87%` |

### 工具标识

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--tool-kimi-code` | `#00a0e9` | `#0095da` |
| `--tool-zcode` | `#3b82f6` | 继承 |
| `--tool-codex` | `#10a37f` | 继承 |
| `--tool-claude-code` | `#d97757` | 继承 |
| `--tool-dsh` | `#4d6bfe` | 继承 |
| `--tool-antigravity` | `#1a73e8` | 继承 |
| `--tool-omp` | `#d946ef` | 继承 |
| `--tool-cursor` | `#e8710a` | 继承 |
| `--tool-gemini` | `#4285f4` | 继承 |
| `--tool-fallback` | `#94a3b8` | `#64748b` |

### 模型标识

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--model-gemini` | `var(--tool-gemini)` | `var(--tool-gemini)` |
| `--model-gemini-blue` | `#3186ff` | `#3186ff` |
| `--model-gemini-red` | `#fc413d` | `#fc413d` |
| `--model-gemini-yellow` | `#fbbc04` | `#fbbc04` |
| `--model-gemini-green` | `#00b95c` | `#00b95c` |
| `--model-claude` | `#d97757` | `#c75d38` |
| `--model-openai` | `#10a37f` | `#08785e` |
| `--model-grok` | `hsl(var(--foreground))` | `hsl(var(--foreground))` |
| `--model-cursor` | `#e8710a` | `#c56006` |
| `--model-kimi` | `#00a0e9` | `#0095da` |
| `--model-deepseek` | `#859aff` | `#4d6bfe` |
| `--model-qwen` | `#afa0ff` | `#6643c4` |
| `--model-glm` | `#86b9ff` | `#155da9` |
| `--model-fallback` | `#97acbe` | `#4f657c` |

### 序列、Token 构成与浮层

| 变量 | 默认（暗） | 亮 |
| --- | --- | --- |
| `--chart-1` | `#366ae5` | 继承 |
| `--chart-2` | `#3f6bd8` | 继承 |
| `--chart-3` | `#5d8df7` | 继承 |
| `--chart-4` | `#0284c7` | 继承 |
| `--chart-5` | `#874aee` | 继承 |
| `--chart-6` | `#db2777` | 继承 |
| `--chart-7` | `#ea580c` | 继承 |
| `--chart-8` | `#64748b` | 继承 |
| `--token-input` | `#64748b` | 继承 |
| `--token-cache-read` | `#366ae5` | 继承 |
| `--token-cache-write` | `#e19b1b` | `#ba8016` |
| `--token-output` | `#f97316` | `#ea6406` |
| `--shadow-panel` | `0 0 0 1px oklch(1 0 0 / 0.05), 0 12px 40px oklch(0 0 0 / 0.45)` | `0 0 0 1px oklch(0.5 0.05 264 / 0.08), 0 1px 2px oklch(0.45 0.05 264 / 0.06), 0 12px 32px oklch(0.45 0.05 264 / 0.1)` |

### 媒体查询覆盖

- `prefers-contrast: more` 将 `--border` 改为暗色 `220 12% 52%`、亮色 `220 14% 48%`，并给两种 well 增加 1px 实线轮廓。对比时查看计算样式，不只读上表。
- `prefers-reduced-transparency: reduce` 让两种主题的 `--overlay-scrim` 取 `hsl(var(--background))`，移除类名含 `backdrop-blur` 的模糊效果；一般背景、弹出面板与侧栏分别回到对应的不透明表面。

## 谁选择颜色

1. **工具与序列**：[format.ts](../frontend/src/lib/format.ts) 的 `TOOL_COLORS` 只映射 `kimi-code`、`zcode`、`codex`、`claude-code`、`dsh`、`antigravity`、`omp`、`cursor`。`toolColor` 未命中返回 `undefined`，不会自动取 `--tool-fallback`。声明了变量不等于已注册工具。
2. [TrendAreaChart](../frontend/src/components/TrendAreaChart.tsx) 先尝试 `toolColor(item.key)`，再用 `seriesColor(item.key, idx)`。后者按索引对八项取模，`--chart-*` 后缀依次为 **1、5、7、2、6、8、4、3**，不是按名称散列。调整系列顺序可能改变未映射系列的颜色；图例和图形必须共享同一份系列数据。
3. **模型**：[modelIdentity.ts](../frontend/src/lib/modelIdentity.ts) 先在模型标识、标签中依次找显式家族，再按相同次序匹配代号，最后回退。图标色与趋势序色是不同编码；不能用曲线色反推模型家族。
4. **构成**：`TOKEN_TYPE_COLORS` 中 `input / cacheRead / cacheWrite / output` 分别映射 `--token-input / --token-cache-read / --token-cache-write / --token-output`。不要用工具色区分输入与输出。
5. **活动**：[ActivityHeatmap](../frontend/src/components/ActivityHeatmap.tsx) 的 `HEAT_LEVEL_CLASSES` 只选 `bg-heat-focus-0` 至 `-4`。两组令牌同档同值；仅改 `past` 不会改变当前格子。今天的内描边另取 `--heat-focus-ring`。

## 套餐徽章

这些是选择器声明，不是根变量。亮色只覆盖下表前八行的文字色；中性行引用随主题变化的通道。

| 类名 | 边框 | 背景 | 暗色文字 | 亮色文字 |
| --- | --- | --- | --- | --- |
| `.plan-tier-ultra-5x` | `hsl(24 92% 52% / 0.42)` | `hsl(24 92% 52% / 0.14)` | `hsl(24 92% 68%)` | `hsl(22 86% 38%)` |
| `.plan-tier-ultra` | `hsl(38 92% 50% / 0.44)` | `hsl(38 92% 50% / 0.16)` | `hsl(40 94% 68%)` | `hsl(34 88% 34%)` |
| `.plan-tier-ultra-max` | `hsl(292 84% 60% / 0.42)` | `hsl(292 84% 60% / 0.15)` | `hsl(292 88% 76%)` | `hsl(292 72% 38%)` |
| `.plan-tier-pro` | `hsl(262 83% 58% / 0.36)` | `hsl(262 83% 58% / 0.13)` | `hsl(262 90% 76%)` | `hsl(262 72% 42%)` |
| `.plan-tier-trial` | `hsl(199 89% 48% / 0.36)` | `hsl(199 89% 48% / 0.12)` | `hsl(199 92% 70%)` | `hsl(201 86% 36%)` |
| `.plan-tier-enterprise` | `hsl(217 91% 60% / 0.36)` | `hsl(217 91% 60% / 0.12)` | `hsl(214 95% 74%)` | `hsl(221 83% 44%)` |
| `.plan-tier-allegretto` | `hsl(173 80% 40% / 0.36)` | `hsl(173 80% 40% / 0.12)` | `hsl(172 78% 64%)` | `hsl(175 80% 30%)` |
| `.plan-tier-plus` | `hsl(160 84% 39% / 0.36)` | `hsl(160 84% 39% / 0.12)` | `hsl(158 76% 64%)` | `hsl(161 84% 28%)` |
| `.plan-tier-neutral` | `hsl(var(--border) / 0.7)` | `hsl(var(--secondary))` | `hsl(var(--muted-foreground))` | `hsl(var(--muted-foreground))` |

[resolvePlanBadgeStyle](../frontend/src/components/PlanTierBadge.tsx) 先按工具分支匹配。通用分支的 `enterprise` 对应 `plan-tier-ultra`，`team / edu` 对应 `plan-tier-enterprise`；不要用原始套餐名拼类名，也不要把徽章色当作额度健康状态。

## 变更验收

- 核对声明类型、主题覆盖、配置映射和消费函数；新增标识同时验证未命中路径。若悬停或聚焦才变色，分别检查默认、选中、悬停、键盘焦点和禁用态。
- 在两个主题中核对浅底细线、吸顶表头、浮层边缘、热力图零值与正值、额度警告和溢出。切换高对比与减少透明度后再核对一次。不要靠颜色单独传达错误或选中状态。
- 表格出现差异时先按选择器分块比对声明，保留多层阴影的顺序与透明度；不要把开发者工具展开后的计算色写回为令牌原值。
