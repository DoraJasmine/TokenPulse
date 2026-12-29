# 前端设计系统与 UI 工程规范

本文是 TokenPulse 前端（`frontend/`）在设计、排版、布局、组件、可视化、动效与运行时性能方面的**单一权威规范**，面向需要在现有界面上继续开发、走查与排障的开发者。全部类名、数值与行为均以 `frontend/src/styles.css`、`frontend/src/pages/usageLayout.css`、`frontend/tailwind.config.cjs`、`frontend/src/components/*` 与 `frontend/src/pages/*` 的当前实现为准。

相关文档分工：

| 文档 | 职责 |
| --- | --- |
| 本文 | 设计原则、表面层级、排版、布局与容器查询、组件规范、可视化、动效与性能、开发落地与排障 |
| [配色方案](./design-colors.md) | 每一个 CSS 变量在亮 / 暗主题下的具体取值、工具色、模型色、图表色与 Token 类型色 |
| [项目工程与设计规范](./engineering-spec.md) | MUST / MUST NOT 级别的跨层工程红线（本文是其前端部分的展开与权威源） |
| [功能与计算方式](./features.md) | 各页面的功能口径与指标含义 |

---

## 1. 设计原则与视觉风格基调

### 1.1 定位

TokenPulse 是本地优先的桌面观测工作台。界面承载的是长时间驻留、高频刷新、需要横向对比的数值信息，因此视觉策略是**克制的冷灰工作台**：画布与模块均为低饱和中性色，颜色只用于表达状态、工具身份与数据强度，不用于装饰。

### 1.2 四条基本原则

1. **信息层级原则**：页面只保留两级持久结构表面（画布 L0、模块 L1，见 §2）。模块内部一律用透明行、细分隔线、留白与字阶差异表达层级，不再叠加第二层带边框或填充的卡片。
2. **主次聚焦原则**：每个模块只有一个视觉焦点（KPI 主数值、趋势图主图或当前展开的详情）；次要元信息（完整账号、精确时刻、完整路径、已用百分比、跨重置计数、完整套餐名）收纳进 `HoverCard`，不在卡片内平铺。
3. **零装饰噪声原则**：禁止纹理、大面积渐变、重阴影、整页透明度闪烁与无意义的入场动画。全站唯一的品牌色晕染是额度账号卡左上角以 `--glow-a` 调配的工具色微光。
4. **状态正交表达原则**：互不相关的状态用互不冲突的视觉通道表达，且不得互相覆盖。典型规则：
   - 热力图中「活动强度」只用色阶表达，「今天」用内描边表达，「选中单日」用外轮廓表达（见 §6.2）；
   - 额度卡中「剩余比例」用线性条长度表达，「时间进度」用竖线刻度表达，「账号已切换」用中性表面与徽章表达；
   - 表格中「新到达」用行首 2px 竖条与短暂淡底表达，不改变行的其他样式。

### 1.3 禁止事项清单

| 类别 | 禁止 | 替代 |
| --- | --- | --- |
| 原生控件 | 原生 `<select>`、`<input type="checkbox">`、`<input type="radio">`；`window.confirm` / `alert` / `prompt` | `SingleSelect` / `FilterDropdown`、`Switch`、`SegmentedTabs`、`Modal`（见 §5） |
| 颜色 | TSX 中手写 Tailwind 调色板类（`text-orange-700`、`bg-gray-100`、`bg-amber-500/15` 等）与业务 hex 色值 | `styles.css` 语义变量 + `tailwind.config.cjs` 映射（`bg-well`、`text-muted-foreground`、`bg-warning` …） |
| 结构表面 | 嵌套 `.tp-well`；在模块内套带边框或填充色的分组卡（`bg-card`、`bg-secondary/*` 分组） | 透明行 + `divide-y` / `border-border/50` 细线 + 留白；需要独立操作的模块提升为同级 L1 |
| 吸顶栏 | 常驻 `backdrop-blur`；半透明吸顶背景 | 不透明 `bg-background` / `bg-popover` / `--table-head` |
| 卡片布局 | `h-full`、`items-stretch`、`flex-1 justify-evenly`、按余数 `% 3` 追加 `col-span-*` 拉伸补齐；`auto-fit` 网格 | `items-start` + 内容定高；`auto-fill`；尾行用同级 `.tp-well` 补位卡或自然留空 |
| 动效 | 整页变暗 / 卸载骨架的闪烁；滚动数字的虚假中间值；`transition-all`；Tailwind `animate-spin` | 保留旧快照 + `150ms` 延迟出现的 2px 细进度条；显式列举过渡属性；`.icon-spin` |
| 富文本提示 | 用 `title="…"` 承载多行、路径、时间戳或完整模型名 | `HoverCard`（`title` 仅限简短单行补充，且会被 `GlobalTooltip` 接管渲染） |

### 1.4 标准实现范式（Do / Don't 代码对照）

以下 4 组高频开发场景作为前端 PR 走查基线：

```tsx
// ✅ 正例：单一 L1 表面 + 内部透明行与细线，网格 items-start + auto-fill
<section className="tp-well p-4 space-y-3">
  <div className="flex items-center justify-between gap-2">
    <h2 className="t-label">各工作区用量</h2>
    <span className="t-caption num">共 {count} 个</span>
  </div>
  <div className="grid items-start gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))]">
    {items.map((item) => (
      <div key={item.id} className="min-w-0 border-t border-border/50 pt-2">
        <span className="truncate text-xs font-medium text-foreground">{item.name}</span>
      </div>
    ))}
  </div>
</section>

// ❌ 反例：嵌套 .tp-well、使用 h-full 强拉等高、硬编码 Tailwind 调色板色与 auto-fit
<section className="tp-well p-4">
  <div className="grid items-stretch grid-cols-[repeat(auto-fit,minmax(300px,1fr))]">
    <div className="tp-well h-full bg-gray-100 text-orange-700" />
  </div>
</section>
```

```tsx
// ✅ 正例：双外壳兼容吸顶 + 不透明背景 + 语义控件 + .num
<div className="sticky top-14 [.shell-sidebar_&]:top-0 z-20 flex items-center gap-2 border-b border-border/40 bg-background py-2">
  <SingleSelect value={tool} onChange={setTool} options={toolOptions} />
  <span className="t-metric num">{fmtTokensCompact(total)}</span>
</div>

// ❌ 反例：仅适配顶栏的 top-14、常驻 backdrop-blur、原生 <select>、缺少 .num
<div className="sticky top-14 z-20 bg-background/85 backdrop-blur-md">
  <select value={tool} onChange={(e) => setTool(e.target.value)} />
  <span className="text-[15px] font-semibold">{fmtTokensCompact(total)}</span>
</div>
```

---

## 2. 两级结构表面体系与语义令牌

### 2.1 表面层级

| 层级 | 令牌 / 类名 | 定义（`styles.css`） | 职责 | 使用边界 |
| --- | --- | --- | --- | --- |
| L0 画布 | `--background`、`--sidebar` | 冷灰底色（暗色 `220 16% 8.5%` / 亮色 `220 20% 97.5%`） | 页面底色；桌面壳侧栏底色 | 只作背景，禁止在其上直接放置无模块包裹的业务内容（透明行除外） |
| L1 业务模块 | `.tp-well` | `background-color: hsl(var(--well))`；`border-radius: var(--radius)`（`0.75rem` = 12px）；`box-shadow: var(--well-ring)` | 每个独立业务模块的唯一容器 | 模块之间 `16px` 间距（页面根容器 `space-y-4`）；模块内禁止再出现第二个 well 或带边框的卡片 |
| 可交互模块 | `.tp-well-interactive` | 同 `.tp-well`，`transition: background-color 140ms ease, box-shadow 140ms ease`，`:hover` 为 `--well-strong` | 可整块点击的模块（如账号卡、补位卡） | 仅在整卡可点击时使用；普通静态模块用 `.tp-well` |
| 局部轨道 | `.tp-well-sub` | `background-color: hsl(var(--well-sub))` | 进度条轨道、微型凹槽、分段控件内的局部底色 | 只能作为模块内部的局部元素，面积应小于所在模块的 1/4 |
| 吸顶表头 | `--table-head` | 不透明（暗色 `220 14% 14.2%` / 亮色 `220 20% 97.6%`） | 表格 `thead` 吸顶时的背景，保证滚动时下方行不透出 | 只用于表格吸顶表头与固定列交叉处；正文固定列使用 `--well` |
| 浮层 | `--shadow-panel`、`.tp-panel-card` | `.tp-panel-card`：`--card` 背景 + `--card-ring` | 下拉菜单、`HoverCard`、`Modal` 面板、浮动提示 | 页面常规区块禁用重阴影；浮层才允许 `shadow-panel` |
| 遮罩 | `--overlay-scrim` | `Modal` 背后的半透明遮罩 | 只用于 `Modal` | 禁止 `bg-black/*` 等自造遮罩 |
| 分段托盘 | `.tp-tray` / `.tp-tray-thumb` | `--segment-track` 轨道、`--segment-thumb` 滑块 | `SegmentedTabs` 专属 | 不得用于按钮组以外的场景 |

亮色与暗色的全部变量取值见[主题令牌与配色取值表 · 双主题基准值](./design-colors.md#双主题基准值)，本文不重复列表。

### 2.2 双主题同步机制

- 暗色为默认主题，变量定义在 `:root`；亮色定义在 `:root.light`。Tailwind 以 `darkMode: ["class"]` 运行，`tailwind.config.cjs` 中的每个颜色键均映射为 `hsl(var(--<name>))`，因此组件只写语义类（`bg-well`、`text-foreground`、`border-border`），不写具体色值。
- **新增变量的强制规则**：必须在 `:root` 与 `:root.light` 成对定义，并在 `tailwind.config.cjs` 按需登记键名，同时写入 `docs/design-colors.md`。只定义一侧会导致另一主题回退到无色或继承错误色。
- 主题切换由 `useTheme()` 同时维护 `html` 上的 `.light` 与 `.dark` 类；`html.light` 另行设置 `color-scheme: light`，暗色为 `color-scheme: dark`，保证原生日期控件、滚动条与表单控件外观随主题切换。
- `styles.css` 中同时存在三组无障碍媒体查询降级：`prefers-contrast: more`（加深 `--border` 并为 `.tp-well` 加 1px 外轮廓）、`prefers-reduced-transparency: reduce`（移除所有 `backdrop-blur` 并将遮罩改为不透明画布色）、`prefers-reduced-motion: reduce`（见 §7.4）。
- 滚动条统一样式：全局 `scrollbar-width: thin`，`html` 预留 `scrollbar-gutter: stable both-edges`，防止下拉菜单打开时视口宽度跳动；桌面壳（`html.shell-sidebar`）因主区独立滚动而改为 `scrollbar-gutter: auto; overflow: hidden`。

### 2.3 间距与圆角基准

| 项目 | 取值 |
| --- | --- |
| 基准单位 | 4px |
| 页面主区左右留白 | `px-4`（16px）/ `sm:px-6`（24px） |
| 模块间距 | 16px（`space-y-4`、`gap-4`） |
| 模块内边距 | 16px（`p-4`）；额度卡与消耗卡为 `px-3.5 pb-[13px] pt-3` |
| 控件间距 | 8px（`gap-2`） |
| 表面圆角 | `--radius` = 12px（`rounded-lg`）；`rounded-md` = 10px；`rounded-sm` = 8px |
| 控件圆角 | `--menu-radius` = 10px；`--control-radius` = 8px；`--control-inner-radius` = 6px；`--control-checkbox-radius` = 4px（标准圆形圆角，与 `.tp-tray` 槽位及 28px 精工按钮比例对齐，无 `corner-shape: superellipse` 畸变） |
| 徽章 / 轨道圆角 | 4px（`.tp-device-chip`）～ 6px；进度条 2px（额度）或全圆（消耗） |

### 2.4 `z-index` 叠层规范矩阵

全站浮层与吸顶元素必须严格遵守以下叠层阶梯，禁止随意编写 `z-[999]` 或 `z-[9999]` 破坏层级隔离：

| 层级 | `z-index` | 适用元素 | 所在组件 |
| --- | --- | --- | --- |
| 局部微层 | `z-[1]` / `z-[2]` | 表格固定首列（`z-[1]`）、固定首列表头交叉格（`z-[2]`）、热力图今天内描边（`z-[1]`）与选中外轮廓（`z-[2]`）、覆盖在全卡触发器 `::after` 之上的局部交互按钮（`z-[1]`） | `ExtensionsPage`、`ActivityHeatmap`、`QuotaPage`、`quotaShared`、`QuotaResetTimeline` |
| 表头与图内提示 | `z-10` | 表格吸顶 `thead`、`QuotaTrend` 曲线悬停提示 | `InsightTables`、`QuotaTrend` |
| 页内吸顶栏 | `z-20` | `UsageFilterBar`、`SessionDetailView` 工具条、`SettingsPage` 未保存提示条、`TrendAreaChart` 柱图浮层提示 | `UsageFilterBar`、`SessionDetailView`、`SettingsPage`、`TrendAreaChart` |
| 全局外壳顶栏 | `z-40` | `ShellHeader` 吸顶导航栏 | `ShellHeader` |
| 页内菜单浮层 | `z-[60]` | `SessionDetailView` 字体 `Aa` 与更多菜单 | `SessionDetailView` |
| 模态弹窗栈 | `z-[70]` | `Modal` 遮罩与弹窗栈（含 `CommandPalette`、`UpdateModal` 等） | `Modal`、`CommandPalette` |
| Portal 悬浮/对话浮层 | `z-[75]` | `HoverCard` 悬浮卡片、`UsageFilterBar`「更多筛选」浮层、`ActivityHeatmap` 固定定位 tooltip | `HoverCard`、`UsageFilterBar`、`ActivityHeatmap` |
| Portal 下拉与状态浮层 | `z-[80]` | `.tp-dropdown` 下拉面板、`RangePicker` 面板、底栏/顶栏服务状态浮层 | `styles.css`、`RangePicker`、`DesktopShell`、`ShellHeader` |
| 全局轻提示 | `z-[90]` | `ToastViewport`（复制/刷新/保存轻提示） | `Toast` |
| 全局轻量提示 | `z-[120]` | `GlobalTooltip`（最高层、非交互 `pointer-events-none`） | `GlobalTooltip` |

---

## 3. 排版系统与数值规范

### 3.1 字体栈

| 用途 | Tailwind 键 | 字体栈（`tailwind.config.cjs`） |
| --- | --- | --- |
| 正文与界面 | `font-sans`（默认） | `Inter`、`IBM Plex Sans`、`Segoe UI`、`PingFang SC`、`Microsoft YaHei`、`system-ui`、`sans-serif` |
| 代码、路径、标识符 | `font-mono` | `IBM Plex Mono`、`Cascadia Code`、`ui-monospace`、`SFMono-Regular`、`Menlo`、`monospace` |

没有独立的 `display` 字体族：所有字号共用 `font-sans`。`body` 设置 `font-feature-settings: "cv11", "ss01"`；字距通过字阶类上的 `letter-spacing` 显式给定，未使用 `font-optical-sizing`。技术字段（路径 / URL / 主机 / 标识符）使用 `font-mono` 并关闭 `spellCheck`。

### 3.2 字阶表

所有字阶类定义在 `styles.css` 的 `@layer components`。新增文本请先匹配下表，不要再手写 `text-[11px] + font-medium` 之类的散落组合。

| 类名 | 字号 / 行高 | 字重 | 字距 | 颜色 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| `.t-micro` | 10px / 1.45 | 400 | — | `--muted-foreground` | 徽标、角标、矩阵内最紧凑的标注 |
| `.t-caption` | 11px / 1.45 | 400 | — | `--muted-foreground` | 辅助说明、表头、单位、时间戳 |
| `.t-body` | 12px / 1.45 | 400 | — | `--foreground` 85% | 正文行、普通数值 |
| `.t-label` | 12px / 16px | 500 | — | `--foreground` | 小节标题、窗口标题 |
| `.t-strong` | 14px / 20px | 600 | — | `--foreground` | 重点数值 |
| `.t-metric` | 15px / 20px | 600 | −0.01em | — | 摘要次级指标（用量概况 4 项指标、`QuotaDetails` 时段摘要） |
| `.t-display` | 24px / 1.15 | 600 | −0.02em | `--foreground`，自带 `.num` | 标准 KPI 大数字 |
| Hero 主数值 | 32px / `leading-none` | 600 | −0.03em | `--foreground`，自带 `.num` | 仅用量概况主 Token 总量（`UsageSummarySection.tsx`，内联类 `num text-[32px] font-semibold leading-none tracking-[-0.03em]`，并叠加 `.tp-hero-settle` 落位动画） |
| `.t-quota-value` | 15px / 20px；`acard ≤ 360px` 时 14px / 18px | 600 | −0.01em | — | 额度卡剩余百分比 |
| `.t-quota-unit` | 11px / 16px | 500 | — | `--foreground` 60% | 额度卡 `%` 单位，与数值基线对齐 |
| `.t-set-title` | 18px / 26px | 600 | −0.012em | `--foreground`，`text-wrap: balance` | 设置页分区 `<h1>` |
| `.t-set-group` | 13px / 20px | 600 | — | `--foreground` | 设置页分组 `<h2>`（`SettingsCard` 标题） |
| `.t-set-desc` | 12px / 18px，`max-width: 72ch` | 400 | — | `--muted-foreground`，`text-wrap: pretty` | 设置页说明文字 |
| `.num` | — | — | — | — | `font-variant-numeric: tabular-nums` + `"tnum"` |

补充规则：

- 表格与列表的普通数值使用 `text-xs`（12px）+ `.num`；工具行 Token 值 `12.5px / 600`，台账列值 `12px`（`usageLayout.css` `.tp-tool-tok` / `.tp-tool-c`）。
- 省略号统一使用 `…`；单行文本需防折行时同时声明 `truncate`（或 `whitespace-nowrap`）与 `min-w-0`，否则网格 / 弹性子项不会被压缩而会撑破容器。
- 骨架屏使用 `.skeleton`（`animate-pulse rounded-md bg-muted-foreground/15`），不用纯文本「加载中」。

### 3.3 `.num` 强制适用范围

以下内容**必须**添加 `.num`，避免实时刷新时字符宽度抖动：

- 一切动态数字：Token、请求、会话、采样数、计数器、`+N` 设备溢出徽章；
- 百分比：缓存命中率、占比、额度剩余 / 已用；
- 费用：所有 `fmtMoney` 输出、汇率；
- 时间戳与倒计时：`fmtShortTime`、`fmtFullTime`、`fmtRelativeIso` 输出，重置倒计时；
- 表格数值列（配合 `text-right`）、图表坐标轴刻度、图例数值。

静态文案中的数字（如「24 小时」「近 7 天」）不强制。`.t-display` 与 Hero 已内置 `.num`。

### 3.4 文本截断与二级详情收纳

| 场景 | 规则 |
| --- | --- |
| 单行标题（工具名、模型名、工作区名、账号标识） | `truncate` + `min-w-0`；完整内容放入 `HoverCard` |
| 多行说明 | 允许换行，但限制舒适行长（设置页说明 `max-width: 72ch`） |
| 完整账号 Key、完整路径、完整模型名、到期分布、跨重置计数、已用百分比、采样明细 | 一律收纳进 `HoverCard`，卡片内只显示摘要 |
| 空值 | 使用 `—`（em dash），不得显示 `0%`、`NaN`、`undefined`；额度窗口「数据源未上报」必须用结构化的 `MissingQuotaSlot`（见 §6.1）而不是孤立 `—` |
| 设备名 | `.tp-device-chip` 内 `max-w-[96px] truncate` |

`HoverCard` 默认 `openDelayMs = 180`、`closeDelayMs = 140`、`widthClassName = "w-[360px] max-w-[92vw]"`，以 Portal 渲染 `.tp-well shadow-panel`，触发元素获得 `aria-describedby`。触发器若是纯文本，需补 `tabIndex={0}` 与 `focus-visible:ring-2` 以支持键盘访问。

---

## 4. 外壳架构、页面骨架与响应式容器查询系统

### 4.1 双外壳体系

| 外壳 | 触发条件 | 结构 | 滚动模型 |
| --- | --- | --- | --- |
| `DesktopShell`（左侧边栏） | `resolveShellMode(layoutPref)` 返回 `"sidebar"`：偏好为 `sidebar`，或偏好为 `auto` 且运行在桌面运行时（`window.__DM_DESKTOP__` 或 `window.__TAURI_INTERNALS__` 存在） | 38px 自定义标题栏（`data-tauri-drag-region`）→ 中部弹性行（`<aside>` 侧栏 + `<main id="main-content">`）→ 26px 底部状态栏 | `html.shell-sidebar` 锁定文档滚动（`overflow: hidden`），`<main>` 在标题栏下独立 `overflow-y-auto` |
| `ShellHeader`（顶栏） | 偏好为 `topbar`，或 `auto` 且在普通浏览器中运行 | `sticky top-0 z-40 min-h-[52px]` 顶栏 + `<main id="main-content" className="mx-auto w-full max-w-[1360px] flex-1 px-4 py-5 sm:px-6">` | 窗口整体滚动 |

侧栏宽度：折叠 `w-[56px]`，展开 `w-[188px]`；视口宽 `< 1180px`（`isCompactWindow`）时默认折叠，用户可手动展开。侧栏展开且为桌面壳时，设置页的分区导航直接展开在侧栏中（`SETTINGS_SUB_ITEMS`），`SettingsPage` 收到 `hideSideNav={true}` 并隐藏页内导航。

**统一吸顶偏移规范**：顶栏外壳下吸顶元素使用 `sticky top-14`（56px，覆盖 52px 顶栏）；桌面壳下 `<main>` 自身是滚动容器且无顶栏，因此用任意变体覆盖为 `top-0`：

```text
sticky top-14 [.shell-sidebar_&]:top-0
```

当前使用点：`UsageFilterBar`（筛选栏）、`SessionDetailView`（详情工具条）、`SettingsPage`（保存反馈条，桌面壳下为 `top-2`）。额度页右侧「即将重置」时间线 `QuotaResetTimeline` 保持静态布局（`self-start`），不吸顶随滚动移动。与之配套的锚点偏移：`main [id] { scroll-margin-top: 72px }`，`.shell-sidebar main [id]` 为 `16px`；设置页侧导航 `.tp-settings-nav { top: 72px }`，桌面壳下 `16px`。

吸顶元素的背景必须是不透明实色：筛选栏 `bg-background`，表格 `thead` `bg-[hsl(var(--table-head))]`，会话工具条 `bg-[hsl(var(--table-head))]`，设置反馈条 `bg-popover`。全站 `backdrop-blur` 仅出现在 `GlobalTooltip`、`Modal` 遮罩与趋势图浮动提示三处浮层。

### 4.2 路由与页面

| `AppRoute.tab` | 入口路径 | 规范 URL | 页面组件 |
| --- | --- | --- | --- |
| `usage` | `/`、`/usage`（可带 `range`、`from`、`to`、`tool`、`device`、`day`、`ws`、`model`、`session`） | `/usage?…` | `pages/UsagePage.tsx` |
| `quota` | `/quota` | `/quota` | `pages/QuotaPage.tsx` |
| `sessions` | `/sessions` | `/sessions` | `pages/SessionsPage.tsx`（列表） |
| `sessions`（详情） | `/sessions/:tool/:sessionId`（可带 `?scope=`、`?peerDevice=`） | 同左 | `SessionsPage` 渲染 `SessionDetailView` |
| `extensions` | `/extensions`（`?section=skills` 为 Skills，否则 MCP）、旧路径 `/mcp`、`/tools`、`/skills` | `/extensions` | `pages/ExtensionsPage.tsx` |
| `settings` | `/settings?section=general\|prices\|tools\|sync\|integrations\|about`，旧路径 `/sync` | `/settings`（`general` 省略参数） | `pages/SettingsPage.tsx` |

5 个页面、`CommandPalette`、`UpdateModal`、`SessionDetailView` 与 `ModelDetailModal` 均通过 `React.lazy` 按需加载。

### 4.3 容器查询系统

全站响应式布局以**容器宽度**而非视口宽度为依据，使同一组件在侧栏展开 / 折叠、不同窗口宽度下都按自身可用空间排布。容器通过原生 CSS `container: <name> / inline-size` 声明，条件写为 `@container <name> (…)` 或 Tailwind 任意变体 `[@container_<name>_(…)]`。

#### 容器声明位置

| 容器名 | 声明元素 | 组件 |
| --- | --- | --- |
| `usage` | `.tp-usage-layout` | `UsagePage` 根容器 |
| `sum` | `.tp-summary-left` | 用量概况左栏 |
| `contrib` | `.tp-contrib-col` | 用量概况双栏贡献中的单列（各工具 / 各模型） |
| `quota` | `min-w-0 space-y-4 [container:quota/inline-size]` | 额度页主区（账号区 + 时间线的外层） |
| `accounts` | `ref={accountsContainerRef}` 的 `div` | 额度页账号网格容器 |
| `acard` | `.tp-quota-card` | 单张额度账号卡 |
| `qwin` | `.tp-quota-window`、`.tp-qg-cell` / `.tp-qg-cell-r` | 额度窗口单元 |
| `qcard` | 消耗卡 `HoverCard` 根元素 | 用量页「本区间官方额度消耗」卡片 |
| `qdetail` | `.tp-qdetail` | `QuotaDetails` 趋势抽屉 |
| `qtrend` | `.tp-qtrend` | `QuotaTrend` 图表 |
| `qconfig` | `.tp-qconfig-container` | 额度配置区 |
| `tl` | `QuotaResetTimeline` 的 `<aside>` | 「即将重置」时间线 |
| `settings` | `.tp-settings` | 设置页根容器 |

#### 断点表（严格互斥）

| 容器 | 条件 | 作用对象 | 结果 |
| --- | --- | --- | --- |
| `usage` | `< 520px`（基础） | 消耗卡网格 | 1 列 |
| `usage` | `520px <= width < 1000px` | 消耗卡网格 | 2 列 |
| `usage` | `>= 1000px` | 消耗卡网格 | 4 列 |
| `usage` | `760px <= width < 1280px` | `.tp-usage-summary` | `minmax(0,1fr) 336px`，间距 24px |
| `usage` | `>= 760px` | `.tp-usage-heatmap` | 去掉顶部边线，改为左侧边线 + 24px 左内边距 |
| `usage` | `>= 1280px` | `.tp-usage-summary` | `minmax(0,1fr) 368px`，间距 28px |
| `usage` | `>= 920px` | `.tp-usage-secondary` | 工作区与工具调用分布并排 2 列 |
| `usage` | `width < 820px` | `.tp-usage-presets-tabs` | 隐藏 6 项预设分段条，显示紧凑预设下拉 `.tp-usage-presets-select` |
| `usage` | `>= 820px` | `.tp-usage-presets-select` | 隐藏紧凑预设下拉，显示 6 项预设分段条 |
| `usage` | `width < 1120px` | `.tp-usage-actions .tp-tool-btn` | 操作按钮收为 28px 方形，隐藏文字标签 |
| `usage` | `width < 940px` | `.tp-usage-extra-inline` | 隐藏行内工作区 / 模型筛选 |
| `usage` | `>= 940px` | `.tp-usage-extra-more` | 隐藏「更多筛选」入口 |
| `sum` | `max-width: 599px` | `.tp-composition-legend`（供弹窗内 `TokenShareBar` 复用） | 2 列（基础 4 列） |
| `sum` | `width < 460px` | `.tp-summary-stats` | 2×2（基础 4 列） |
| `sum` | `>= 680px` | `.tp-contrib-grid`、`.tp-contrib-col-models` | 「各工具贡献」与「各模型贡献」并排 2 列（右列左细线分隔）；更窄时单列上下堆叠 |
| `contrib` | `< 290px` | `.tp-contrib-row` | 隐藏比例条与缓存命中列，保留「名称 / 占比 / Token」3 列 |
| `contrib` | `290px <= width < 370px` | `.tp-contrib-row` | 隐藏比例条，保留「名称 / 占比 / 缓存命中 / Token」4 列 |
| `contrib` | `>= 370px`（基础） | `.tp-contrib-row` | 5 列对齐：`minmax(0,1fr) 48px 40px 50px 58px`（名称 / 紧凑比例条 / 占比 / 缓存命中 / Token） |
| `sum` | `>= 760px` | `.tp-summary-head` | `auto minmax(0,1fr)`，Hero 与 4 项指标同行底线对齐 |
| `accounts` | `< 600px`（基础） | `.tp-accounts-grid` | 2 单位（`repeat(2, minmax(0,1fr))`） |
| `accounts` | `600px <= width < 1180px` | `.tp-accounts-grid` | 4 单位 |
| `accounts` | `1180px <= width < 1760px` | `.tp-accounts-grid` | 6 单位 |
| `accounts` | `>= 1760px` | `.tp-accounts-grid` | 8 单位 |
| `quota` | `>= 920px` | 账号区 + 时间线包装 | `minmax(0,1fr) clamp(300px, 28%, 340px)`；时间线 `self-start` 静态驻留 |
| `acard` | `max-width: 360px` | `.t-quota-value`、`.tp-quota-window` | 数值 14px/18px，窗口左右内边距 10px |
| `acard` | `max-width: 260px` | `.tp-quota-windows` | 两窗口上下堆叠，用顶部细线分隔 |
| `acard` | `max-width: 360px` | `PlanTierBadge` | 完整套餐名切换为短标签 |
| `acard` | `max-width: 320px` | `DeviceChipList` | 隐藏第 2 枚设备微标，改为 `+1` |
| `acard` | `>= 640px` | `.tp-quota-grouped`（Antigravity 分组矩阵） | 单行 4 列等高横排 |
| `acard` | `360px < width < 640px` | `.tp-quota-grouped` | 3 列矩阵：`52px minmax(0,1fr) minmax(0,1fr)` |
| `acard` | `<= 360px` | `.tp-quota-grouped` | 纵向堆叠，每行 2 列 |
| `acard` | `<= 260px` | `.tp-qg-row` | 每行 1 列 |
| `qwin` | `max-width: 135px` | 「已用 X%」文本 | 隐藏 |
| `qcard` | `max-width: 220px` | 消耗卡窗口行 | 3 列折为 2 列（名称 + 百分比），线性条独占第二行 |
| `qdetail` | `width < 520px` | `.tp-qdetail-kpis` | 2×2 |
| `qdetail` | `520px … 1039px`（基础） | `.tp-qdetail-body` | 主图与侧栏上下堆叠；KPI 4 列；「近期变化」`max-height: 224px` 内滚动 |
| `qdetail` | `>= 1040px` | `.tp-qdetail-body`、`.tp-qdetail-kpis` | `minmax(0,1fr) clamp(300px, 25cqi, 380px)` 主副分栏；侧栏 KPI 2×2；「近期变化」填满主图高度后滚动 |
| `qtrend` | （无条件） | `.tp-qtrend-plot` | 高度 `clamp(168px, 24cqi, 264px)` |
| `qconfig` | `<= 1079px`（基础） | `.tp-qconfig-col-right` | 上下堆叠，顶部细线 |
| `qconfig` | `>= 1080px` | `.tp-qconfig-grid` | `minmax(0,44fr) minmax(0,56fr)`，列间距 32px，右栏左侧细线 |
| `tl` | `< 620px`（基础） | 时间线列表 | 单列 |
| `tl` | `>= 620px` | 时间线列表（仅在显示分区表头时） | 2 列，列间距 28px |
| `settings` | `width < 960px` | `.tp-settings-nav` | 水平单行导航，底部细线 |
| `settings` | `>= 960px` | `.tp-settings-frame[data-nav="true"]` | `184px minmax(0,880px)`，列间距 40px，`max-width: 1104px`；导航纵向并吸顶 |

说明：`acard` 的 `<= 260px` 是 `<= 360px` 的嵌套子集（后者覆盖前者），`max-width: 360px` 与 `width <= 360px` 在 360px 处重叠，这两处是有意的级联覆盖而非互斥；其余每个容器的各区间均严格互斥。新增容器条件时**必须**写为范围条件（`min <= width < max`）或以基础样式作为未命中时的回退，禁止对同一属性写两个在边界重叠的 `min-width` / `max-width`。

### 4.4 内容自适应卡片规范

- 网格容器一律 `items-start`（`.tp-accounts-grid`、消耗卡网格、用量页次要面板），卡片高度由内容决定；禁止 `h-full`、`items-stretch`、`flex-1 justify-evenly`。
- 变长列表（工作区切片）使用 `grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))]`，条目少时按最小宽度自然留空；禁止 `auto-fit`（少量条目会被无限拉宽）。
- **额度账号网格（`planQuotaGrid`）**：`useAccountsGridUnits` 用 `ResizeObserver` 读取 `accounts` 容器宽度并经 `quotaGridUnitsForWidth` 映射为 `2 / 4 / 6 / 8` 单位；`planQuotaGrid` 按「标准卡 2 单位、Antigravity 分组卡 4 单位」贪心装行，卡片以 `data-units` 写入，CSS 侧 `.tp-accounts-grid > [data-units]` 与各容器区间共同决定跨度；`grid-auto-flow: row dense` 回填空位。单卡时 `data-single-card="true"` 将网格限制为 `max-width: 760px`。`planQuotaGrid` 会计算尾行空余 `fillerSpan`，但 `QuotaPage` 当前不渲染补位卡，尾行自然留空。
- **消耗卡尾行补位（`QuotaIdleTile`）**：用量页消耗区在「活跃账号数不是 4 的倍数且存在无消耗账号」时，于网格尾部追加一张同级 `.tp-well`（`min-h-[94px]`），显示「另有 N 个账号 · 本区间没有额度消耗」、涉及的 `ProviderMark`（`size={15}`）与展开 / 跳转动作。
- 禁止按卡片数余数追加 `col-span-*` 拉宽单张卡片。

### 4.5 五大核心页面信息架构

#### 用量页（`/usage`）

自上而下（`UsagePage.tsx`，根容器 `.tp-usage-layout space-y-4`）：

1. **页头**：`<h1>用量</h1>` + 口径说明 `HoverCard` + 可选「含汇总补充」提示。
2. **吸顶筛选栏 `UsageFilterBar`**：`sticky top-14 [.shell-sidebar_&]:top-0 z-20 … bg-background border-b border-border/40`。左侧 6 个快捷预设（今天 / 24h / 7 天 / 14 天 / 30 天 / 全部，`usage >= 820px` 为 `SegmentedTabs`，`< 820px` 自动收为紧凑 `SingleSelect`）+ `RangePicker`（纯自定义时间区间）；当点击热力图钻取单日或点击趋势图筛选时段时，在范围控件旁显示可一键关闭的「单日 MM-DD」/「时段 ...」胶囊；中间工具、设备（有多设备时）`FilterDropdown`，以及行内工作区 / 模型筛选（`>= 940px`）或「更多筛选」浮层（`< 940px`）；右侧清除筛选、立即同步（可选）、复制筛选链接（`< 1120px` 收为 28px 图标按钮）。栏底边有 `.tp-filter-progress` 细进度条。
3. **用量概况 + 90 天活动**（`UsageSummarySection`，单一 `.tp-well p-4`，内部 `.tp-usage-summary` 网格）：
   - 左栏 `.tp-summary-left`：标题与范围说明（单日钻取时显示 `单日 YYYY-MM-DD`）→ `.tp-summary-head`（32px Hero 主数值 + 环比胶囊 + 每小时 / 日均值；`sum >= 760px` 时右侧并排 4 等分 `.tp-summary-stats`：估算费用 / 请求 / 缓存命中 / 单次均值，各带 `HoverCard`，`align-items: end` 底线对齐）→ 紧贴下方的双栏贡献区 `.tp-contrib-section`（`sum >= 680px` 时 `.tp-contrib-grid` 左右并排「各工具贡献」与「各模型贡献」，各默认前 5 行，其余折叠；每行呈现图标、名称、紧凑 `48px` 比例条、占比、缓存命中与 Token，悬停 `HoverCard` 查看费用 / 请求 / 模型 ID 等次级明细；点击行分别单选筛选工具或模型）。
   - 右栏 `#usage-heatmap`（`max-width: 440px`，`usage >= 760px` 时为 `336px` / `368px` 固定列）：`ActivityHeatmap`（固定近 90 天，周一优先）+ 图例 + 底部 3 项统计（活跃天数 / 当前连续 / 日均）。点击任意日期格子后将 `selectedDay` 注入主查询范围，同步联动概况、额度消耗、24 小时趋势图、明细表与工作区，同时热力图本身保持 90 天视图并高亮当前选中格。
4. **本区间官方额度消耗**（`QuotaConsumptionSection`）：标题行（活跃 / 无消耗账号数、「显示其余 N 个无消耗账号」、`查看完整额度 →`）+ 消耗卡网格（`<520px` 1 列 / `520px..999px` 2 列 / `>=1000px` 4 列）+ 尾行 `QuotaIdleTile`。消耗卡采用**两行头部**（第一行：`ProviderMark` + 完整账号标题 + `PlanTierBadge`；第二行：独立 `DeviceChipList` 行，`h-4` 齐平），确保 `1280px` 视口下账号名完整可读且同行进度条基准线对齐。
5. **趋势图**（`UsageTrendAndRanking`，单一 `.tp-well p-4` 全宽呈现）：`TrendAreaChart`（`height={216}`），标题行右侧聚合 `Token / 费用`（`metric`）、`按工具 / 按模型`（`trendDim`）与 `柱状 / 曲线`（`chartType`）三组 `SegmentedTabs`；工具排行已并入「用量概况」台账，趋势区不再并列重复排行栏。
6. **四联明细表 `InsightTables`**（`#usage-details`）：`请求日志 | 模型 | 工具 | 按天` 四个标签，表头含可移除下钻标签、行距密度（舒适 / 紧凑）切换与按当前标签导出 CSV。
   - 请求日志：默认 `limit = 20`，随页面自然滚动（仅 `overflow-x-auto`）；选择 50 或 100 条后改为 `max-h-[min(65vh,640px)] overflow-auto` 限高滚动。
   - 模型 / 工具 / 按天：全部行渲染在 `max-h-[480px] overflow-auto` 内。
   - 四个 `thead` 均为 `sticky top-0 z-10 border-b border-border/45 bg-[hsl(var(--table-head))]`（内部 `tr` 不重复写 `border-b`）；行悬停统一使用 `hover:bg-foreground/[0.028]`。
7. **工作区切片与高频工具调用**（`UsageSecondaryPanels`）：`.tp-usage-secondary` 基础单列，`usage >= 920px` 时并排。工作区默认显示前 6 个（始终保留已选中项），`auto-fill` 网格，支持行内编辑别名与多选筛选；工具调用分布显示前 12 项，`sm:grid-cols-2`。

#### 额度页（`/quota`）

1. **页头与状态条**：`<h1>官方额度</h1>`、`fetchedAt`、刷新按钮；错误 / 采样错误 / 未就绪提示为 `role="alert"` 横幅。
2. **全设备直呈的主区**（`quota` 容器）：顶部不设设备筛选条，直接呈现全部可见设备。同账号跨设备自动合并：按 `provider::accountKey` 分组，代表卡按「实时优先 → `fetchedAt` 较新 → 本机」选取，其余设备折叠为 `DeviceChipList`，重复卡片折叠为「已自动折叠 N 张同账号设备卡片」。
   - 左：账号区（`accounts` 容器 + `.tp-accounts-grid`，`items-start`，2 / 4 / 6 / 8 单位等高网格）。
   - 右：`QuotaResetTimeline`「即将重置」时间线（`quota >= 920px` 时 `clamp(300px,28%,340px)` 固定列静态驻留、不随滚动吸顶；只统计活跃账号，默认显示前 6 项，其余折叠；与账号卡双向点击联动）。
3. **账号卡**（`.tp-quota-card`，`acard` 容器）：`30×30px` `.tp-quota-icon-tile` 内居中 `20px` `ProviderMark` + `13px` 标题 + 左上角 `.tp-quota-card-glow` 微光 + 右上角 `24×24px` 展开触发器（`tp-quota-card-trigger`，`after:absolute after:inset-0` 使整卡可点）；第二行 `DeviceChipList` 与状态胶囊。窗口按家族分组：`partitionProviderWindows` 保留主窗口（`session` / `5h`、`weekly` / `7d` 或 `usedPercent > 0.05` 的窗口），其余折叠为 `+N 窗`；Antigravity 在同时存在 Gemini 与 Claude 两个家族且窗口数 `>= 3` 时以 `groupProviderWindows` 切换为 4 列分组矩阵。数据源未返回的窗口渲染 `MissingQuotaSlot`（标题 + `.tp-quota-track-dashed` 2px 虚线轨 + 「暂未上报」+ `aria-label` 说明「不代表 0%」）。
4. **历史切换账号卡**：保留在主网格中，`.tp-quota-card-historical`（无微光，图标底座为 `foreground/5%`），徽章「已切换」，提供「隐藏 / 移除」。
5. **未就绪的额度来源**：单一 `.tp-well` 透明行列表，按 `unavailableUrgencyRank`（0–3）排序，低紧迫项超出 3 行折叠；提供「重试」或跳转 `#quota-config` 的「去配置」。
6. **趋势抽屉 `QuotaDetails`**（`#quota-account-details.tp-well.tp-qdetail`，选中账号后在账号卡下方展开）：单行工具条（账号标识 + 窗口 `SingleSelect` + 剩余 / 已用 + `6 小时 / 24 小时 / 7 天 / 30 天` + 收起）→ `QuotaTrendPanel`（`.tp-qdetail-body` 主图 + `.tp-qdetail-side`：4 项时段摘要 KPI + 「近期变化」列表，最多 60 条）→ `QuotaChangeRecordsDisclosure`（「仅看变化点 / 全部采样」表格，每页 20 行）。
7. **全宽 `#quota-config`**（`.tp-well p-5 w-full scroll-mt-16`）：标题行右侧「配置设备」切换（本机 / 已配对对端，仅作用于配置表单）；内部 `qconfig >= 1080px` 分为左栏「官方额度采集」（Codex OAuth、agy CLI）与右栏「Kimi Code 账号与密钥」。

#### 会话页（`/sessions`、`/sessions/:tool/:id`）

- **列表视图**（单一 `.tp-well`）：页头（`会话历史`、总数、刷新）→ 筛选栏（设备 / 工具 `FilterDropdown`，状态 `active | archived | all`，排序 `updatedAt | createdAt | tokens` + 升降序，关键词输入，视图 `SegmentedTabs`：按时间 / 按项目）→ 告警 → 列表主体（按时间：扁平或父子线程列表；按项目：可展开的工作区分组，初始 50 行、每次 +100）→ 分页（`50 / 100 / 200`，每设备上限 2,000）。热刷新（SSE `revision` 变更或切换筛选）期间保留旧快照直至全部设备返回（超时 1.8s 兜底），避免多端渐进返回导致列表闪烁；切到「已归档」或输入搜索词时自动展开匹配的工作区分组与父会话子线程。本机 Kimi 会话提供归档 / 恢复 / 删除 / 清理空工作区。
- **详情视图 `SessionDetailView`**（懒加载）：吸顶工具条（`sticky top-14 [.shell-sidebar_&]:top-0`，`--table-head` 底色）+ 吸顶大纲 `.tp-well.sticky` + 脱敏 Markdown 正文。

#### 拓展（`/extensions`，只读）

顶部 `.tp-well`：`拓展` + `mcp | skills` `SegmentedTabs`、`只读` 徽标、刷新；筛选行：设备 `FilterDropdown`、搜索、范围筛选（MCP：`all | global | project`；Skills：`all | global | project | plugin`）。主体采用紧凑只读清单而非多列勾选矩阵：MCP 为「全局 MCP 配置」+ 可折叠「项目级 MCP」；Skills 为「全局 Skills」+ 可折叠「项目级 Skills」+「插件、技能包与斜杠命令（只读 · 按来源分组）」。每行仅展示已配置/已安装的工具标签（最多 6 枚 + `+N`，完整清单在 `HoverCard` 与详情弹窗查看），默认不选中任何条目。下方为只读「对端同步的脱敏扩展清单」。

#### 设置页（`/settings`，`SettingsLayout`）

- 骨架：`.tp-settings`（`settings` 容器）→ `.tp-settings-frame`（`max-width: 880px` 居中；带导航且 `>= 960px` 时为 `184px + 880px` 网格）→ `SettingsNav`（`.tp-settings-nav-item`，`30px` 高，激活项 `aria-current="page"` + `--accent` 底色）→ `.tp-settings-content`（`gap: 16px`）。
- 每个分组是一个 `SettingsCard`（`.tp-well.tp-set-card`，`aria-labelledby` 指向其 `<h2 class="t-set-group">`），内含 `SettingRow` 透明行，行间由父级 `divide-y` 分隔；`flush` 模式用于表格类内容（`.tp-set-card-flush`，顶部细线 + 裁切圆角）。
- 五个分区（`SECTION_NAV` 顺序）：`general` 通用与外观（底部内嵌关于与更新卡片）→ `prices` 模型定价 → `tools` 工具与数据源 → `sync` 多设备与远程 → `integrations` CC Switch 桥接。

### 4.6 五档标准视口自适应矩阵（验收基线）

所有前端布局变更须在以下 5 档视口下走查，确保零横向溢出、零元素裁切与零卡片过度拉伸：

| 视口宽度 | 外壳默认态 | 用量页（`/usage`） | 额度页（`/quota`） | 设置页（`/settings`） |
| --- | --- | --- | --- | --- |
| `1920px` | 桌面壳侧栏展开 `188px`（主区 ~1732px）；Web 顶栏内容居中 `max-w-[1360px]` | 概况与 `368px` 热力图同排；筛选栏全展开；消耗卡 4 列；次要面板 2 列并排 | 账号区 + 右侧 `340px` 吸顶时间线；账号网格 6 单位（纯 Web / 折叠侧栏宽容器达 8 单位）；配置区双栏 | 桌面壳由左侧栏承接设置导航，内容区居中 `max-w-[880px]`；Web 顶栏下显示 `184px + 880px` 双栏 |
| `1440px` | 侧栏展开 `188px`（主区 ~1252px） | 概况与 `336px` 热力图同排；工具 / 设备 / 工作区 / 模型 4 项筛选全展开同行直呈；消耗卡 4 列；次要面板 2 列 | 账号区 + 右侧静态驻留时间线；账号网格 4 单位（宽于 1180px 时 6 单位）；配置区双栏（`qconfig >= 1080px`） | 同上 |
| `1280px` | 侧栏展开 `188px`（主区 ~1092px） | 6 项预设分段条 + 自定义 + 工具/设备/工作区/模型全部直呈，操作按钮收为 28px 方形图标；概况与 `336px` 热力图同排；消耗卡 4 列 | 账号区 + 右侧静态驻留时间线；账号网格 4 单位；`QuotaDetails` 低于 `1040px` 自动堆叠 | 同上 |
| `960px` | 桌面壳自动折叠侧栏至 `56px`（`< 1180px`，主区 ~904px） | 工作区/模型收进「更多筛选」（`< 940px`），操作按钮收为方形图标（`< 1120px`）；概况与 `336px` 热力图同排；消耗卡 4 列 | `quota < 920px` 时时间线落到账号区下方；账号网格 4 单位；配置区单列堆叠 | `settings < 960px` 导航切换为顶置水平单行标签 |
| `390px` | 紧凑单栏 | 预设切为紧凑 `SingleSelect` 下拉（`< 820px`），与自定义并存；概况与热力图上下堆叠；次级指标 `2×2`；工具台账折为两行摘要；消耗卡 1 列 | 账号网格 2 单位；单卡 `<= 360px` 字号降为 `14px/18px`、套餐缩写、设备微标折为 `+1`；分组矩阵纵向堆叠 | 水平滚动单行导航；`SettingRow` 上下堆叠 |

---

## 5. 标准基础组件库与控件尺寸规范

### 5.1 三档控件高度

| 档位 | 高度 | `Button` | `Input` | 适用场景 |
| --- | --- | --- | --- | --- |
| `sm` | 24px | `h-6 px-2` | `h-6` | 表格行内操作、卡片内次要动作、标签旁的按钮 |
| `md` | 28px | `h-7 px-2.5`（默认） | `h-7` | 工具栏默认按钮、筛选触发器（`FilterTrigger` 固定使用 `md`） |
| `lg` | 32px | `h-8 px-3` | `h-8`（默认） | 表单输入框与主提交按钮 |

同一行内混用档位时以 `items-center` 对齐；表单区（设置页、弹窗）输入框与提交按钮统一 `lg`；吸顶筛选栏与表格工具条统一 `md`。

### 5.2 组件规范

#### `Button` / `FilterTrigger`（`components/Button.tsx`）

- Props：`variant?: "ghost" | "surface" | "filter" | "primary" | "amber" | "danger"`（默认 `ghost`）、`size?: "sm" | "md" | "lg"`（默认 `md`）、`active?: boolean`，其余透传 `<button>`；默认 `type="button"`。
- 基础类 `.tp-tool-btn`：`border-radius: var(--control-radius)`（`8px`），`font-medium`（500）+ `-0.008em` 字距，过渡 `transform / box-shadow / background-color / color`。`ghost` 悬停 `foreground/6%`；`filter` 用于画布级筛选条（未选中透明无边框贴合画布，悬停浮现 `foreground/5.5%` 柔和底与 `border/45` 微描边，激活或展开时切为品牌蓝染色胶囊）；`surface` 用于表单、弹层与主动作旁的功能按钮，采用纯色洁净表面 + 极细透明描边与轻接触影，`aria-expanded="true"` 或 `data-active="true"` 时切为柔和品牌蓝染色胶囊（`primary/8%` 亮色 / `primary/16%` 暗色 + 细品牌描边）；`primary` 采用 `--primary` 底色 + 轻顶光与品牌色环境影。
- 状态：`focus-visible:ring-2 ring-primary/40`；`active:translateY(0.5px)`；`disabled:opacity-50`；`touch-manipulation`。
- `FilterTrigger`：默认 `variant="surface"`（`FilterDropdown` 默认 `"filter"`，弹层/表单内的 `SingleSelect` 与弹层内 `FilterDropdown` 须显式用 `"surface"`；同一条画布筛选栏内严禁混排 `filter` 与 `surface`）。默认内容贴合 + 水平居中（`justify-center`），`aria-haspopup="listbox"`、`aria-expanded={open}`、`aria-controls`，右侧 `IconChevronDown`（`12px`，常态 `opacity-50`，展开旋转 180° 并提亮至 `opacity-85`）。
- **Tailwind v3 阴影类禁忌**：自定义多段 `box-shadow` 变量**严禁**写成 `shadow-[var(--...)]`（Tailwind v3 会将其编译为 `--tw-shadow-color` 而非 `box-shadow`，导致阴影静默丢失）。必须使用已登记的语义类（如 `shadow-panel`、`shadow-card`）或在 `styles.css` 中编写显式组件类（如 `.tp-nav-active`、`.tp-search-trigger`）。
- **侧栏导航选中态**：桌面壳侧栏与设置子导航统一使用 `.tp-nav-active` 中性淡灰胶囊 + 主色图标（不使用硬蓝色左竖条）；设置展开子导航时，父项不再套胶囊，避免相邻双胶囊堆叠。居中命令面板触发器统一使用 `.tp-search-trigger`。

#### `Input`（`components/Input.tsx`）

- Props：`inputSize?: "sm" | "md" | "lg"`（默认 `lg`）、`mono?`、`invalid?`、`leadingIcon?`、`wrapperClassName?`。
- `invalid` 设置 `aria-invalid`，边框 `border-destructive`、聚焦环 `ring-destructive/30`；常态 `border-border/85`，聚焦 `border-primary ring-primary/30`。`type="number"` 自动加 `.num`；`mono` 强制 `font-mono` 且 `spellCheck={false}`。

#### `Switch`（`components/Switch.tsx`）

- `role="switch"`、`aria-checked`、`data-state`，尺寸 `20×36px`，`::before` 伪元素扩展点击热区（横向 ±6px、纵向 ±10px）。开启 `border-primary bg-primary`；关闭 `--switch-off` / `--switch-off-border`，悬停 `--switch-off-hover`；滑块 `--switch-thumb` + `--switch-thumb-ring`，`translate-x-4` 过渡。
- 禁止用原生复选框替代；表单中的布尔项一律 `SettingRow` + `Switch`。

#### `SegmentedTabs`（`components/SegmentedControl.tsx`）

- Props：`value: T | null`、`onChange`、`options: { value; label }[]`、`ariaLabel?`。容器 `.tp-tray`（`role="group"`，`min-h-7` = 28px，内边距 2px，`flex-wrap`），选项 `h-6`（24px）、`aria-pressed`。
- **滑动指示器**：`.tp-segmented-indicator` 绝对定位的 `--segment-thumb` 色块，`useLayoutEffect` 中通过 `ResizeObserver`（监听托盘与全部按钮）读取 `button[aria-pressed="true"]` 的 `offsetLeft / offsetTop / offsetWidth / offsetHeight`，写入 `transform: translateX() translateY()` 与 `width / height`；过渡 `transform 200ms`、`width 200ms`、`opacity 140ms`，`cubic-bezier(0.2, 0, 0, 1)`。`prefers-reduced-motion` 下关闭过渡。
- 用于互斥且不超过 6 项的切换；超过 6 项或需要搜索时使用 `SingleSelect`。

#### `FilterDropdown` / `SingleSelect`（`components/FilterDropdown.tsx`、`useDropdownMenu.ts`）

- `FilterDropdown`（多选）：`options`、`value: string[]`、`onChange`、`allLabel`、`searchable?`、`triggerIcon?`；列表 `role="listbox"` + `aria-multiselectable="true"`，选项 `role="option"` + `aria-selected`。`searchable && options.length > 8` 时显示搜索框（`h-7`）。
- `SingleSelect`（单选）：`value`、`onChange`、`options: { value; label; meta?; icon?; badge? }[]`、`placeholder?`、`align?: "left" | "right"`、`disabled?`、`searchable?`。
- 面板 `.tp-dropdown` 通过 `createPortal(..., document.body)` 渲染（`fixed z-[80]`，`bg-popover`，`shadow-panel`，`min-width: var(--menu-min-width)`，`max-width: min(280px, var(--menu-available))`，`pop-in` / `pop-in-up` 160ms，并由 `dropdownTransformOrigin` 按最终翻转与对齐边动态设置 `transform-origin`），选项 `.tp-option` 高 `32px`，选中项 `bg-accent text-accent-foreground`。计数右对齐、不拼接括号。
- 键盘：`Escape` 捕获关闭并把焦点还给触发器；`ArrowDown / ArrowUp` 在 `[role=option]` 间循环且使用 `focus({ preventScroll: true })` 避免外层滚动；输入法组合中（`isComposing` 或 `keyCode 229`）忽略；外部 `pointerdown` / `focusin` 或外层滚动关闭；`ResizeObserver` + `resize` 在下方空间不足时向上翻转并做水平夹取。
- 禁止用原生 `<select>` 或手写下拉替代。

#### `RangePicker`（`components/RangePicker.tsx`）

承载用量页精确到分钟的 `[from, to)` 自定义时间区间（不含外部时间预设）：左侧起止日期与时间独立 `<label>` 区块分别点击聚焦并切换右侧面板——日期模式为交互式月历（支持区间悬停预览、键盘方向键与「回到本月」），时间模式为小时（`00–23`）与分钟（`00–59`）双列滚动列表（自动居中、限制今日未来时刻及快捷点选），同时保留键盘输入与「结束时间跟随当前时刻」开关；弹窗带 `tabIndex={-1}`，配合 `useDropdownMenu` 忽略祖先 `<main>` 的回退 `focusin` 避免点击图标误关闭。

#### `HoverCard`（`components/HoverCard.tsx`）

- Props：`trigger`、`content`、`widthClassName?`（默认 `w-[360px] max-w-[92vw]`）、`openDelayMs? = 360`、`closeDelayMs? = 260`、`className?`、`disabled?`。
- Portal 到 `document.body`，外层 `.tp-hovercard-bridge`（`z-[70]`，提供覆盖 6px 间隙的透明桥接区，全局互斥单例，按方向设置 `transform-origin` 与 `tp-hovercard-enter`），内层 `.tp-well shadow-panel`；`role="tooltip"`，触发元素 `aria-describedby`。滚动期间（`isScrollHoverSuppressed()`）不响应指针打开，滚动开始即关闭（`subscribeScrollStart`）；视口防裁切；`Escape`、外部滚动、`resize` 关闭。
- 用途：完整账号、采样明细、完整套餐名、到期分布、缓存命中明细、设备列表等富信息。**禁止**把需要交互的表单放进 `HoverCard`（用 `Modal`）。

#### `Modal`（`components/Modal.tsx`）

- Props：`open? = true`、`onClose`、`closeDisabled?`、`labelledBy? / describedby? / ariaLabel?`、`widthClassName? = "max-w-lg"`、`align?: "center" | "top"`、`initialFocusRef?`、`panelClassName?`。
- `createPortal` 到 `document.body`，`role="dialog" aria-modal="true"`，遮罩 `.tp-modal-backdrop`（`bg-[var(--overlay-scrim)]`，入场 `dialog-fade-in 160ms` / 退场 `dialog-fade-out 110ms`），面板 `.tp-modal-panel`（`max-h-[90dvh] overflow-y-auto overscroll-contain`，入场 `modal-panel-in 180ms` / 退场 `modal-panel-out 110ms`，`prefers-reduced-motion` 下关闭位移动效）。
- 模块级栈：新弹窗把上一面板或 `#root` 设为 `inert`；焦点移入（`initialFocusRef` 或首个可聚焦元素），关闭后还给开启者；仅栈顶响应 `Escape`；`Tab / Shift+Tab` 在弹窗内闭环；`mousedown` 与 `mouseup` 均在遮罩上才关闭（防拖选误关）。全局快捷键通过 `hasOpenModal()` 让位。
- 所有确认、编辑、详情弹窗与命令面板必须基于 `Modal`；禁止 `window.confirm` 或无 `role="dialog"` 的手写浮层。

#### `SettingRow` / `SettingsCard` / `SettingsSectionHeader` / `SettingsNav`（`components/SettingRow.tsx`、`components/settings/SettingsLayout.tsx`）

- `SettingRow`：`title`、`description?`、`htmlFor?`、`control`；`py-3`，`< sm` 时上下堆叠，`sm` 起左右排布（`sm:justify-between sm:gap-8`），标题 `13px/20px 500`，说明 `12px/18px`，说明列 `max-w-[560px]`。行本身不绘制表面，由父级 `divide-y` 分隔。
- `SettingsCard`：`title?`、`description?`、`actions?`、`flush?`；一个分组 = 一个 `.tp-well`，头部 `.tp-set-card-head`，主体 `.tp-set-card-body`。
- `SettingsSectionHeader`：`<h1 class="t-set-title">` + 说明 + 右侧动作。
- `SettingsNav`：`<nav aria-label="设置分区">`，项 `.tp-settings-nav-item`（30px，`12.5px`，激活 `--accent` + `aria-current="page"`）。

#### `ProviderMark`（`components/ProviderMark.tsx`）

- Props：`tool`、`label?`、`size? = 16`、`className?`、`title?`。渲染优先级：
  1. `TOOL_ASSETS`（`claude-code` → `/tools/claude-code.svg`、`antigravity` → `/tools/antigravity.svg`）：`<img>` 加载透明 SVG 资源；
  2. `TOOL_PATHS`（`kimi-code`、`codex`、`cursor`、`zcode`、`dsh`、`omp`、`gemini` 等）：内联 `<svg viewBox="0 0 24 24">`，`fill` 取 `toolColor(tool)`；
  3. 回退：圆角首字母色块（`rounded-[5px]`，背景为工具色）。
- **路径 B 纯透明 SVG 规范**：图标必须是无背景、无白底方框的透明 SVG，颜色只来自 `fill` 或资源本身。额度卡在 `.tp-quota-icon-tile`（`30×30px`，`border-radius: 8px`，`color-mix(in srgb, var(--tc) 10%, transparent)`）内以 `size={20}` 居中渲染 `ProviderMark`，图标自身不得再带底板，否则会出现「框套框」。
- 新增工具：在 `frontend/public/tools/` 放置 `<id>.svg` 并登记到 `TOOL_ASSETS`，或把 24×24 路径写入 `TOOL_PATHS`；同时在 `styles.css` 的两个主题块添加 `--tool-<id>` 并在 `format.ts` 的 `TOOL_COLORS` 登记。

#### `ModelMark`（`components/ModelMark.tsx`）

- Props：`model`、`label?`、`size? = 15`。由 `resolveModelFamily(model, label)` 决定渲染：`gemini` → 静态资源 `/models/gemini-sparkle.svg`（`<img>`，四色渐变星）；`kimi` → 内联双色矢标（`K` 用 `hsl(var(--foreground))`，右上圆点用 `var(--model-kimi)`）；`openai / claude / cursor / grok / deepseek` → `MODEL_VECTORS` 内联 SVG，`fill: currentColor`，颜色为对应 `--model-*`；`qwen / glm / fallback` → 首字母色块（`--model-*` 的 `color-mix` 底与描边）。
- **语义解耦**：`--model-*` 变量与 `--tool-*` 相互独立，同一厂商的工具图标与模型图标可以使用不同颜色；修改工具色不得连带改变模型图标色。
- 用于请求日志、模型表、模型详情弹窗；不得用 `ProviderMark` 代替模型图标。

#### `PlanTierBadge`（`components/PlanTierBadge.tsx`）

- Props：`tool`、`planType?`、`compact?`、`responsiveCompact?`。`h-4`（16px）全圆角胶囊，`10px` 半粗字，色调类 `.plan-tier-{ultra-5x | ultra | ultra-max | pro | trial | enterprise | allegretto | plus | neutral}`（亮 / 暗各一组，定义在 `styles.css`）。
- `responsiveCompact` 在 `acard <= 360px` 时用短标签替换完整套餐名。禁止在 TSX 内为新的套餐等级手写颜色，须新增 `.plan-tier-*` 类并同步 `docs/design-colors.md`。

#### `DeviceChip` / `DeviceChipList`（`components/quota/quotaShared.tsx`）

- `.tp-device-chip`：`16px` 高、`4px` 圆角矩形，`10px / 16px / 500`，内联 `10px` 线性图标（本机 `IconMonitor`、WSL / 发行版 `IconTerminal`、其他 `IconServer`），颜色取 `--chip-device` / `--chip-device-fg`，内描边 `--chip-device-ring`；`data-local="true"` 使用前景色 86%，`data-offline="true"` 不透明度 0.72。
- `DeviceChipList`：无论单设备还是多设备共享池，**统一**渲染 `.tp-device-chip`（严禁因设备数量为 1 而去掉边框盒，导致同行相邻卡片视觉不一致）；去重后最多显示 2 枚，其余以 `+N` 微标表示（`acard <= 320px` 时第 2 枚折叠为 `+1`）；整体是可键盘聚焦的 `HoverCard` 触发器，内容列出全部设备、来源与上次采集时间。
- 额度卡状态指示（`实时` / `缓存` / `历史缓存`）与重置卡（`重置卡 ×N`）不套灰盒或实底胶囊，使用「6px 圆点 + 纯文字」呈现，避免与 `.tp-device-chip` 和 `PlanTierBadge` 抢视觉层级。
- 用于额度卡第二行与同账号多设备说明；不得用全圆角彩色胶囊或文字前缀「同账号 ·」替代。

---

## 6. 数据可视化、热力图与图标规范

### 6.1 线性进度条

| 组件 | 位置 | 几何 | 表达规则 |
| --- | --- | --- | --- |
| `QuotaConsumptionBar`（`components/quota/QuotaLinearMeter.tsx`） | 通用消耗条；用量页消耗卡采用内置 `.tp-bar-scale`（`scaleX`） | `h-1`（4px），`.tp-well-sub` 轨道，`rounded-full`（用量页消耗卡以 `scaleX` 200ms 过渡，通用组件以 `width` 300ms 过渡） | 量程为同窗口族（`5h` / `weekly` / `other`）共享的 `scaleMax`，以 50% 步进向上取整（`effectiveMax = max(100, scaleMax)`）；`deltaPercent > 100` 时在 `100 / scaleMax` 位置画 `1px` `foreground/45%` 刻度，超出段以 `linear-gradient(primary → warning)` 着色；`deltaPercent == null` 渲染 `2px` 虚线轨（`repeating-linear-gradient(90deg, border 0 4px, transparent 4px 7px)`）表示「无采样」，不得显示为 0% |
| `QuotaRemainingBar`（同文件） | 额度卡窗口 | `h-1`，`rounded-[2px]`，内描边 `border/45%` | 填充为**剩余**比例；色调由 `resolveQuotaLevel` 决定：正常 `--success`、警告 `--warning`、危险 `--destructive`、已过期 `muted-foreground/45`；可选 `paceRemaining` 渲染 `1.5×8px` 时间进度竖线（`foreground/45%`，上下各超出 2px），表示按时间均匀消耗此刻应剩余的位置；`empty`（已过重置）渲染 2px 虚线轨并标注「已过重置，待切回刷新」 |
| 工具贡献占比条（`UsageSummarySection` `.tp-tool-bar`） | 用量概况台账 | `4px`，`rounded-full`，`toolColor()` | `.tp-bar-scale` 以 `scaleX` 过渡；全表共用同一最大值作为 100% |
| 工作区 / 工具调用分布条（`UsageSecondaryPanels`） | 次要面板 | `rounded-full`，`bg-primary/75` 或 `/70` | `.tp-bar-scale`，最小可见比例 2% |
| `TokenShareBar`（`components/TokenShareBar.tsx`） | 模型详情弹窗 | 分段条 | 使用 `TOKEN_TYPE_COLORS`（输入 / 缓存读取 / 缓存写入 / 输出），禁止用前景 / 背景 `color-mix` 灰阶充当进度色 |

通用规则：

- 所有条均为线性条，禁止环形 / 仪表盘。
- 虚线轨类 `.tp-quota-track-dashed` 与 `MissingQuotaSlot` 配合，表示「数据源未上报」；禁止用孤立 `—` 或伪造 `0%`。
- 禁止在消耗卡或其 `HoverCard` 中展示「跨重置」标记或「累计」前缀。
- 每个 `role="progressbar"` 必须提供 `aria-label`、`aria-valuenow / valuemin / valuemax`；「已用 %」放入 `aria-label` 与 `HoverCard`。

### 6.2 90 天活动热力图（`components/ActivityHeatmap.tsx`、`lib/heatmapStats.ts`）

- **数据源**：`GET /api/usage/query?range=90d&view=daily`（`SummaryView::Daily` 轻量投影，只返回 `daily[]`），由 `heatmapStats.ts` 纯函数构建网格（`buildHeatGrid`，`HEATMAP_DAYS = 90`），便于单测。
- **网格**：周一优先（`mondayBasedDow`，`0 = 周一`），7 行 × `cols` 列（`26px repeat(cols, minmax(0,1fr))`），前导 `void` 单元格不可见、末周 `future` 单元格为带边框空框；月份标签按列放置并做防碰撞处理。
- **色阶（全 90 天统一品牌蓝连续色阶）**：仅对正值日按分位数分 5 级（`0` 无活动，`1..4` 为 `--heat-*-1..4`）；`q1 / q2 / q3` 取正值的 25 / 50 / 75 分位。退化保护：全部正值相等时一律为 2 级；分位值相互重合（`q1 == q2` 或 `q2 == q3`）时改用中间秩百分位（`>= 0.75 → 4`、`>= 0.5 → 3`、`>= 0.25 → 2`、否则 1），避免并列分布把所有日子压成同一级。
- **统一全色渲染与范围副标题**：`ActivityHeatmap` 对全部 90 天统一使用 `HEAT_LEVEL_CLASSES`（映射至 `bg-heat-focus-0..4`），绝不将范围外的活跃日降为灰色，避免「活跃强度」与「时间选择」在填充色通道上互相冲突；`--heat-past-0..4` 在 `styles.css` 中保持与 `--heat-focus-0..4` 同值以维护语义令牌兼容。`resolveHeatHighlight` 负责计算副标题文案（如「近 90 天 · 按日活跃度着色，点击日期筛选」或「近 90 天 · 当前范围：近 7 天，点击日期筛选」）。
- **正交轮廓**：今天为 `shadow-[inset_0_0_0_1.5px_hsl(var(--heat-focus-ring))]` 内描边；选中单日为 `outline outline-2 outline-offset-1 outline-primary` 外轮廓，且优先级高于今天描边。色阶只表达强度，轮廓只表达「今天 / 选中」。
- **交互**：单元格为 `<button>`（`aspect-square rounded-[3px]`，`transition-[background-color,opacity] 150ms`，`motion-reduce:transition-none`，`focus-visible:outline-2`）；单击下钻当日；悬停显示 `position: fixed` 的提示（`bg-well shadow-panel`），滚动期间由 `scrollHoverGuard` 抑制。图例为 5 个 `10×10px` 色块；底部 3 项统计：活跃天数 / 当前连续 / 日均（`.num`）。

### 6.3 趋势图（`components/TrendAreaChart.tsx`、`components/TrendBarPlot.tsx`）

- 粒度由后端 `trend.granularity` 给定：`1h | 2h | 3h | 1d`，随时间区间自动适配；`bucketMs / labels / bucketStarts` 保证柱与标签按同一时间桶对齐，前端不得自行重分桶。
- `1d` 粒度时绘制周末底纹（`computeWeekendSpans`，`--chart-weekend`）与日均参考线；`1h` 且 24 桶时显示整天 24 个槽位（含尚未开始的 `begunHours`）。
- 序列颜色：按工具 `toolColor()`，按模型 `seriesColor()` 轮转 `CHART_FALLBACK_COLORS`；悬停列底纹 `--chart-hover`，基线 / 占位 `--chart-ghost`；非基线水平辅助网格线 `strokeOpacity={0.26}`（基线 `0.78`）。
- 柱状图聚焦与刻度防撞：悬停某列时非焦点列降透明至 `0.42`（`140ms`）；悬停/聚焦图例项时高亮对应系列（其余段降至 `0.25`）。X 轴刻度按粒度动态估算标签最小宽度（`1d` 为 `64px`，含日期+小时长标签为 `96px`），末刻度距前一点过近时替换前一个非首刻度以杜绝文字重叠。
- 柱状图使用 SVG，同一 `intent`（粒度 + 维度不变）下柱高以 190ms `requestAnimationFrame` 插值；跨粒度或维度切换时旧图层加 `.tp-plot-crossfade` 淡出、新图层淡入（150ms）。`document.hidden` 或 `prefers-reduced-motion` 时直接跳到终态。
- 悬停提示为 `position: absolute` 叠层（`bg-popover/95 shadow-panel backdrop-blur-sm`），按桶百分比定位。

### 6.4 图标规范

| 图标类型 | 组件 / 资源 | 尺寸 | 颜色来源 |
| --- | --- | --- | --- |
| 界面线性图标 | `components/Icons.tsx`（`IconChevronDown`、`IconMonitor`、`IconServer`、`IconTerminal` 等，接受 `size` 与 `className`） | 常用 10 / 13 / 14 / 16px | `currentColor` |
| 工具图标 | `ProviderMark` | 表格 16px、台账 16px、额度卡 20px（置于 30px 底座内）、补位卡 15px | `toolColor()` / `TOOL_ASSETS` 透明 SVG |
| 模型图标 | `ModelMark` | 默认 15px | `--model-*`，与工具色解耦 |
| 旋转 / 加载 | `.icon-spin`（`0.7s linear infinite`，`will-change: transform`） | 跟随宿主 | — |
| 设置导航图标 | `SettingsNavItem.icon` | 14px，`opacity-80` | `currentColor` |

规则：同一页面内同一语义只使用一个图标尺寸；图标必须 `aria-hidden`（语义由相邻文本承担）；禁止在 TSX 中内联手绘品牌 SVG（统一登记到 `ProviderMark` / `ModelMark`）；图标外不得再套带底色的方框（额度卡底座是唯一例外，且内部图标必须透明）。

---

## 7. 动效体系与前端运行时性能规范

### 7.1 缓动与时长对照表

统一语义动效令牌：`--ease-out: cubic-bezier(0.22, 1, 0.36, 1)`（入场）、`--ease-in: cubic-bezier(0.42, 0, 1, 1)`（退场）、`--ease-in-out: cubic-bezier(0.42, 0, 0.58, 1)`（在屏位移/侧栏缩放），时长令牌 `--duration-xs: 120ms`、`--duration-sm: 160ms`、`--duration-md: 220ms`。

| 类 / 元素 | 属性 | 时长 | 缓动 | 说明 |
| --- | --- | --- | --- | --- |
| `.tp-dropdown` / `.tp-popover-panel` / `.tp-hovercard-enter` | `opacity` + `translateY(±4px) scale(0.97)`（`pop-in` / `pop-in-up`） | 160ms | `--ease-out` | Portal 浮层按最终方向从触发点展开 |
| `.tp-tooltip-enter` | `opacity` + `translateY(±4px)`（`tooltip-in-up/down`） | 120ms | `--ease-out` | `GlobalTooltip`（450ms 延时，400ms 同组预热） |
| `.tp-modal-backdrop` / `.tp-modal-panel` | 遮罩 `opacity`；面板 `opacity` + `translateY(6px) scale(0.97)` | 入 160/180ms · 出 110ms | `--ease-out` / `--ease-in` | 弹窗与命令面板入退场 |
| `.tp-segmented-indicator` | `transform`、`width` | 200ms | `(0.2, 0, 0, 1)` | 分段滑块物理滑动 |
| `.tp-segmented-indicator` | `opacity` | 140ms | `(0.2, 0, 0, 1)` | 滑块显隐 |
| `.tp-bar-scale` | `transform`（`scaleX`） | 200ms | `(0.2, 0, 0, 1)` | 占比条 |
| `QuotaRemainingBar` / `QuotaConsumptionBar` 填充 | `width` | 300ms | Tailwind 默认 | 线性条 |
| `.tp-hero-settle` | `opacity 0.72 → 1` + `translateY(2px) → 0`（`hero-value-settle`） | 140ms | `(0.2, 0, 0, 1)` | Hero 主数值轻落位 |
| `.tp-plot-crossfade` | `opacity 0.45 → 1` + `translateY(3px) → 0`（`plot-crossfade`） | 150ms | `(0.2, 0, 0, 1)` | 趋势图跨粒度 / 维度淡化 |
| 趋势图柱高插值 | SVG 柱高 | 190ms | JS 插值 | 同构（粒度与维度不变）更新 |
| `.tp-filter-progress` | `opacity` | 150ms（延迟出现） | `(0.2, 0, 0, 1)` | 筛选请求超过 `150ms` 才显示的 2px 细进度条 |
| `.tp-filter-progress::after` | `transform`（`filter-bar-slide`） | 1.05s 循环 | `(0.4, 0, 0.2, 1)` | 细进度条滑块 |
| `.page-enter` | `opacity` + `translateY(4px)`（`page-in`） | 180ms | `(0.16, 1, 0.3, 1)` | 路由切换入场 |
| `Modal` 面板 / 遮罩 | `opacity`（`dialog-fade-in` / `dialog-fade-out`） | — | — | 仅透明度，禁止对对话框内容做 transform |
| `.tp-tool-btn`、`.tp-well-interactive`、`.tp-tool-row-btn`、`.tp-settings-nav-item` | `background-color` / `color` / `box-shadow` | 140ms | `ease` | 悬停与激活反馈 |
| `.tp-option`、热力图单元格、`FilterTrigger` 箭头 | `color` / `background-color` / `opacity` / `transform` | 150ms | Tailwind 默认 | — |
| `.icon-spin` | `rotate` | 0.7s 循环 | `linear` | 唯一允许的无限动画 |
| `.row-fresh-highlight > td` | `background-color`（`request-fresh-cell`）+ 首列 `::before` 2px 竖条 | 4.5s `forwards` | `ease-out` | 新请求行一次性高亮 |
| `.skeleton` | `opacity`（`animate-pulse`） | Tailwind 默认 | — | 骨架屏 |

**明确禁止**：整页透明度闪烁（切换筛选时对页面根容器做淡入淡出或变暗）；请求期间卸载图表改为骨架屏；滚动数字的虚假中间值（Hero 与 KPI 直接显示最终值，仅做 `tp-hero-settle` 位移落位）；`transition-all`；除 `.icon-spin`、`.skeleton`、`.tp-filter-progress::after` 之外的无限动画。

### 7.2 筛选状态架构（`pages/UsagePage.tsx`）

```mermaid
flowchart TD
    A[用户修改筛选条件] --> B[控件即时更新 requestedScope]
    B --> C[递增 requestSeq 且置 pending = true]
    B --> D[界面继续展示 displayedScope 旧快照]
    C --> E[并行发起主查询 + 辅助查询]
    E --> F{辅助结果先于主查询返回?}
    F -- 是 --> G[commitAux 按 AbortSignal 挂入 waiting 队列]
    F -- 否 --> H[主查询返回成功或失败]
    G --> H
    H --> I{已过期或已取消?}
    I -- 是 --> J[直接丢弃]
    I -- 否 --> K[置 pending = false，在单次 startTransition 内]
    K --> L[成功则切换 displayedScope / 失败则保留旧快照并展示错误横幅]
    L --> M[顺序冲刷 waiting 队列中的有效辅助提交]
```

- **`requestedScope` 与 `displayedScope` 快照保留**：`requestedScope`（`useMemo`）由 `mainFilter`、`facetKey`、`range`、自定义区间、`liveEnd`、工具选择与 `rangeDisplayLabel` 组成，表示用户刚发出的请求；`displayedScope = main?.scope ?? requestedScope`，表示当前已渲染数据所属的范围。概况、趋势排行、会话总数、工作区行与错误回退文案均绑定 `displayedScope`，因此在新请求返回前界面继续展示旧快照及其范围说明，`loading = main?.scope !== requestedScope && !error`。
- **设备边界隔离**：`usagePageStore` 中的模块级 `main`、`facets` 缓存仅在 `boundary`（设备可见集合等边界标识）一致时复用，防止把设备 A 的快照当作设备 B 的初始数据。
- **主结果驱动合批 `commitAux`**：`requestedScope` 变化时 `pending = true` 并递增 `requestSeq`。辅助请求（额度消耗 `useQuotaConsumption`、单日下钻、`InsightTables`）通过 `commitAux(signal, commit)` 提交：主请求未完成时进入 `waiting` 队列（并监听 `abort` 以便取消时移除），主请求完成后在同一个 `startTransition` 中先更新 `main`，再依次执行队列中的 `commit` 并清空。由此辅助区块与主区块同帧切换，不出现新旧数据混排。
- **`facets` 缓存去重**：`facetKey = JSON.stringify([boundary, range, customFrom, customTo, liveEnd, version])`；当查询不带工具 / 工作区 / 模型 / 会话筛选（`hasUnscopedMain`）时，主请求同时在 `facetFlight` 登记并用结果填充 `usagePageStore.facets`（`tools / workspaces / models` 选项列表），带筛选的请求直接复用同 `facetKey` 的选项，不再单独请求。
- **错误态保留快照与队列冲刷**：主请求失败时仅 `setError`，不清空 `main`，横幅提示「查询失败：…。仍显示上次成功的「<范围>」用量。」；`InsightTables` 同样保留上次的 `records`。无论成功或失败，主请求结束时都会把 `pending` 置回 `false` 并冲刷 `waiting` 队列，避免辅助请求在错误态下永久挂起。
- **进度条**：`.tp-filter-progress` 仅在请求超过 150ms 后出现（`data-active="true"`），位于筛选栏底边。

### 7.3 WebView2 滚动性能与后台节流

| 机制 | 位置 | 行为 |
| --- | --- | --- |
| `scrollHoverGuard` | `lib/scrollHoverGuard.ts` | 在 `window` 上以 `capture: true, passive: true` 监听 `scroll` 与 `pointermove`。任一滚动开始即置 `scrolling = true` 并通过 `subscribeScrollStart` 通知订阅者；110ms 无新滚动后清除 `scrolling`，但 `isScrollHoverSuppressed()` 保持为 `true`，直到滚动结束后出现一次真实 `pointermove`。消费者：`ActivityHeatmap`、`HoverCard`、`TrendBarPlot`（滚动期间不响应悬浮重绘，并关闭已打开的 `HoverCard`） |
| 吸顶栏实色 | `UsageFilterBar`、`ShellHeader`、`InsightTables thead`、`SessionDetailView` | 吸顶元素不使用 `backdrop-blur`，避免滚动时每帧重算模糊 |
| 静态图标防重复渐变 DOM | `ModelMark`（Gemini） | 使用静态 `/models/gemini-sparkle.svg` 资源，避免为每个列表行生成带 `useId()` 渐变的内联 SVG |
| 轮询门控 | `QuotaPage`（60s 快照重载、30s 时钟）、`RemoteNodePanel`（650ms 部署 / 升级状态）、`UpdatePanel`（500ms / 1.5s 更新状态） | 周期回调首句检查 `!document.hidden`，隐藏时不发请求、不触发渲染 |
| 瞬态高亮门控 | `InsightTables` 新行高亮、`UsagePage` / `useQuotaConsumption` 的 `animate` | 需同时满足 `!document.hidden && document.hasFocus() &&` 行在视口内，否则不高亮、不做条形动画 |
| 图表动画门控 | `TrendBarPlot` | `document.hidden` 或 `prefers-reduced-motion` 时跳过插值 |
| 模块级缓存与路由切换保活 | `usagePageStore`、`quotaSamplesCache`（上限 24）、`extensions` / `remote sessions` 磁盘缓存、`registerHiddenCachePruner` | 长任务进度与页面快照保存在模块级 store，路由切换不丢失；页面隐藏超过 1.5s（`HIDDEN_PRUNE_DELAY_MS`）后派发 `dm:prune-caches`，仅清理未挂载页面的缓存 |
| SSE 恢复 | `lib/api.ts` | `visibilitychange` 回到可见时按需重连 `/api/events` 并派发 `dm:wake`，由各页补刷额度 / 扩展 / 同步状态 |
| 滚动条稳定 | `styles.css` | `scrollbar-gutter: stable both-edges` + 对 `body[data-scroll-locked]` 强制保留滚动条，防止弹窗 / 菜单开合引起布局跳动 |
| WebView2 进程级 | `src-tauri/src/webview_memory.rs` | 最小化降内存目标、隐藏 2s 后 `TrySuspend`，见[架构总览 §3.6](./architecture.md#36-性能内存与安装包体控制) |

### 7.4 `prefers-reduced-motion` 完整降级

`styles.css` 包含四组降级：

1. `.icon-spin`：`animation: none; opacity: 0.7`。
2. `.tp-dropdown`、`.tp-filter-progress::after`、`.tp-hero-settle`、`.tp-plot-crossfade`：`animation: none !important`；`.tp-filter-progress`、`.tp-bar-scale`、`.tp-segmented-indicator`：`transition: none !important`。
3. `.row-fresh-highlight > td` 及其 `::before`：取消动画，改为静态 `background-color: hsl(var(--request-fresh-accent) / 0.16)`。
4. 全局兜底：`*, *::before, *::after` 的 `animation-duration` 与 `transition-duration` 设为 `0.01ms !important`，`animation-iteration-count: 1 !important`。

JS 侧：`TrendBarPlot` 监听 `matchMedia("(prefers-reduced-motion: reduce)")` 的变化并立即完成动画；热力图单元格使用 `motion-reduce:transition-none`；`SegmentedTabs` 与 `Button` 的按压缩放使用 `motion-safe:` 变体。新增动效必须同时提供对应的降级分支。

---

## 8. 开发者落地指南与界面问题排查清单

### 8.1 新增页面

1. 在 `lib/routing.ts` 的 `AppRoute.tab` 联合类型、`parseRouteAndScope` 与 `serializeRouteUrl` 中登记路径与规范 URL；在 `App.tsx` 以 `React.lazy` 引入页面并加入路由分发。
2. 页面根容器使用 `space-y-4`；每个业务模块一个 `.tp-well`，内部只用透明行与细线。
3. 如需响应式布局，在页面专属 CSS（如 `pages/usageLayout.css`）或 `styles.css` 中声明命名容器，并按 §4.3 的互斥区间编写 `@container` 规则；需要同时适配双外壳的吸顶元素加 `sticky top-14 [.shell-sidebar_&]:top-0`。
4. 文本只用 §3.2 字阶类；数值加 `.num`；颜色只用语义变量。
5. 长任务状态放入模块级 store 并通过 `registerHiddenCachePruner` 登记清理；周期任务检查 `!document.hidden`。
6. 在 `docs/features.md`、`docs/README.md` 与 `README*.md` 登记页面入口；更新 `desktop.ts` / `DesktopShell` / `ShellHeader` 的导航项。

### 8.2 新增卡片 / 模块

1. 外层 `className="tp-well …"`（可整卡点击时用 `.tp-well-interactive` 或补充 `tp-quota-card-trigger` 式的全卡触发器并保证 `focus-visible` 可见）。
2. 网格容器 `items-start`，禁止 `h-full`；卡片内部若需按自身宽度响应，给卡片 `[container:<name>/inline-size]` 并登记到 §4.3。
3. 标题 `.t-label` 或 `13px semibold`；KPI `.t-metric` / `.t-display`；说明 `.t-caption`。
4. 二级详情进 `HoverCard`；可交互的编辑进 `Modal`。
5. 涉及进度条时复用 `QuotaConsumptionBar` / `QuotaRemainingBar` 或 `.tp-bar-scale`，不要新写一套条形。

### 8.3 新增筛选条件

1. 在 `routing.ts` 增加 query 参数编解码，保证深链可还原。
2. 在 `UsageFilterBar` 增加 `FilterDropdown`（多选）或 `SingleSelect`（单选）；宽度不足时归入 `.tp-usage-extra-more`「更多筛选」浮层。
3. 选项列表来自 `facets` 缓存；若为新维度，扩展 `Facets` 类型与 `facetKey` 组成。
4. 请求参数加入 `requestedScope`，辅助数据通过 `commitAux` 提交；错误态保留旧快照。
5. 同步更新 `docs/api.md` 的 `/api/usage/query` 参数表。

### 8.4 新增图标 / 工具色 / 套餐等级

- **新工具图标**：`frontend/public/tools/<id>.svg` → `ProviderMark.tsx` `TOOL_ASSETS`；或 `TOOL_PATHS` 内联路径。`styles.css` 两个主题块各加 `--tool-<id>`；`format.ts` `TOOL_COLORS` 登记 `"var(--tool-<id>)"`；`docs/design-colors.md` §3.1 登记。
- **新模型图标**：`modelIdentity.ts` `resolveModelFamily` 增加族识别 → `ModelMark.tsx` 选择渲染分支；颜色新增成对的 `--model-<family>`；`docs/design-colors.md` §3.2 登记。
- **新套餐等级**：`PlanTierBadge.tsx` `resolvePlanBadgeStyle` 增加映射 → `styles.css` 增加 `.plan-tier-<tier>`（含 `:root.light` 覆盖）。

### 8.5 常见 UI 与性能退化自查表

| 现象 | 常见原因 | 处理 |
| --- | --- | --- |
| 滚动掉帧 | 吸顶栏使用了 `backdrop-blur`；滚动期间 `HoverCard` / 热力图仍在响应指针 | 改为不透明背景；确认组件接入 `scrollHoverGuard`（`isScrollHoverSuppressed` / `subscribeScrollStart`） |
| 切换筛选时闪白 / 骨架闪烁 | 请求开始即清空旧数据或卸载图表 | 保留 `displayedScope` 快照，用 `loading` 标志 + `.tp-filter-progress` 表达进行中 |
| 新旧数据混排 | 辅助请求独立提交，早于 / 晚于主请求 | 通过 `commitAux` 合批，与主结果同帧提交 |
| 页面切换后进度 / 数据丢失 | 状态只存在组件内 | 迁移到模块级 store，并用后端状态接口水合 |
| 容器断点错位、同属性被覆盖 | 同一容器写了边界重叠的 `min-width` / `max-width`；或依赖视口而非容器宽度 | 改为范围条件并保证互斥（§4.3）；确认声明容器的元素确实是布局的直接父级 |
| 卡片被拉伸、内部大片空白 | 网格 `items-stretch` + 卡片 `h-full` / `flex-1 justify-evenly` | 改为 `items-start`，让内容定高；尾行用补位卡或留空 |
| 卡片在侧栏展开 / 折叠后列数不对 | 断点按视口 `@media` 编写 | 改为 `@container`，以容器宽度为准 |
| 暗 / 亮主题对比度失衡 | 新变量只定义在 `:root` 或只定义在 `:root.light`；TSX 内硬编码颜色 | 成对定义并登记 `tailwind.config.cjs`；删除硬编码色值 |
| 出现原生下拉 / 复选框 / 系统弹窗 | 直接使用 `<select>`、`<input type="checkbox">`、`window.confirm` | 替换为 `SingleSelect` / `FilterDropdown`、`Switch`、`Modal` |
| 图标「框套框」 | 图标资源自带白底，又被放入带底色的底座 | 使用透明 SVG（路径 B）；底座只由 `.tp-quota-icon-tile` 提供 |
| 额度窗口显示裸 `—` 或 `0%` 但实际无数据 | 直接渲染空值 | 用 `MissingQuotaSlot`（虚线轨 + 「暂未上报」+ `aria-label`） |
| 下拉菜单打开时页面横向跳动 | 滚动条出现 / 消失 | 确认 `scrollbar-gutter: stable` 未被局部样式覆盖 |
| 表头吸顶时下方行透出 | `thead` 背景半透明 | 使用不透明 `bg-[hsl(var(--table-head))]` |
| 键盘无法触发悬浮详情 | `HoverCard` 触发器为纯文本且无 `tabIndex` | 触发器加 `tabIndex={0}` 与 `focus-visible:ring-2` |
| 动效在「减少动态效果」下仍播放 | 未提供 `prefers-reduced-motion` 分支 | 按 §7.4 增加 `animation: none` / `transition: none` 或 `motion-safe:` 变体 |
| 数字刷新时左右抖动 | 缺少 `.num` | 为所有动态数值添加 `.num` |
