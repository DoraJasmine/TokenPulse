# Web 前端审查报告（DoraMonitor）

> **历史归档**：本报告针对已归档的旧版 `web/src` 前端（`legacy-node-v1`）。当前 TokenPulse 使用全新的 React 19 + TypeScript `frontend/` 实现，详见 [docs/architecture.md](./architecture.md)。

- 日期：2026-11-30
- 审查范围：`web/src` 前端（组件、样式、可访问性、响应式、图表）
- 方法：`ui-ux-pro-max` skill 设计规范 + 逐文件代码审查 + 浏览器实测（InAppBrowser DOM 级测量）
- 说明：插件市场中的 Better Design 插件不可用（市场搜索无结果），其 MCP 工具在本会话也未注册，因此按其 skill 的规则不伪造指导，改用上述替代方案完成审查。

## 总评

整体质量**高于同类项目平均水平**。

亮点：

- 双主题 token 体系完整且有注释（`styles.css`），暗色为基底、`.light` class 覆盖切换
- 支持 `prefers-reduced-motion`
- `aria-hidden` 使用规范（装饰图标均有覆盖）
- 表格有 sticky 表头和空态文案（`InsightTables.jsx`）
- 图表组件（`ProviderAreaChart.jsx`）实现了键盘导航（方向键 + focus 模式）、legend 按钮 `aria-pressed`
- InsightsTables 的模型行支持 Enter/Space 键盘触发
- 页面预留滚动条槽（`scrollbar-gutter: stable both-edges`），弹窗不引起布局跳动

## 严重（Critical）

无阻断性问题。

## 重要（Serious）

### 1. 洞察页加载态无 `aria-busy`，只有半透明降级

- 位置：`UsageInsightsPage.jsx:721`
- 现象：加载时仅给容器加 `opacity-60`。辅助技术用户无法感知"正在加载"，屏幕阅读器会直接读到旧数据或半空内容。
- 设计规范要求：加载需有稳定 skeleton 或 `aria-busy` 标注。
- 建议：容器加 `aria-busy={loading}` + `aria-live="polite"` 提示，或给图表区域加骨架屏（避免内容跳动）。
- 改动量：小，收益大，建议优先处理。

### 2. 堆叠面积图序列仅靠颜色区分

- 现象：按模型分序列的图表实测有 8 条序列，超过规范建议的 6 条上限，且序列间没有线型/直接标注差异，色弱用户和灰度打印下无法分辨。
- 已有缓解：legend 可点击开关、focus 模式单序列高亮。
- 建议补充：直接标注（hover 锁定后在曲线端点画标签），或至少保证 legend 顺序与堆叠顺序一致并一一对应。

### 3. 洞察页摘要面板 + 热力图区块的窄屏表现未实测验证

- 代码层面：该区块是 `lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(340px,380px)]`，窄屏回退为单列堆叠、表格有 `overflow-auto` 包裹——设计正确。
- 缺口：审查时内置浏览器面板未打开（隐藏标签页不执行布局），窄屏实际渲染效果未能截图确认。
- 行动：在浏览器中把窗口拖到 375px 宽，人工过一遍洞察页。**这是本次审查唯一的验证缺口。**

## 建议（Minor）

1. **FilterMultiSelect 无方向键导航**：有 `role=listbox/option`、`aria-selected`，但只能用 Tab/点击，不符合 listbox 键盘交互惯例（↑↓ 移动、Enter 选择）。文件：`FilterMultiSelect.jsx`。
2. **搜索框无 label**：过滤器里的搜索输入框只有 placeholder，建议加 `aria-label`。
3. **11px 小号字偏多**：`.t-caption`（11px）在多处承载辅助信息（如 tab 计数、表注），暗色主题对比度 6.1:1 达标，但小于 12px 的字在移动端易读性一般，建议关键数字不低于 12px。
4. **InsightTables 派生状态重置**：`setPage(1)` 的 effect 依赖 7 个筛选值，属于"用 effect 同步派生状态"的反模式（React 规范 High 级建议）。可改为渲染期间比较 `key` 或在事件源头重置。非缺陷，维护性建议。

## 实测数据（已通过）

| 项目 | 暗色 | 亮色 | 标准 |
|---|---|---|---|
| 正文/说明文字对比度 | 6.1 : 1 | 5.62 : 1 | ≥ 4.5 : 1（AA）✓ |
| 主题机制 | `html class="dark light"`，`.light` 覆盖暗色基底，正常非 bug | | |
| 1440px 布局 | 无横向溢出，洞察页左摘要 / 右热力图 340–380px 两栏 | | ✓ |

### 测试陷阱记录

审查中发现：在后台（不可见）标签页里 CSS transition 会冻结，直接切换 class 测量主题色会得到假的中间值（曾误判某按钮暗色对比度仅 3.74:1）。本次已排除该干扰（注入 `transition: none` 后复测），表中数据可靠。

## 结论

没有必须立刻修的 bug。优先级建议：

1. **#1 加载态 aria-busy**（小改动、收益大）
2. **#2 图表序列标注**（涉及图表组件，工作量中等）
3. minor 项随下次迭代顺带

## 附：本次审查覆盖的文件

- `web/src/styles.css`、`tailwind.config.js`（主题 token、字阶）
- `web/src/components/usage/ProviderAreaChart.jsx`（图表交互）
- `web/src/components/usage/FilterMultiSelect.jsx`（筛选器）
- `web/src/components/insights/InsightTables.jsx`（三页签表格）
- `web/src/components/ui/button.jsx`（按钮变体）
- `web/src/App.jsx`（全局加载/主题/aria-busy）
- `web/src/pages/UsageInsightsPage.jsx`（布局、加载态）


---

# 附录：Better Design MCP 复审与修复（2026-11-30 第二轮）

- 方法：Better Design 插件 MCP（`get-review-rules` scope=app、`get-ui-principle` accessibility）+ 逐文件源码审查 + InAppBrowser 渲染实测。
- 性质：repair/polish。保留项目现有设计系统（Linear 风格 teal token 体系），不引入目录设计系统。
- 结论：无 Critical 发现；Serious 3 类、Moderate 2 类已全部修复。`npm test` 376/376 通过，`npm run build` 通过。

## 发现与修复（均已提交到工作区源码）

| 级别 | 规则 | 位置 | 问题 | 修复 |
|---|---|---|---|---|
| Serious | `rule/form-input-needs-label` | `PricesPage.jsx` | 汇率、目录搜索、自定义价目行 4 个输入框只有 placeholder/视觉表头，无程序化标签 | 全部补 `aria-label`（含行上下文） |
| Serious | `rule/form-input-needs-label` | `FilterMultiSelect.jsx` | 搜索框只有 placeholder | 加 `aria-label`；placeholder 与“清除”文案接入 i18n（新增 `filterSearchPlaceholder`/`filterClear`/`colActions` 三个键，中英双语） |
| Serious | listbox 键盘模型（ARIA Authoring Practices） | `FilterMultiSelect.jsx` | `role=listbox/option` 只能用 Tab/点击，无 ↑↓/Home/End 导航 | 重写为 roving-focus：打开时焦点落到首选项，↑↓ 循环移动、Home/End 跳首尾、Escape 关闭并把焦点还给触发按钮；`aria-haspopup="listbox"` |
| Serious | 加载态可感知性（live regions / `aria-busy`） | `UsageInsightsPage.jsx`、`HomePage.jsx` | 加载仅透明度降级，屏幕阅读器读到旧数据 | 容器加 `aria-busy` + `role="status"` 的 sr-only 加载提示（复用现有 `t("loading")`） |
| Serious | `rule/no-color-only-meaning`（缓解） | `ProviderAreaChart.jsx` | 堆叠图例顺序与堆叠绘制顺序相反，色点与层级非一一对应 | 堆叠模式下图例按绘制顺序（自下而上）渲染，色↔标签映射 1:1（8 序列直接标注属增强项，本次未做，由图例+focus 模式承担） |
| Moderate | `rule/no-skipped-heading-levels` | `UsageInsightsPage.jsx` | h1 直接跳到 h3/h4 | 调整为 h2/h3（视觉样式不变） |
| Moderate | 表头可访问名 | `PricesPage.jsx` | 两个空 `aria-label=""` 的 `<th>` 会清空可访问名 | 改为 sr-only 文本（“导入”列 / `colActions`） |

## 复核确认（浏览器实测，Derived→Measured）

- FilterMultiSelect 键盘导航实测通过：打开后焦点落在第 1 个选项（tabIndex 0/-1 生效），ArrowDown→第 2 项，End→末项，Escape 关闭且焦点返回触发按钮。
- 洞察页 390px 窄屏截图确认：筛选条换行、汇总面板与热力图单列堆叠、热力图横向滚动、图例换行，无溢出——**此前报告的唯一验证缺口现已关闭**。
- 已确认无问题项：Radix Dialog 焦点管理、`aria-hidden` 使用、图标按钮 aria-label、对比度（沿用第一轮实测数据）、`prefers-reduced-motion` 处理（`styles.css` 的 `reduce` 块使用 0.01ms 保事件触发，属规范允许的显式例外）。

## 未修复（遗留 minor，非本次范围）

- InsightTables `setPage(1)` 派生状态 effect（维护性建议）。
- `.t-caption` 11px 小字（设计令牌决策，对比度已达标）。
- 桌面端 h-7/h-8 小触控目标（本工具为桌面本地应用，AAA 级）。
