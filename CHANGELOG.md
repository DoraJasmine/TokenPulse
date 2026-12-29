# 更新日志

TokenPulse 版本号遵循语义化版本。

## [3.4.0] - 2026-12-29

### 新增功能

- **会话详情离线数学公式与完整 Markdown 渲染**：
  - 接入离线 KaTeX（纯本地字体打包、按需懒加载、主入口包零增量，`trust: false` 安全配置），支持行内 `$...$` / `\(...\)` / `$$...$$` 与块级 `$$...$$` / `\[...\]` 数学公式，自动避开 `$5` 等金额文本；
  - 重写 `SafeMarkdown` 为带深度保护的递归行内解析器，修复加粗内部嵌套行内代码、数学公式与链接原样露出的问题，补齐斜体、删除线与表格转义管道符 `\|` 支持；
  - 安全渲染 `https?://` 外链（走 `desktopOpenExternal` + `rel="noopener noreferrer"`）并将 `file:///` 本地引用收敛为紧凑静态路径标签（悬停查看完整解码路径，不执行本地 URI），过滤危险协议；
  - 在 `sessionContext` 中成对剥离 `<USER_REQUEST>` / `</USER_REQUEST>` 包装标签并保留用户正文（围栏代码块保持原样）。
- **用量概况 KPI 微型趋势线与微交互原语**：
  - 接入 `buildKpiSparklines()`，在用量页 Hero 总 Token 与二级 KPI「估算费用」「请求」渲染轻量单调三次曲线微图（`today` 档自动截取近 7 天，窄容器自动隐藏）；
  - 新增无布局抖动的状态/复制形变原语 `MorphIcon`（`StatusMorphIcon` / `CopyMorphIcon`），统一覆盖复制筛选链接、诊断信息、会话 ID、续聊命令、Skill 内容、额度账号标识与请求详情弹窗（并补齐请求详情弹窗的复制成功/失败反馈）；
  - 新增双主题配对的合成层单向流光 `.skeleton` 骨架屏与受 `document.hidden` 门控的 `.tp-live-dot` 实时状态微呼吸点。

### 优化与改进

- **全站表面光影、导航与控件质感精修**：
  - 细化亮/暗双主题 `--well-ring` / `--well-ring-hover`、`--nav-active` / `--nav-active-ring` 与 `--search-trigger-shadow` 等语义令牌，侧栏激活态改为中性柔和胶囊（展开设置分组时不双层叠加），画布筛选栏统一使用去盒 `variant="filter"`；
  - 额度页去除状态指示与重置卡多余外框、拉开主剩余比例与 `已用 %` 灰阶反差、柔化进度条节奏刻度与重置时间线节奏；
  - 用量页消耗卡改为两行头部并调整 4 列断点至 `1000px`（杜绝窄列标题截断），统一单/多设备 `.tp-device-chip` 徽章；趋势柱图与曲线图同步图例悬停高亮联动、非焦点退让、柔和网格线与 X 轴刻度防撞保护；
  - `QuotaTrend` 增加顶部内联实时读数与水平参考虚线；`CommandPalette` 改为 `role="group"` 分组头并补充 `Esc` 键帽提示与底部快捷键脚标；
  - 会话速览面板「打开完整对话」收敛为 `28px` 内容宽度浅蓝强调按钮（`variant="surface" size="md" active`），与「精确请求日志 →」单行对齐；
  - 统一全站半像素字号（61 处）至标准字阶并柔化分隔细线至 `border-border/45`，清理 `Modal`、`SessionDetailView` 与 `SessionPositionRail` 中失效的 `shadow-[var(--shadow-panel)]`。

### 性能优化

- **长会话滚动与 KaTeX 渲染优化**：为 `SafeMarkdown`、`UserMessageCard`、`AssistantMessageRow`、`AuxiliaryGroup` 包裹 `React.memo`，消除滚动进度更新引发的整页消息全量重渲染，并为 `renderKatex()` 增加上限 `256` 条的有界缓存。
- **额度采样接口下推与并发拉取**：`quota_samples_get` 与 `query_local_samples` 将 90 天全量样本读取替换为命中 `idx_quota_samples_time` 索引的时间窗口下推查询，并使用 `join_all` 并发拉取多对端远端采样。

### 修复

- **额度静默重置与窗口时间回退**：修复轻度使用场景下静默重置未被识别及 `resets_at` 轻微向后调整误计重置次数的问题，前后端检测逻辑对齐并补充单测。
- **桌面宿主机自定义会话标题**：`dm-store` 优先使用桌面宿主机 `customTitle` 覆盖默认标题。

## [3.3.2] - 2026-12-28

### 修复

- **多处页面切换与交互引发的意外滚动跳动**：
  - 修复额度页 `#quota-config` 切换「配置设备」（`本机 ↔ 远端/WSL`）时因配置区块短暂卸载塌陷导致的整页跳动，引入按设备缓存、旧内容保留过渡与最小高度锁定；
  - 修复会话页切换筛选、拓展页切换设备以及额度趋势抽屉切换时间窗口（`6h / 24h / 7d / 30d`）时列表卸载归零引发的滚动回弹，统一改为保留上一帧快照平滑过渡；
  - 为下拉菜单、日期选择器、热力图与趋势抽屉关闭时的焦点恢复统一补充 `preventScroll: true` 与内部容器滚动隔离，杜绝程序化聚焦拉动主视口。
- **「即将重置」卡片取消跟随滚动吸顶**：
  - 移除额度页右侧 `QuotaResetTimeline` 的 `sticky` 吸顶行为，保持静态驻留（`self-start`），避免滚动浏览账号卡片与配置区时遮挡视野。
- **嵌套筛选浮层点击误关闭**：
  - 修复用量页窄屏「更多筛选」浮层内点击「工作区」或「模型」下拉时触发父浮层外部点击关闭的问题，建立 Portal 菜单父子归属树与按最顶层逐级响应的 `Escape` 栈。
- **会话速览面板「打开完整对话」被视口裁切**：
  - 将「打开完整对话」（含条件显示的续聊按钮、精确请求日志入口及 Kimi 归档/删除操作）上移至 Token 汇总与占比条下方、子会话与对话摘录上方并固定不收缩，同时修正侧边栏模式下速览卡片的最大高度（`calc(100dvh - 204px)`），打开任意会话即可首屏直达操作、不再被底部截断。

### 优化与改进

- **按钮质感、筛选工具栏与布局精修**：
  - 重做亮/暗双主题按钮表面质感：移除旧式渐变浮雕与生硬描边，改为纯色净面 + 极细透明描边 + 轻接触影，统一 `8px / 6px` 标准圆角、`font-medium` 字重与悬停明度过渡，展开与命中筛选切为柔和品牌蓝染色胶囊；
  - `FilterTrigger` 与下拉选择器改为内容贴合 + 居中对齐并移除多余最小宽度拉伸；用量页筛选栏在容器 `>= 940px` 时直接同行展开「全部工具 / 全部设备 / 全部工作区 / 全部模型」四项筛选，会话页筛选栏同步收紧为单行排布。
- **全站微交互、浮层与反馈体系升级**：
  - 下拉菜单、日期选择器、状态诊断弹层全面迁移至 `document.body` Portal 并按触发方位自适应变换原点，统一全站 `z-index` 层级（`Modal 70 < HoverCard 75 < Dropdown 80 < Toast 90 < GlobalTooltip 120`）；
  - 新增 `AnimatedCollapse` 平滑手风琴折叠、`Toast` 轻量操作反馈、`AnimatedNumber` 用量主数值与指标平滑滚动、`MiddleTruncate` 路径/长 ID 中间截断与 `EmptyState` 统一空态组件，并为模态框、命令面板、悬浮卡片、提示气泡、开关与导航滑块补齐阻尼回弹与焦点可访问性打磨；
  - 设置页、同步与远程节点面板及会话筛选中的离散选项升级为 `SegmentedTabs` 与统一 `Input` / `Button` 控件，并补充脏状态提示与禁用原因说明。

## [3.3.1] - 2026-12-28

### 修复

- **Windows 端从托盘二次唤醒后主窗口关闭失效**：
  - 修复窗口隐藏到托盘后，通过桌面图标或开始菜单再次启动 `TokenPulse.exe` 时，跨进程直接 `ShowWindow` 导致底层窗口可见性缓存与 Win32 实际状态不同步、进而点击右上角 `×` 闪烁却无法隐藏到托盘的问题；
  - 单实例唤醒改为通过命名事件 `Local\TokenPulseActivate` 通知主进程在 Tauri 主线程统一恢复主窗口与 WebView2（并在移交前台焦点权限后再唤醒，避免破坏最大化状态）；
  - 在 `hide_to_tray` 与外部显形回调中补充 Win32 可见性兜底同步与单元测试覆盖。

### 优化与改进

- **离线字体内嵌与中文排版优化**：
  - 内嵌离线无衬线、等宽与常用汉字子集 `.woff2` 字体（覆盖 400 / 500 / 600 字重及 4,465 个常用中文字符与标点），无需外网即可在 Windows / Linux 上获得一致的中英文基线对齐与等宽数字显示；
  - 统一全站页面主标题 `.tp-page-h1` 字阶，清除 16px 以下小字号负字距与全大写宽字距标签，开启中文 `line-break: strict` 并在切换中英文时同步 `<html lang>`。
- **界面表面、间距与动效细节打磨**：
  - 移除活跃额度卡顶部径向色晕、主按钮/激活态彩色外发光阴影、状态点光环及浮层毛玻璃模糊，将多色会员等级胶囊收敛为三档低饱和仪表盘标签，并压低亮暗主题下高饱和柱图色；
  - 将桌面端标题栏、侧栏、底栏及选项行统一规整至 4px 基准网格，统一图标描边线宽并精简界面重复提示文案；
  - 将消耗进度条与加载进度条的 `width` 布局过渡替换为 GPU 合成层 `scaleX` 动画，移除按钮与导航轨悬停放大，并收敛全站缓动曲线至单一 `--ease-out`。

## [3.3.0] - 2026-12-25

### 新增功能

- **请求日志双速度展示与「速度显示」切换**：
  - 在 `/usage` 请求日志表中新增独立的 **「整体速度（含 TTFT）」** 列，与 **「生成速度（不含 TTFT）」** 并列展示，双行紧凑表头附 `HoverCard` 公式说明；请求详情弹窗同步并列展示双口径，性能趋势图副标题/空态写明「不含 TTFT」。
  - 在请求日志卡片右上角工具栏新增同风格 `28px` **`SingleSelect`「速度显示」切换**（`双速度` / `生成速度` / `整体速度`），支持 `localStorage` 持久化与动态列数同步；详情弹窗与 CSV 导出始终保留完整双口径。
  - 在 `format.ts` 新增 `computeRequestOverallSpeed` 纯函数与边界单测，在 `PerformanceTrendChart.tsx` 补齐 `ResizeObserver` `setWidth` 等值守卫。
- **Antigravity 独立 Swarm 会话标记**：
  - 后端产出独立 `session_origin = "swarm"` 与 `thread_source = "swarm"`（含 `File::take` 有界读、含 `dir_name` 与 `2 MiB` 上限的 `swarm_members_stamps`），并补齐 `SubOnly` 过滤与 `@kettu:` `parent_tool` 保留；
  - 前端新增 `IconSwarm` 与双主题高对比 `.tp-tag-swarm` 标签，覆盖会话列表、孤儿组、子项计数、详情头与子线程浮层。

### 优化与改进

- **热力图日期详情浮层零遮挡重构**：
  - 将 90 天活动热力图详情浮层改为 Portal 渲染（沿用 `bg-well`、`shadow-panel`、`z-[70]` 与 `scrollHoverGuard`），默认锚定在网格容器外侧上方 `8px`（顶部空间不足时自动翻至下方），通过 `useLayoutEffect` 实测尺寸水平 `clamp`，消除对相邻日期格子的遮挡；
  - 压缩为紧凑双行排版（完整保留 Token、请求数、费用、缓存命中率 4 项指标与 `.num` 对齐），补齐 `Escape` 关闭、`id` + `aria-describedby` 与活跃格子轮廓环。
- **全站悬停与默认原生 UI 清理**：
  - `GlobalTooltip` 新增轻量 `MutationObserver` 自动接管 React 动态回写的 `title`（根治额度页「展开变化趋势」等位置偶发弹出系统原生白底气泡），仅对无显式名称的纯图标控件合成 `aria-label` 并保留 `:focus-visible` 过滤；
  - `HoverCard` 跟踪 `pointerdown`/`click`（清理 `pointerup` 与 `pointercancel`）并扩展 `scrollHoverGuard` 位移阈值抑制机制，`onFocus` / `GlobalTooltip` `focusin` 严格过滤 `:focus-visible`，避免点击筛选按钮或列表重排后误弹浮层；
  - `styles.css` 统一隐藏 `type="search"` 原生蓝 `×` 清除按钮（消除会话目录双清除钮）与 `type="number"` 原生上下微调箭头并清理死 `input[type="date"]` CSS；`DesktopShell` 与 `SessionTocSidebar` 补齐 `focus-visible` 焦点环。
- **用量页稳定性与无障碍打磨**：
  - `useQuotaConsumption` 在未命中缓存时保留上一帧 `{ items, filteredByTools }`（仅 `boundary` 变化时清空），避免点击时段筛选时上方额度消耗区瞬时塌陷再回弹；`DesktopShell` 非 `fullHeight` 主滚动容器补 `scrollbar-gutter: stable` 消除滚动条显隐引发的横向跳动；
  - 对齐亮/暗主题 WCAG AA 对比度，修复 `qconfig`/`sum` `@container` 亚像素断档与 `QuotaPage` `fillerSpan=6` 截断、`QuotaLinearMeter` `2px` 虚线轨、`SyncSettingsPanel` 后台轮询门控、`KimiAndBridgePanel` 报错显露、`TrendAreaChart` `ResizeObserver` 等值守卫与 `routing.ts` 倒置区间规范化。

### 修复

- **远端对端会话下钻与查询一致性**：修复 `/sessions` 远端对端会话下钻到 `/usage` 时汇总归零及明细未按会话过滤的问题；修复 `24h` 滚动范围趋势首小时截断、自定义区间边界处理及 `display_alias_for` 回退。
- **额度与计价边界修复**：对齐 `quotaTrend.ts` 与后端 `estimator.rs`（含 `bucket:3p_` 窗口归因与 `NaN`/负值过滤），修复 `partial_hub_refresh_preserves_only_matching_membership` 测试时间戳竞态，隔离 `agy-cli` 刷新并消除重复别名折叠，补齐 `modelIdentity.ts` `mythos` 与修饰词规范化。
- **安全边界、性能与发布链路加固**：
  - 移除 `remote_node.rs` 双重 12s 超时，修复 `remote_node.rs` 与 `extensions/health.rs` 伪回环前缀匹配并使用 `Url::query_pairs_mut()` 编码转发查询串；为 `usage.rs` 与 `QuotaPage.tsx` 补齐只读模式守卫；
  - `http_download.rs` 补充 OSC 转义剥离与 `curl --max-filesize`，`sync/transport.rs` 统一复用 `wrap_posix_sh`（解码失败或为空时以 `127` 失败关闭）；修复 `SessionDetailView` O(N²) 全量加载与 `SessionsPage` 侧栏高度；
  - 加固 `release.yml`（先创建 `--draft` 草稿、校验 `$TAG == "v$VERSION"`、资产与摘要齐全后再公开发布），更新 `ci.yml` 与相关文档，并新增 `docs/audit-2026-12-25.md` 全面审查报告。

## [3.2.1] - 2026-12-25

### 新增功能

- **Antigravity 子代理与 Swarm 工作会话层级关联（Parser V13）**：
  - 解析 `conversation_summaries.db` 中的 `parent_conversation_id`、`spawner_conversation_id` 与 `agent_name` 可选列，并读取同级 `brain/*/.system_generated/swarm/members.json` 补全 Swarm 成员从属关系与名称（跳过符号链接与超限文件，防止自引用循环）；
  - 当子代理或 Swarm 成员标题为空时自动回退显示 `agent_name` / 成员名，并在前端会话树中标记独立 `Swarm` 标签与分组计数（`N Swarm`）；升级 `PARSER_VERSION` 至 `13` 以自动重扫既有摘要库。
- **多阶段模型名称规范化与历史别名归并**：
  - 升级内置定价引擎为确定性多阶段规范化匹配（处理括号 effort、`[1m]` / `[200k]`、Vertex 修订、Bedrock/OpenRouter/供应方路由前缀及 `:free` / `-free` 免费路由隔离），引入 O(1) 规范索引、全串锚定正则与白名单修饰词剥离，并修复自定义价格子串误劫持问题；
  - 为 Gemini 4 全系补齐显式 `aliases` 与规范 `displays`（含不带 `4` 的 `gemini-carbon` / `gemini-argon`），收紧过宽匹配规则并防止 `qwen3-max` 等目录模型误剥 `-max`；查询聚合与跨端摘要同步自动按显式别名归并历史异写，无需迁移数据库。

### 修复

- **带外/节日额度重置识别（`resetsAt` 不变时回满）**：
  - 在后端 `same_reset_chain` 与前端 `isSameQuotaResetWindow` 中同步新增带外断崖回满检测（`(drop >= 15% && curr <= 1%)` / `(drop >= 30% && curr <= 10%)` / `(drop >= 50% && curr <= 20%)`），在 `resetsAt` 未变化时仍能正确切分新周期并保留前后两段消耗累加，消除后续用量被旧高点吞掉为 `0%` 的问题；同时保留预扣小幅抖动防抖与非归零部分退款同周期容错。

## [3.2.0] - 2026-12-24

### 新增功能

- **Kettu 沙盒智能体独立工具拆解（SQLite Schema V18）**：
  - 自动将 `~/.kettu/agents/<slug>/` 下的每个 Kettu 沙盒实例拆分为独立工具（`<tool>@kettu:<slug>`），完整贯穿用量概况、趋势图、会话中心、工具与数据源设置及跨设备摘要同步，优先显示 Kettu 配置中的自定义名称并支持跨设备透传；
  - 新增 SQLite V18 迁移，自动回填历史 `tool_instance` 并重建日汇总表，零历史数据丢失并兼容旧库只读模式。
- **官方额度消耗通用工具关联筛选**：
  - `/usage`「本区间官方额度消耗」接入当前已选工具联动筛选（`GET /api/quota/consumption?tools=...`），支持跨工具多上游供应方消耗关联（如 `omp`、`kimi-code`、`dsh` 及 Kettu 沙盒实例）与按设备隔离的沙盒账号绑定；
  - 卡片主进度条始终展示账号官方总消耗，筛选工具时附加「所选工具用量占比」并在 `HoverCard` 中展示各来源工具占比与 Token 明细。
- **会话详情全高分栏阅读工作台与跨工具子会话树**：
  - 重构会话详情视图为全高分栏阅读工作台，新增可持久化的阅读偏好、上下文占用分析与目录导航；
  - 会话列表支持嵌套展示父会话与跨工具子会话树，补齐层级分页与子会话缓存。
- **Kimi 现代月度额度解析与消耗卡片精简**：
  - 完整适配 Kimi `usages` 现代接口（`limit_5h` / `limit_month_total` / `limit_month_code`），移除已退役的旧 7 天/每周兜底与历史 `weekly` 残留窗口；
  - 额度页与消耗卡片正面仅保留 `5 小时` 与 `每月` 两行，将 `月度 · Code` 折叠至次要窗口及悬停详情中。

### 优化与改进

- **全站视觉与信息架构持续打磨**：
  - 拓展中心（MCP / Skills）调整为紧凑只读清单与清晰默认态；优化用量页与额度页余额卡片等高对齐及多档容器响应式布局；
  - 设置页将「关于与更新」内嵌至「通用与外观」页面下方（精简左侧导航为 5 项并兼容 `/settings?section=about` 旧链接）；
  - 设置页「多设备与远程」将每台远程设备拆分为独立顶层卡片（双表面无嵌套），彻底区分各设备条目与内部状态行。

### 修复

- **Kettu 多账号 Antigravity 额度修复**：持久化沙盒探测通道防止实时 IDE Hub 将未命中的沙盒账号误判为历史切换状态，隔离无邮箱 Keyring 沙盒回退键碰撞，并修复离线缓存刷新与多账号退避逻辑。
- **核心存储、服务端与采集引擎稳定性修复**：修复模型计价遮蔽、流式增量去重、SQLite 耗时汇总与冲突处理、SSH 隧道死锁、文件监听退避、含多冒号设备键的 `hiddenTools` 拆分，以及前端图表索引、跨工具切换闪烁与无障碍交互问题。
- **桌面端安装与发布链路加固**：修复 Windows NSIS 安装器自杀进程隐患与桌面单实例窗口唤醒问题，加固发布工作流校验。

## [3.1.0] - 2026-12-21

### 新增功能

- **官方额度账本 v2 与统一新鲜度投影**：
  - 建立 `ProviderRegistry` 统一账号键语法、采集器接口 `QuotaCollector` 与 `observation_lanes` v2 架构，采用按字段合并的纯投影与进程内退避机制；强制执行 SQLite `user_version` 迁移与单调数据修订号，分离传输来源与观测来源并保留对端缓存与命名账号同步；
  - 新增 **Oh My Pi 多账号额度读取与合并**、**ZCode 套餐余额与月度/一次性窗口跨设备共享**（含窗口金额明细）、**DeepSeek API 余额卡片**（读取 `dsh` 存储的 API Key），以及 **按提供商独立「额度显示」开关**（关闭后仅隐藏卡片，不影响后台采样与跨端共享）。
- **多账号并存与 Kettu 沙盒智能体适配**：
  - **Codex / Kimi Code / DeepSeek（dsh）** 支持多账户并存：完整读取全部有效凭证并按规范账号键去重，分别展示独立额度卡片与消耗统计；
  - 自动发现 **Kettu 沙盒区 Antigravity CLI 守护文件**（`cli_*.json` 与 `subclientType`）及沙盒多开实例，补齐用量与官方额度采集（`agy CLI` 兜底按多账号独立退避）。
- **用量趋势图新增 `Tok/s` / `首字` / `缓存` 性能视图**：
  - 将 `Token | 费用` 趋势切换扩展为 `Token | 费用 | Tok/s | 首字 | 缓存`，新增独立性能趋势图与后端 `perfTrend` 自适应高分辨率时间分桶（`10m / 15m / 30m / 1h / 2h / 6h / 12h / 1d`，按有效采样跨度裁剪，上限 96 桶）；
  - 支持 `加权均值 | P50 | P95` 切换（首字默认 `P50`）、单系列 `P25–P75` 分布带、实心采样点、空缺虚线桥接与参考基线；缓存命中率视图支持 `自适应轴 | 0–100%` 坐标切换与 `读取 / 写入 / 未命中` 构成柱叠加；自动隐藏无有效数据的空系列。
- **桌面端「开机自启动」设置开关**：在「设置 → 外观与启动」新增开机自启动 `Switch`（仅桌面端显示），与系统托盘菜单通过 Tauri IPC 与事件保持双向实时同步。
- **内置价目表补齐别名**：支持不带 `4` 版本号的 `gemini-hydrogen` / `gemini-neon` 模型别名定价匹配。

### 优化与改进

- **生成速度（`tok/s`）过滤口径优化（SQLite V15 / V16 迁移）**：统一前后端输出速度有效样本规则为 `output >= 100 tok`、`gen_ms >= 250ms` 且 `speed <= 1,000 tok/s`，移除误杀长上下文思考请求的 `TTFT <= 80%` 截断并自动重建 `usage_daily_rollups` 汇总表，显著提升有效覆盖率同时继续剔除短输出与缓存尖峰。
- **额度页布局与交互优化**：
  - 「未就绪的额度来源」默认折叠为单行摘要栏（保留提供商图标预览与展开/收起切换）；
  - 「额度显示」与「omp 额度」切换为响应式多列网格布局（无嵌套卡片、细分隔线），提升高分辨率屏幕利用率。
- **更新公告 Markdown 渲染升级**：关于页与更新弹窗接入 `SafeMarkdown` 安全渲染，新增多级缩进列表、Markdown 表格与分隔线支持，保留纯 React 无 HTML 注入边界。

### 修复

- 修复 Antigravity 额度消耗卡片在窄屏容器下同时出现 `+1` 与 `+2` 设备芯片的响应式样式覆盖问题。
- 修复用量页请求日志翻页时自动跳滚页面、以及顶部同步按钮路由不匹配的问题。
- 修复额度页月度窗口在「即将重置」时间线中缺少名称显示、以及旧版本死代码与冗余封装。
- **Windows 安装包与更新链路去 PowerShell 加固**：为 `tokenpulse-cli.exe` 与 NSIS 安装包补齐 PE 版本与图标资源，移除安装器与本地自更新链路中的动态 `.ps1`、`ExecutionPolicy Bypass` 及 `WindowStyle Hidden` 调用，改用原生 `winreg` + `WM_SETTINGCHANGE` 维护用户 `PATH`、直接拉起安装包完成静默升级并切换为 `zlib` 压缩，显著降低安全软件启发式误报。

## [3.0.1] - 2026-12-17

### 优化与改进

- **自定义时间选择器交互升级**：
  - 将「14 天」与「全部」时间预设移至用量页顶部外部筛选栏（`今天 | 24h | 7 天 | 14 天 | 30 天 | 全部`），自定义时间卡片内不再重复展示预设条；
  - 将起止日期与时间拆分为独立可点高亮区域：点击日期或日历图标切换至交互式日历并定位对应月份，点击时间或时钟图标切换至小时（`00–23`）与分钟（`00–59`）双列滚动时间选择器（支持自动居中、今日未来时刻限制及 `00:00 / 12:00 / 23:59 / 此刻` 快捷点选，同时保留键盘直接输入）。
- **用量页吸顶筛选栏 4 档容器自适应优化**：按 `1280px / 1060px / 860px` 严格互斥容器断点分层收拢「更多筛选」、紧凑图标按钮与窄屏预设下拉选择，确保桌面及平板常见宽度下始终保持紧凑单行。

### 修复

- **修复点击用量趋势图自动跳滚至底部请求日志**：移除 `InsightTables` 对 `focusLogsSignal` 与 `tab` 的强制 `scrollIntoView`，点击趋势图改为原地生效时段/单日筛选并在顶部筛选栏展示可一键清除的「时段」胶囊；同时修复切换明细表标签回「请求日志」时误触发滚动的问题，保留跨页下钻与 `Ctrl+K` 显式跳转时的平滑滚动。
- **修复点击自定义时间卡片内日历/时钟图标或空白处导致弹窗误关闭**：在 `useDropdownMenu` 中忽略祖先容器（`<main tabIndex={-1}>`）的回退 `focusin` 事件，并为 `RangePicker` 弹窗补齐 `tabIndex={-1}` 与 `<label>` 聚焦绑定，同步消除全站下拉/弹窗的同类误关闭隐患。

## [3.0.0] - 2026-12-17

**TokenPulse 3.0.0** 是全新 **Rust 2024 + Tauri v2 + React 19 + SQLite WAL** 统一架构的首个正式大版本，全面取代早期无桌面端的旧版 Node.js CLI/Web 架构，并完成了全站信息架构重构、独立额度账本与身份体系重建、跨设备零门槛联动以及全链路性能与工程规范收敛。

### 新版架构相对于旧版（无桌面端架构）的核心变化与改进

| 维度 | 旧版架构（无桌面端 Node.js Web/CLI） | 新版 3.0.0 架构（Rust 2024 + Tauri v2 + SQLite WAL） |
| --- | --- | --- |
| **运行形态与桌面体验** | 仅支持终端启动本地 Web 服务并在浏览器访问，依赖本机 Node.js 运行时，无原生托盘、窗口记忆与单实例保护 | 提供原生桌面端（Tauri v2，自定义无边框标题栏、可折叠侧边栏、系统托盘、窗口状态记忆、全局单实例唤醒与快捷键）与零 GUI 依赖的无头 CLI/Web 服务，共享同一套单进程 Rust 核心引擎，彻底告别运行时环境依赖 |
| **存储与查询引擎** | 基于文件扫描缓存与内存聚合，冷启动和翻页成本高，缺乏严格事务边界与增量汇总表 | 全新分层 Rust 工作区（`dm-core` ← `dm-collect` / `dm-store` ← `dm-server` ← `{dm-cli, src-tauri}`），采用独立 `usage.sqlite3`（WAL + V1–V14 事务迁移 + 按日/TTFT/速度预汇总）与 `quota.sqlite3` 双账本，页缓存收敛至 `16 MiB`、读连接池上限 `2`，CTE 先分页后批量计价使会话列表查询提速超过 18 倍 |
| **资源占用与包体体积** | 依赖外部 Node.js 进程及庞大 `node_modules`，常驻内存偏高，缺乏统一安装包与自更新机制 | 无头服务常驻内存降至约 `8–20 MB`，桌面端启用 Thin LTO + 符号裁剪，Windows 安装包仅约 `7 MB`；提供 Windows `setup.exe` 与 Linux `.AppImage` / `.deb`（桌面+无头）/ `.rpm` / `.tar.gz` 全平台安装包，并内置基于 `SHA256SUMS.txt` 校验的一键软件内更新 |
| **官方额度与多账号体系** | 依赖零散 JSON 文件与字符串启发式合并，切号、跨设备同账号或凭据升级易产生重复卡片与串号 | 重建类型化身份门禁（`AccountIdentity` / `ProbeOutcome`）、独立 `quota.sqlite3`（账号、探测通道、采样与 `quota_aliases` 别名表）与统一 `ResolvedSampleIndex`，精准区分同工具多账号（如本机 Pro 与 WSL Ultra）、自动合并跨端同账号与升级前历史样本，支持 Codex 重置卡数量、历史切换账号留存与分级不可用诊断 |
| **前端信息架构与交互体验** | 旧版「总览 / 洞察」双页功能重叠，切换筛选易出现页面闪白与卡片拉伸，缺少系统级设计规范与组件统一 | 合并升级为 **「用量 / 额度 / 会话 / 扩展中心 / 设置」五大工作台页面**；落地严格两级表面体系、语义化双主题令牌与严格互斥的 CSS 容器查询（覆盖 `390px–1920px`）；实现筛选快照保持与平滑动效、90 天热力图全页单日联动、按需懒加载路由（首屏 JS 体积下降近 60%）与全站自定义无障碍控件 |
| **多设备与 WSL2 协作** | 主要依赖共享目录同步静态文件，实时性弱、跨端会话与远端配置能力受限，部署需手动登录操作 | 新增 `RemoteNode` 直连与内置加密 SSH 隧道（支持免 `sudo` 一键部署 Linux/WSL2、远端 Windows 轻量无头部署、带口令私钥与 `~/.ssh/config` 识别）、端到端加密工作区路径同步、跨端只读会话预览、远端额度配置代理与一键同步升级远端服务 |
| **数据迁移与平滑兼容** | 旧数据目录 `~/.doramonitor-rewrite/` | 首次启动自动识别并平滑迁移历史数据目录至 `~/.tokenpulse/`，保留完整历史用量与配置；仅保留只读兼容模式保护旧版账本 |

### 本版本重点新增与优化

#### 用量工作台（`/usage`）与设计体系升级
- **「总览」与「洞察」合并为统一「用量」页**：整合为「吸顶筛选栏 → 用量概况 + 90 天活动热力图 → 本区间官方额度消耗 → 趋势图 → 四联明细表（请求日志 / 模型 / 工具 / 按天）→ 工作区切片与高频工具调用」，彻底消除双页割裂与重复信息。
- **用量概况双栏贡献榜（各工具 + 各模型）**：在概况区下半部并排呈现 **「各工具贡献」** 与 **「各模型贡献」**（默认各 Top 5，可展开），每行提供紧凑 `48px` 比例条、**占比**、**缓存命中** 与 **Token** 五列对齐（宽/窄屏独立 `contrib` 容器查询自适应），悬停 `HoverCard` 查看费用、请求、会话数与模型 ID，点击行直接单选筛选工具或模型。
- **90 天活动热力图全页单日联动**：热力图切换为统一品牌蓝阶并加入低分布退化保护；点击任意日期格子后将单日条件纳入主查询范围，**同步联动概况 KPI、工具/模型贡献、额度消耗、24 小时趋势图、四联明细表与工作区切片**，顶部筛选栏亮起可一键退出的「单日 MM-DD」胶囊，热力图自身保持近 90 天视图并高亮当前选中格。
- **筛选无闪动快照架构与顺滑动效**：引入 `requestedScope` / `displayedScope` 快照保持、`commitAux` 批量提交与 150ms 延迟顶边细进度条；新增 `scrollHoverGuard` 滚动期防误触守卫、移除滚动容器高开销 `backdrop-blur`、`SegmentedTabs` 滑块过渡、趋势图 rAF 几何插值以及热力图专属轻量接口 `GET /api/usage/query?view=daily`。
- **TTFT 首字延迟全链路统计与模型/工具矢量图标升级**：SQLite **V12** 迁移引入按日 TTFT 预汇总并在工具/模型明细表新增平均 TTFT 列；全面切换纯透明矢量 SVG 品牌图标（修复 `/models/*` 静态资源路由使 Gemini 四色星形图标正常加载，补齐智谱 GLM 与 Qwen 官方矢量图标，Kimi 双色图标与 `ProviderMark` 统一视觉留白）。

#### 官方额度架构重构与交互升级（`/quota`）
- **三阶段底层架构重建**：落地 `AccountIdentity` / `ProbeOutcome` 入库门禁、独立 `quota.sqlite3`（账号、探测通道状态机、采样与 `quota_aliases` 别名表）及统一 `ResolvedSampleIndex`，彻底淘汰基于字符串启发式的合并逻辑与不稳定的容量测算功能（已完整归档下线）。
- **Kimi 身份别名合并与孤儿残余桶门控**：Kimi 通过 `/me` 或 JWT 解析出规范 `user_id` 后自动将旧 API Key / OAuth 回退指纹写入 `quota_aliases`，读取历史样本时无缝折叠，消除「7 天」视角分裂出未知 Kimi Code 卡片；消费统计对无账号卡兜底且区间内无有效消耗的历史孤立桶（如旧 `antigravity:cli:` 单样本桶）实施活跃性门控，彻底消除空白幽灵卡。
- **额度页全新布局与多维度能力**：全设备直呈并自动合并跨端同账号卡片（右上角 `DeviceChipList` 标注 `本机 / wsl` 等来源）；采用基于 `ResizeObserver` 的 `2 / 4 / 6 / 8` 单位等高贪心网格与右侧吸顶「即将重置」时间线；Antigravity 3p（Claude）窗口按家族统一折叠，未上报窗口明确渲染虚线轨「暂未上报」槽位；支持 **Codex 重置卡数量与 7 天内过期提示**、**历史切换账号留存与隐藏/移除** 以及 **分级不可用原因诊断**。

#### 会话中心（`/sessions`）、扩展中心与设置重构
- **桌面宿主归档态同步与内部噪声过滤**：SQLite **V14** 迁移为 `session_links` 增加 `archived` 列，同步读取桌面宿主 `archived` / `archivedAt` 并按 `native.archived OR link.archived` 参与列表筛选与状态展示；筛选「已归档」或搜索时自动展开匹配的工作区分组与父会话子线程；Antigravity 摘要解析自动跳过无标题且无有效时间戳的内部报告空壳目录。
- **多端会话刷新防闪烁与单位统一**：已有快照的热刷新与筛选切换缓冲全部设备响应待齐后原子替换（慢端 1.8 秒兜底），消除多端渐进返回导致的列表跳动；会话列表与工作区分组用量单位统一为 `Token`。
- **六分区设置页与全站无障碍控件统一**：设置页重构为统一居中布局与标准 `SettingsCard` / `SettingRow` / `Input` / `Modal` 原语；全站采用自定义语义控件与双主题令牌，补齐键盘下钻、焦点环、`prefers-reduced-motion` / `prefers-contrast` 媒体查询降级。

#### 性能、计价、安全与开发者文档体系
- **内置价目表新增 `gpt-6.3-astra`**，完善标准档与 `> 272K` 长上下文分段定价。
- **全链路性能与内存优化**：SQLite 页缓存收紧至 `16 MiB`、读连接池上限 `2`、CTE 先分页后计价；前端路由 `React.lazy` 分包；后端 `Arc` 零拷贝共享缓存、`OnceLock` 复用 HTTP 连接池与 `buffer_unordered(3)` 受控并发；`dm-collect` 共享只读 SQLite 快照封装与 `16 MiB` 单行防 OOM 守卫。
- **端到端加密与安全加固**：`RemoteNode` 自动使用共享节点 Token 通过 `scrypt + AES-256-GCM` 加密同步远端工作区路径；全仓清理含密结构体 `Debug` 输出与前端内存密文、修复 UTF-8 切片边界、补齐 Windows `CREATE_NO_WINDOW` / `CancelIoEx` 与 `SHA256SUMS.txt` 校验、加固 CC Switch 桥接幂等与并发安全。
- **完整开发者文档与前端设计系统规范**：新建 [docs/frontend-design-system.md](docs/frontend-design-system.md)，全面重写并校对全仓开发者文档（架构、API、工具采集、会话、同步、部署、发布与工程规范）。

### 修复汇总

- 修复额度页 `useQuotaRequest` 无限请求循环、Antigravity 窗口解析边界、Kimi 跨账号误合并、仅设 `from` 时区间偏差与已禁用对端残留缓存。
- 修复加密远端摘要每 15 秒重复重写磁盘（`Summary::content_hash()` 排除随机密文）。
- 修复主查询报错时 `UsagePage` 辅助提交队列未清空、静态 `/models/*` 资源 `404`、热力图点击未联动主视图及多端会话列表刷新闪烁。
- 修复 `SafeMarkdown` 代码围栏解析边界、路由 `decodeURIComponent` 异常、`peerDevice` 深链丢失与 Linux/Windows 软件内更新多项边界问题。

## [2.8.20] - 2026-12-14

### 新增与优化

- **工具与模型子页面新增「速度」列（可排序）**：在洞察页「工具」与「模型」子表新增可排序的加权平均输出速度（`tok/s`），同步展示于模型详情弹窗；仅统计具备有效生成耗时（优先 `duration_ms`，否则 `latency_ms - first_token_ms`）的请求并自动剔除 `> 10,000 tok/s` 缓冲突刺，无耗时记录不计入分子避免虚高；SQLite V9 迁移自动回填历史按日汇总，多设备摘要同步向后兼容透传速度统计。
- **请求明细新增「思考强度」标注（同一模型自动归并）**：采集器自动提取 Antigravity、Codex（`turn_context.payload.effort`）、OMP/Pi（`thinking_level_change`）、Claude Code、Kimi Code 与 dsh 的思考/推理强度（`xhigh` / `max` / `high` / `medium` / `low` / `minimal` / `thinking`），在「请求日志」模型旁以语义徽标直观展示并同步写入请求详情弹窗与 CSV 导出；模型维度聚合严格剥离强度后缀，确保不同思考强度的同一模型始终合并为同一个模型。
- **设置页重构为「CC Switch 桥接」**：移除「Kimi Code `config.toml` 代管」面板，将 `models.dev` 目录刷新按钮并入「模型定价」目录检索旁；重新设计 CC Switch 桥接页面，提供 4 项核心指标卡片、最近同步时间与报错诊断、按设备桥接明细、预设同步间隔下拉以及折叠式维护与重置区。

### 修复

- **修复 CC Switch 桥接多项写入与口径缺陷**：
  - 修复 `proxy_request_logs.latency_ms` 在 `cc-switch.db` 中为 `NOT NULL` 无默认值导致无延迟记录（如 Kimi/ZCode）触发事务回滚的问题；
  - 将 `total_cost_usd` 及 4 项分项费用统一写入非科学计数法十进制文本（`TEXT`），避免高精度小数解析失败；
  - 显式写入 `input_token_semantics = 2`（非缓存净输入），与 CC Switch 原生记录统计口径完全一致；
  - 近 7 天远程设备请求改按单笔明细（含真实时间戳、延迟、TTFT 与会话 ID）写入，更早历史按日补齐，`provider_id` 统一为 `设备 · 工具名`；开启「同时桥接本机」时严格隔离远端设备避免重复；
  - 为全部桥接 SQLite 连接补齐 `busy_timeout(5s)`，并将后台定时同步结果与错误信息持久化至本地 sidecar 账本。

## [2.8.19] - 2026-12-14

### 新增与优化

- **远程设备独立连接开关**：在「设置 → 多设备与远程」每台设备卡片右侧新增独立 `Switch` 开关（配置字段 `enabled`，旧配置默认开启）。关闭后立即终止后台 SSH 隧道并停止摘要与额度轮询，无需移除设备；重新打开后即时恢复连接与同步。
- **远程连接最大自动重试熔断与手动重连**：SSH 隧道与摘要同步统一设置最多连续自动重试 `5` 次（指数退避）；超过上限后自动停止后台重连，卡片清晰标示「暂时无法连接（已停止重试）」并提供 **「重试连接」** 按钮（`POST /api/remote-node/peer/{device}/retry`）一键复位重连。
- **支持自定义远程同步间隔**：在「已连接的远程设备」顶部新增 `远程同步间隔` 下拉选择（10 秒 / 15 秒 / 30 秒 / 1 分钟 / 3 分钟 / 5 分钟 / 10 分钟，支持 5–3600 秒，修改后立即热生效无需重启）。
- **统一远程设备卡片排版**：固定桌面端左右双列对齐与地址超宽省略提示，解决较长主机名或转发地址把操作按钮挤换行导致卡片高度与样式不统一的问题。

### 修复

- **修复远端 Windows 一键升级经 PowerShell `stdin` 传包阻塞超时**：改用 OpenSSH 原生 `scp`（SFTP 原始二进制传输）零拷贝直传已校验的 `TokenPulse-<ver>-x64-setup.exe` 至远端用户目录，再由无 `stdin` 的 PowerShell 脚本完成远端二次 SHA-256 核验与 `/S /D=<原安装目录>` 静默升级，彻底解决 180 秒超时问题并大幅提升传输速度。

## [2.8.18] - 2026-12-14

### 新增与优化

- **支持远端 Windows 设备经 SSH 一键静默安装与一键升级**：在「设置 → 多设备连接」中点击 Windows 设备的「更新远端」或首次连接未安装/旧版本 Windows 主机时，本机自动下载并强制校验 `SHA256SUMS.txt` 后，经 SSH 原始二进制管道直传 `TokenPulse-<ver>-x64-setup.exe`，远端二次核验 SHA-256 并以 `/S /D=<原安装目录>` 免管理员权限静默替换 `TokenPulse.exe` 与 `tokenpulse-cli.exe`（不弹出 WebView2 桌面窗口），随后保留原配对令牌并仅在后台拉起约 20 MB 内存的轻量无头 `tokenpulse-cli.exe`。

### 修复

- **修复洞察页与额度趋势页「累计消耗」因服务端预扣回退抖动被重复累加**：将同重置周期内的逐点正增量累加改为「按重置周期分段取净增量 `max(seg_end - seg_start, 0)`」，彻底消除 Antigravity 等服务端短暂预扣又回退（如 `31.3% → 32.0% → 31.3%`）造成的虚高统计；同步优化前端趋势曲线的重置判定逻辑。
- **修复远程 Windows SSH 断开后轻量无头服务被 OpenSSH Job Object 终止导致探活超时**：改用 WMI `Win32_Process.Create`（`ShowWindow = 0` 隐藏窗口，由 `WmiPrvSE` 拉起彻底脱离 SSH Job Object、兼容含空格路径且不受笔记本电池模式限制）作为首选启动方式，并以带电池允许标志的 `Register-ScheduledTask` 作为次选兜底；同时补齐 `/api/remote/health` 轮询所需的 `X-Dora-Session-Token` 鉴权头、超时明确报错返回以及 `$ProgressPreference = 'SilentlyContinue'` 屏蔽 CLIXML 噪音。
- **修复 Linux 远端包 404 回退至最新已发布版本时的本机缓存文件名错配**：下载回退版本时严格按实际目标版本号 `target_ver` 落盘缓存，避免污染当前版本缓存。

## [2.8.17] - 2026-12-14

### 新增与优化

- **支持带口令（Passphrase）的加密 SSH 私钥登录与专用免密密钥自动授权**：适配禁用密码登录的远程服务器，在「SSH 密钥登录」中新增可选私钥口令输入，通过临时 `SSH_ASKPASS` 环境变量单次解锁认证（绝不落盘、绝不保存），并可自动生成/写入独立的无口令专用密钥 `~/.ssh/tokenpulse_ed25519` 到远端 `authorized_keys`（绝不改动原有加密私钥），支持「仅配置专用免密密钥」与后续隧道/一键升级全自动免密。
- **自动识别本机 `~/.ssh/config` 主机并一键填充**：新增 `GET /api/ssh/config-hosts`，解析 `~/.ssh/config` 及 `Include` 子配置（支持通配符、`Host *` 合并、`%h`/`%r`/`%p`/`~/` 展开、`ProxyJump`/`ProxyCommand` 识别与纯 Rust 私钥加密检测），在「添加远程设备 → SSH 一键部署」中以统一自定义下拉菜单直接选择回填。
- **支持 SSH 连接远程 Windows 设备与轻量无头 `tokenpulse-cli` 托管**：探测到远端为 Windows OpenSSH（PowerShell / cmd）时自动切换 PowerShell `-EncodedCommand` 分支；远端已有运行中实例时直接热启用只读节点（零重启），未运行时仅在后台启动纯 Rust 无 WebView2 的轻量无头 `tokenpulse-cli.exe`（约 15–25 MB 内存，自动脱离 SSH Job Object），并支持直连与内置 SSH 隧道配对；桌面端 `TokenPulse.exe` 启动时自动平滑接管后台无头进程，零锁冲突。
- **全站清除原生 OS 表单控件并沉淀工程规范**：将剩余全部 5 处原生 `<select>` 与 3 处原生复选框统一替换为 `SingleSelect` 与 `Switch`；新增全项目深度审查规范文档 [docs/engineering-spec.md](docs/engineering-spec.md) 与根目录 `AGENTS.md`，并同步修正中英文 `README` 与文档内容。

### 修复

- **修复深色模式下会员等级徽章样式失效**：主题切换器同步维护 `.dark` 与 `.light` 类名，修复额度页 16 处深色会员徽章文字对比度问题。
- **修复启动期侧边栏远端更新角标恒为 0**：修正 `App.tsx` 读取后端 `outdatedPeerCount` / `updateAvailable` 字段，并改为仅在打开更新弹窗时挂载状态轮询且补齐无障碍属性与 `Escape` 关闭。
- **修复洞察页「官方额度消耗」漏算远端设备样本**：合并已同步远端设备的额度样本与用量记录，与额度页等效容量测算口径保持一致。
- **修复并发阻塞、安全与跨平台细节**：拆分 `QuotaService` 网络拉取锁与只读缓存锁；为含密码/口令/API Key 的结构体改用手写脱敏 `Debug`；对转发远端额度查询参数做 percent-encode；为 `POST /api/extensions/mcp/health` 补齐只读模式守卫；修复 `ensure_within_root` 祖先回溯；为 `extensions/health.rs` `taskkill` 补 `CREATE_NO_WINDOW`；为 CC Switch SQLite 连接补 `busy_timeout(5s)` 与 WAL；消除 WSL 重启 `pkill -f` 自杀风险、生产 `.unwrap()`、不安全切片与外部报错 ANSI 转义码透传；前端与打包脚本统一改由 `Cargo.toml` / Vite 单一版本源注入，消除过时硬编码版本漂移。

## [2.8.16] - 2026-12-14

### 新增与优化

- **请求日志新到达记录前台凸显动效**：洞察页「请求日志」第 1 页收到本机或 WSL / 远端新请求时，自动以暖橙浅底色与左侧亮条凸显并在 4.5 秒内平滑淡出恢复常规行样式；采用「后台暂存、前台触发」机制，窗口最小化/失焦或处于其他页面期间到达的新请求不会空耗动画，切回 TokenPulse 前台并进入「洞察 → 请求日志」瞬间即刻高亮呈现。
- **显著提升 WSL / 远端设备同步实时性**：Linux/WSL 端轮询增量扫描周期由 `30s` 缩短至 `10s`，跨端摘要自动轮询周期由 `60s` 缩短至 `15s`；远端节点 `/api/remote/summary` 新增 `?refresh=1` 即时刷新支持，点击「立即同步」可触发本机与远端毫秒级增量扫盘并立刻回传最新请求。
- **Windows 安装包覆盖升级四层加固**：升级 NSIS 安装脚本停止与解锁流程，通过 `$PLUGINSDIR` 独立脚本与绝对系统路径调用，先清理归属于 `TokenPulse.exe` 的子 `ssh.exe` 隧道进程再优雅关闭并强制兜底；增加文件锁定重命名兜底（`rename-on-lock` + `Delete /REBOOTOK`），彻底消除覆盖安装时偶发「无法打开要写入的文件」弹窗。

### 修复

- **修复 Orca 新建 Antigravity Chat 会话目录运行期漏采**：将 `~/.orca/agy-sessions` 改为动态容器目录持续监听与展开，运行期间 Orca 新创建的 `agy-sessions/<hash>/conversations/*.db` 无需重启 TokenPulse 即可自动发现采集。
- **修复洞察页点击「立即同步」报错 `sync_disabled`**：按钮改为优先调用多设备直连同步接口 `/api/remote-node/sync-summaries` 并联动刷新当前图表与请求日志表格，仅在未配对直连节点时回退旧文件同步。

## [2.8.15] - 2026-12-14

### 新增与优化

- **额度卡片账户会员等级识别与分体系彩色徽章**：
  - **Antigravity**：基于 `GetUserStatus` 的 `userTier.id` 与 `userTier.name` 精准区分 **`Google AI Ultra 5x`**（`g1-ultra-lite-tier`）、**`Google AI Ultra 20x`**（`g1-ultra-tier`）、**`Google AI Pro · Trial`**、**`Google AI Pro`** 与基础档；
  - **Codex (OpenAI)**：同时兼容 OAuth 与离线会话记录，并从 `~/.codex/auth.json` 的 `id_token` 中解析并区分 **`Pro 5x`**（`prolite`）、**`Pro 20x`**（`pro` / `pro_20x`）、**`Plus`**、**`Go`**、**`Team`**、**`Edu`**、**`Enterprise`** 与 **`Free`**；
  - **Kimi Code**：并行请求 `/coding/v1/me`（带 6 小时缓存）获取官方会员等级名称（如 **`Allegretto`**、**`Moderato`**、**`Allegro`**、**`Vivace`** 等），按各工具自身会员体系渲染不同配色徽章。
- **Kimi API 密钥与 OAuth 跨方式同账号合并**：通过 `/coding/v1/me` 统一提取账号 `user_id`，本机使用 API 密钥而 WSL / 远端使用 OAuth 登录同一账号时，自动生成一致的脱敏 `accountKey` 并完成跨端同账号合并与折叠。
- **支持远程配置已配对设备的额度选项**：
  - 远端节点新增严格白名单化、受常量时间 HMAC 令牌校验的 `GET/POST /api/remote/quota/config`（其余接口仍严格只读 `405`），并在本机提供 `/api/remote-node/peer/{device}/quota/config` 代理；
  - 额度页「额度配置」新增设备切换栏（`本机` / `wsl` / 其他远端设备），可直接远程修改各设备的 **Codex OAuth**、**agy CLI 兜底开关** 与 **Kimi 默认/命名 API 密钥**。
- **Antigravity IDE / CLI 多账号区分与实验性 `agy CLI` 兜底开关**：
  - 同时探测 `~/.gemini/antigravity/daemon` 与 `~/.gemini/antigravity-cli/daemon` 下所有存活守护进程：同账号自动合并，不同账号自动拆分为 **`Antigravity`** 与 **`Antigravity CLI`** 独立卡片与独立缓存；
  - 新增默认关闭的「允许通过 agy CLI 兜底查询 Antigravity 额度（实验性）」开关，仅在本机无存活守护进程时启用，内置串行互斥、15 分钟冷却与独立 `antigravity:cli` 缓存键。
- **洞察页官方额度消耗增加设备来源与同账号标识**：聚合本机与已配对远端设备，卡片右上角直接标注 **`本机`**、**`wsl`** 或 **`同账号 · 本机 / wsl`**。

### 修复

- **修复洞察页重复显示 Antigravity（及潜在 Codex / Kimi）额度卡片**：在洞察消耗聚合中规范映射历史 `antigravity:default`、`openai:default` 与 `kimi:default*` 采样键，彻底消除重复卡片并防止多账号场景串号。
- **补充旧版 Kimi CLI 凭据目录兜底**：在 `.kimi-code` 未找到凭据时自动检查同级 `.kimi/credentials/kimi-code.json`。
- **修复 Linux / macOS GitHub CI 的 Clippy 严格告警**：为 `watcher.rs`（非 Windows 零大小 `DirWatch`）与 `remote_provision.rs`（非 Windows `run_wsl_sh` 桩函数）补齐精确 `#[allow(...)]` 注解。

## [2.8.14] - 2026-12-14

### 新增与优化

- **三工具跨设备同账号识别与默认折叠**：
  - Kimi Code 改为从 OAuth JWT 提取稳定的 `user_id` / `sub` 生成脱敏 `accountKey`（替代本地目录哈希）；Antigravity 改为从 `GetUserStatus` 的 `userStatus.email` 生成脱敏哈希标识（与 OpenAI `account_id` 保持一致），并无缝兼容保留历史 `antigravity:default` 与 `kimi:default:*` 采样曲线与校准区间；
  - 多设备登录同一官方账号时，额度页默认自动合并为主卡（优先展示实时有效的设备并标注 `同账号 · 本机 / wsl`），其余重复/过期副卡自动收起至底部可展开栏。
- **额度卡片时效与有效性标识**：每张额度卡片新增 `实时有效`、`缓存旧值 · 待刷新`、`历史快照`、`部分窗口已过期`、`已失效 · 历史缓存` 状态徽标与原因说明条；简略不可用卡片细分 `凭证过期` / `未运行` / `未配置`，不再笼统显示「未配置」。
- **额度页布局精简与测算去重**：
  - 「额度变化记录」与「测算结算历史」改为可折叠卡片且默认收起；
  - 「等效额度测算」重构为上层 3 格共享核心指标（100% 窗口等效金额、置信度评级、有效校准区间）+ 下层 4 格缓存命中假设折算 Token，彻底消除重复列。
- **洞察页官方额度消耗按工具分组**：同一工具合并为一张卡片，卡片内固定同时展示 **5 小时** 与 **每周** 两个窗口的消耗进度与采样状态。
- **Kimi OAuth 刷新与缓存加固**：支持从 `config.toml` 读取 `oauth_host`（默认 `https://auth.kimi.com`，回退 `https://auth.kimi.ai`）与 `base_url`；增加进程内刷新互斥锁防并发撞车、`401` 自动强制刷新重试一次，并在 15 分钟凭证暂时失效时保留上次有效缓存快照。
- **GitHub Release 自动同步更新日志**：[.github/workflows/release.yml](.github/workflows/release.yml) 发布时自动从 `CHANGELOG.md` 提取对应版本正文并附上 `Full Changelog` 对比链接写入 Release 页面。

### 修复

- **修复桌面端点击外链无反应**：在 Tauri 窗口补充 `.on_new_window(...)`、新增 `open_external_url` 命令并接入桌面端全局外链点击拦截，Windows 改用 `rundll32.exe url.dll,FileProtocolHandler` 安全唤起系统默认浏览器。
- **修复 WSL / Linux 下 Antigravity 额度探测失败**：扩展守护进程文件扫描以同时兼容 `hub_<pid>.json` 与 `ls_<hash>.json`。

## [2.8.13] - 2026-12-13

### 修复与优化

- **总览与洞察改为区间精确去重会话数**：后端 `dm-store` / `sync` / `usage_query` 按当前查询区间（时间范围、设备、工具、工作区与模型）统计本机与已连接远端节点的去重会话个数并随 `summary` 返回，修复此前总览与洞察误用全时段历史本机会话数导致与区间用量严重不符的问题。
- **修复额度跨重置误计次与离线空白识别**：
  - 过滤空闲 `0%` 状态下滑动占位 `resetsAt`（如 Antigravity 5 小时窗）以及 ≤ 2 分钟服务端时间抖动，不再把空闲轮询误判为上百次重置；
  - 完善软件未运行/无采样/仅 1 个采样点以及区间起止与中间断档空白的识别（并修正「今天」上限钳位到当前时间），在洞察页清晰标注「无采样」「采样不足」「含离线空白」与悬停说明；激活态断档超过完整窗口周期（5h / 7d）时自动识别跨周期重置。
- **修复 SSH 部署与 WSL 升级前残留进程占端口导致 401**：在执行 `systemctl --user restart tokenpulse-web.service` 或后台重启前统一先停止残留的非 systemd `tokenpulse web` 进程，避免旧进程持续占用远端端口并返回 `invalid_remote_token`。

## [2.8.12] - 2026-12-13

### 新增与优化

- **设置二级菜单并入一级侧边栏**：将「通用与外观」「模型定价」「工具与数据源」「多设备与远程」「Kimi 与 CC Switch」「关于」收入左侧主导航「设置」下的可折叠二级菜单（非设置页默认收起、点选设置自动展开），移除设置页内双层侧边栏，并在启动时即同步远端待更新角标。
- **精简「通用与外观」与「关于」页面**：从「通用与外观」移除重复的检查更新区块，软件更新统一收口在「关于」页；大幅精简「关于」页为品牌与版本卡片、软件更新器及 3 行核心信息。
- **WSL 原生一键升级与升级进度跨页持久保持**：
  - 新增 `POST /api/remote-node/upgrade-wsl`，已配对的 WSL 节点直接通过 `wsl.exe` 原地升级并保留原有配置与令牌，不再弹出 SSH 重连表单，同时纳入「一键全部升级」队列；
  - 远端设备更新进度队列与软件自更新已发现版本信息支持跨页面切换恢复，切回后不丢失实时进度条。
- **Skills 项目级恢复、内置技能过滤与分组折叠展示**：
  - 恢复已授权工作区的项目级 Skills 扫描与按项目折叠展示，并同步支持远端节点只读返回项目级 MCP 与 Skills（项目卡片清晰标注设备来源）；
  - 移植内置/禁用插件过滤规则（排除 Agent 内置插件及 Codex `.system` 技能），升级 YAML frontmatter 解析以正确展开 `>`、`>-`、`|`、`|-` 多行描述；
  - 插件包、嵌套技能包与斜杠命令按 `groupName` 折叠归组，不再全部平铺。
- **会话页「按项目」全工作区聚合与多设备翻页优化**：后端 `/api/sessions` 单次上限提升至 `2000`；「按项目」视图完整聚合本机与全部远端设备的工作区与真实会话计数（超大项目默认展示前 50 条并支持按需展开更多），同时修复多设备时间视图超过 200 条翻页截断问题。
- **统一 WSL 直扫与远端节点去重**：当某 WSL 发行版已接入「多设备与远程」时，设备列表、总览、洞察、请求日志与 MCP/Skills 自动排除本地直扫设备与历史直扫行，彻底消除 `wsl` 与 `WSL · Ubuntu-22.04` 重复设备及双重统计风险；「工具与数据源」中的 WSL 卡片清晰标注接管关系与可读节点名。

### 修复

- 修复 Windows 规范化路径在项目级 MCP/Skills 卡片中显示 `\\?\` 长路径前缀，以及将用户主目录（如 `C:\Users\<user>`）误识别为项目目录的问题。
- 修复 `SettingsPage` 在加载态条件返回后调用 Hook 导致的 React #310 渲染异常。

## [2.8.11] - 2026-12-13

### 新增与优化

- **设置新增「关于」页面**：在「设置 → 关于」（`/settings?section=about`）集中展示 TokenPulse 品牌与版本信息、一键复制环境诊断信息、GitHub / Releases / 文档快捷入口、内置软件更新器与核心设计能力概览，并接入 `Ctrl+K` 命令面板。
- **会话页多选筛选、默认按项目排列与悬浮详情**：
  - 工具筛选升级为多选下拉菜单，工具会话数量改为右侧右对齐显示（不再置于括号内）；后端 `/api/sessions` 原生支持逗号分隔多工具过滤；
  - 默认视图切换为「按项目」分组排列；
  - 新增「全部设备」多选筛选，支持跨本机与已配对远程设备并行聚合展示；
  - 鼠标悬停会话条目时展示防裁剪 Portal 详情卡片（完整标题、设备、主模型、完整工作区路径、会话 ID、时间、请求数、费用与 Token 明细）。
- **会话详情页顶部功能栏吸顶常驻**：向下滚动浏览长对话时，页内搜索、全部消息 / 仅提问、安全 Markdown / 纯文本、滚到最新与隐藏大纲工具栏常驻顶部。
- **MCP & Skills 多设备统一发现、CC Switch 兼容扫描与悬浮详情**：
  - 新增 `GET /api/extensions/devices` 与 `GET /api/extensions/wsl/{distro}`，统一聚合本机、实时远程节点、同步清单对端与本地 WSL，前端提供「全部设备」多选切换；
  - 修复远端 Skills 因只读标记被误归类至插件列表导致主矩阵为空的问题，并保留脱敏 `~/...` 相对路径；
  - 兼容 CC Switch 与社区软链接规范：读取时安全跟随软链接，补齐 `~/.cc-switch/skills`、`~/.kimi/mcp.json`、`~/.kimi/skills`、`~/.grok/config.toml`、`~/.grok/skills`、`~/.claude/mcp.json`、`~/.zcode/mcp.json`、`~/.pi/agent/*` 等路径；
  - 新增 MCP 与 Skills（含插件 / 命令）条目鼠标悬停详情卡片。
- **远程设备更新交互优化**：点击已连接远程设备的「更新至 vX.Y.Z」或「一键更新全部远端」改为在设备卡片内联展示升级进度条、阶段提示与可折叠日志，不再弹出「添加远程设备」部署表单。
- **文档与 README 全面更新**：清理历史草稿文档、刷新全部 18 份核心文档与 8 张新版高清截图，重写中英文 README。

### 修复

- **修复 Windows 自动更新后未重新启动或主窗口未弹出**：桌面端启动恢复窗口后显式执行 `show` / `unminimize` / `set_focus`；静默自更新通过 `TOKENPULSE_UPDATER_RELAUNCH=1` 避免与 NSIS 竞争并优先经 `explorer.exe` 在用户交互会话拉起新版窗口并校验 `MainWindowHandle`。

## [2.8.10] - 2026-12-12

### 新增与优化

- **请求日志合并对端明细并标明设备来源**：
  - 后端 `/api/usage/records` 支持将本机 SQLite 与已连接对端设备近 7 天的逐笔请求明细按时间倒序归并分页，每条对端记录自动携带设备名称；
  - 前端「洞察 → 请求日志」在多设备场景下新增独立的 **「设备」列**（区分 `本机` 与远端设备徽标），CSV 导出同步包含 `设备` 列，点击单条请求打开的详情弹窗亦同步展示「设备来源」。
- **额度页默认折叠测算面板并简略显示未配置工具**：
  - 进入「额度」页默认仅展示额度与下方「额度配置」，不再自动展开「变化趋势与额度测算」大面板；点击卡片可按需展开，再次点击或点「收起」即可折叠；
  - 未配置凭证/无可用窗口的工具改为紧凑单行卡片并简略显示为 **`未配置`**（悬浮展示原因并保留重试按钮），同时将额度页两处原生下拉框统一替换为 `SingleSelect`。

## [2.8.9] - 2026-12-12

### 新增

- **SSH 隧道 / 直连远程设备自动汇入总览与洞察**：
  - 远端只读节点新增受令牌保护的 `GET /api/remote/summary` 接口，本机后台自动与按需拉取已配对设备的用量摘要；
  - `PeerCache` 升级为双数据源隔离合并缓存（`remote-peers-v7.json` 与目录同步互不覆盖），**无需开启「用量摘要同步」**即可让 SSH / 直连设备自动出现在总览、洞察、设备筛选、工作区与额度测算中；移除设备时同步清理缓存。
- **远程设备服务版本检测与一键更新**：
  - 远端 `/api/remote/health` 新增上报服务端版本号，本机自动比对并识别版本落后或旧版（`<= v2.8.8`）远端节点；
  - 在「设置 → 通用与外观」与左侧导航显示 `待更新` 提示，在「多设备与远程」顶部提供单台 / 批量顺序「一键更新全部远端」入口，每台远程设备卡片常驻版本徽标与「更新远端」按钮；
  - 直连与隧道双模式均持久化保存 SSH 升级目标信息，远端升级替换二进制改为临时文件 + `mv -f` 原子交换，杜绝 Linux 覆盖运行中程序时的 `Text file busy`。

### 修复与优化

- **统一会话、MCP、Skills 页面下拉菜单样式**：增强 `SingleSelect`（支持禁用态、选项徽标与滚动列表），将「会话历史」设备选择以及「MCP / Skills」设备切换与弹窗内全部原生 `<select>` 替换为统一的自定义下拉组件，与总览/洞察保持一致。

## [2.8.8] - 2026-12-12

### 新增

- **全 Linux 发行版通用 `.tar.gz` 分发与远程部署（支持 Arch / CachyOS / Fedora / RHEL / openSUSE / Debian / Ubuntu）**：
  - 新增 `scripts/build-tarball-linux.sh` 并接入 GitHub Actions，每次发布同步产出 `tokenpulse-<ver>-linux-x86_64.tar.gz`（通用无头版）与 `tokenpulse-<ver>-linux-x86_64-desktop.tar.gz`（通用桌面版），内置免 `sudo` 的 `install.sh` 一键安装脚本；
  - 远程 SSH 一键部署（本机推送与远端直拉双通道）及 Linux 软件内自更新均改为**优先使用通用 `.tar.gz`**（远端仅需最基础的 `tar -xzf` 即可完成免 `sudo` 安装），并自动向下兼容 `.deb`。

### 修复与优化

- **修复远程 SSH 部署第 3 步 `JSONDecodeError`**：将 `python3 - <<'PY'` 导致的 heredoc 抢占 `stdin` 问题重构为单次 `python3 -c '...' "$BIN"` 调用（彻底消除 `dash` 嵌套 `$()` 与 stdin 冲突），并在 `wrap_posix_sh` 内统一规范 `\r\n` 为 `\n`。
- **修复 Windows 自动更新完成后未自动重新启动**：移除 NSIS 安装脚本 `taskkill.exe` 的 `/T` 参数以防连带杀掉外层更新脚本 `apply-update.ps1`，并在 `.onInstSuccess` 中为静默更新（`/S`）增加直接拉起新版 `TokenPulse.exe` 的双保险逻辑与启动确认。
- **安装向导「创建桌面快捷方式」默认关闭**：将 `SecDesktop` 调整为可选组件 `Section /o`，手动安装默认不勾选，软件内静默自动更新也不再自动往桌面创建快捷方式。

## [2.8.7] - 2026-12-12

### 优化与修复

- **全面升级下载与远程部署可靠性**：
  - **消除 `api.github.com` 60 次/小时限流单点故障**：远程 SSH 部署不再强依赖 GitHub REST API，直接按版本号拉取确定性发布地址（开发版 404 时再通过无限流的 `releases/latest` 302 重定向解析）；软件内检查更新在 `api.github.com` 返回 403 限流或超时时自动降级到 302 重定向与 `SHA256SUMS.txt` 校验；
  - **新增系统 `curl` 原生兜底通道**：在 `reqwest`（HTTP/1.1 + 系统代理 + `Range` 断点续传）全部重试失败后，自动调用系统 `curl.exe` / `curl`（Windows 走系统 SChannel 证书库，原生支持 SOCKS5 代理、企业/杀软根证书与 `-C -` 续传），并兼容 `localhost` IPv4/IPv6 回环代理探测；
  - **新增远程部署双端下载兜底与完整根因日志**：本机所有通道均无法拉取时，自动尝试由远端 Linux 主机直接执行 `curl` / `wget` 拉取并免 `sudo` 解压安装，同时在诊断日志与报错中完整输出底层原因链（`{err:#}`）。

## [2.8.6] - 2026-12-12

### 优化与修复

- **重构共享高可靠下载引擎（软件内自动更新 + 远程 SSH 部署下载）**：
  - 自动读取并遵守 **Windows 系统代理**（`HKCU\...\Internet Settings` 的 `ProxyEnable`/`ProxyServer`，兼容 `127.0.0.1:7890` 与 `http=...;https=...` 格式），并附带 250ms 本机回环端口存活探测（代理关闭时自动回退直连），彻底解决桌面端绕过 Clash/v2rayN 系统代理直连 GitHub CDN 导致的频繁超时与断流；
  - 统一采用 HTTP/1.1 + TCP Keepalive + 25s 分块读超时，新增**最多 4 次自动重试与 HTTP `Range` 断点续传**，断流后从已下载字节无缝续传并实时提示续传进度；
  - 更新器命中本地已校验的同版本包时跳过重复下载；远程部署下载 Linux `.deb` 改为流式落盘、实时汇报下载 MB/百分比，并强制核验 GitHub SHA-256 摘要。
- **修复 Windows `setup.exe` 安装与卸载时旧版本文件占用报错**：在 `scripts/installer.nsi` 的安装与卸载前均新增 `StopRunningTokenPulse` 宏，无窗口自动停止托盘常驻的 `TokenPulse.exe`（含 WebView2 子进程树）与 `tokenpulse-cli.exe`，并轮询确认二进制文件锁完全释放后再写入/删除。

## [2.8.5] - 2026-12-12

### 新增

- **通过 SSH 密码一键自动配置免密密钥（`POST /api/ssh/install-key`）**：
  - 自动检测或调用 `ssh-keygen` 生成无口令本机 `~/.ssh/id_ed25519` 密钥，通过临时 `SSH_ASKPASS` 登录目标主机并幂等写入 `~/.ssh/authorized_keys`（自动设置 `700/600` 权限），随后立即用 `BatchMode=yes` 实测验证免密连通；临时密码仅驻留内存环境变量，绝不落盘；
  - 在 **「远程设备直连 → SSH 一键部署」** 将密码认证清晰升级为「密码登录（自动配密钥）」，支持「仅配置免密密钥」或「配密钥并部署」，并在免密失败报错卡片内提供一键快捷切换按钮；
  - 在 **「用量摘要同步 → SSH / SCP」** 新增「用密码一键配置免密密钥」展开面板，配置验证成功后自动回填私钥路径。

### 优化与修复

- **加固 Windows `SSH_ASKPASS` 与多密钥/口令密钥环境**：
  - 自动检测私钥是否设置了口令（`ssh-keygen -y -P ""`）：若已有个人 `id_ed25519` 带口令，不改动原私钥，而是自动生成 TokenPulse 专用无口令密钥 `~/.ssh/tokenpulse_ed25519` 并部署免密，彻底消除后台 `BatchMode=yes` 无法输口令的问题；
  - Windows 下改用系统 PowerShell 直接输出环境变量密码，完整兼容含 `& | < > ^ ! %` 等特殊字符密码，且自动展开私钥路径中的 `~/`；密码认证阶段显式关闭 `PubkeyAuthentication`，指定私钥连接与隧道统一启用 `-o IdentitiesOnly=yes`。
- **兼容非 POSIX 远端默认 Shell（`fish` / `csh` / `nu`）与 Arch / CachyOS 发行版**：
  - 所有远端 SSH 脚本统一通过全 Shell 兼容的 `sh -c 'eval "$(printf %s <BASE64> | base64 -d)"'` 封装执行，彻底修复远端默认 `fish` 登录 Shell 报 `fish: 不支持使用 '='` 的问题；
  - 远端 `.deb` 解压与 Linux 自更新新增 **`bsdtar`** 后端（Arch / CachyOS / Manjaro 原生自带），无需 `dpkg-deb` 或 `ar` 即可免 `sudo` 完成部署。
- **误填 `.pub` 公钥路径自动纠偏与友好诊断**：在私钥输入框中误填 `.pub` 公钥路径时自动解析同名私钥并给出明确提示，报错信息精准识别 `Load key ... .pub: invalid format` 及私钥带口令场景。

## [2.8.4] - 2026-12-12

### 修复

- **修复 Windows 软件内自动更新下载后退出应用、未触发静默安装与重启的问题**：
  - 修正后台拉起 `powershell.exe` 时误同时传入互斥标志 `CREATE_NO_WINDOW | DETACHED_PROCESS` 导致 PowerShell 静默退出不执行 `-File` 脚本的缺陷，改为 `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP` 并使用系统绝对路径 `powershell.exe`；
  - 更新脚本写入 UTF-8 BOM（兼容中文用户名与路径）、增加文件锁释放等待与安装失败重试一次，并将完整执行轨迹与退出码记录到 `~/.tokenpulse/updates/last-update.log`；
  - 同步在 `scripts/installer.nsi` 的 `.onInit` 增加 `IfSilent done` 保护，确保静默更新严格遵循 `/D=<安装目录>`，并同步修正 `tokenpulse web -d` 的 Windows 后台进程创建标志。
- **修复 Linux `systemd --user` 自动更新重启竞争**：在 900ms 提示窗口后直接调用 `systemctl --user restart --no-block tokenpulse-web.service`，避免默认 `KillMode=control-group` 在服务退出瞬间提前终止延迟重启脚本。

## [2.8.3] - 2026-12-12

### 新增

- **额度测算自定义来源（按账号多选设备 + 多选工具）**：
  - 在「额度 → 等效额度测算」新增 **「测算来源设置」** 面板与持久化接口 `PUT /api/quota/estimation-sources`；
  - 支持为每个官方额度账号单独勾选参与测算的**设备组合**（如本机 + WSL + 同步对端）与**工具组合**（如 Kimi 额度同时勾选 `Kimi Code` + `Oh My Pi`），自动等效容量测算与手动校准测算均同步生效，修改后立即重算并支持一键恢复默认。

### 优化与修复

- **窄窗口侧边栏自适应收缩**：窗口宽度 `≤ 1180px` 时左侧边栏自动收缩为 `56px` 图标栏（仍支持手动展开，拉宽后自动恢复），为主视图留出更充裕的空间。
- **修复总览页与洞察页趋势图错位和比例失调**：
  - 移除总览页趋势图卡片遗留的 `lg:mt-12` 偏移与灰底差异，改为左右等高对齐双栏卡片；
  - 修正 `TrendAreaChart` 在 `height=240` 时误按 `width * 0.3` 过度拉高的问题，总览页定高 `215px`、洞察页定高 `200px`，让整张图表一屏清晰可见。
- **重构洞察页「本区间官方额度消耗」展示**：将原始内部窗口名（如 `bucket:3p-5h`、`bucket:3p-weekly`）统一翻译为清晰标签（如 `Gemini · 5小时`、`Claude · 每周`），升级为带迷你进度条的直观卡片并优先展示有消耗的窗口。
- **清理冗余入口**：移除总览页底部已废弃的「额度」子标签以及额度页卡片上多余的「首页显示 / 总览显示」开关，并修复长副标题导致的卡片头部换行问题。

## [2.8.2] - 2026-12-12

### 新增

- **软件内检测并一键自动更新**：
  - 升级 `GET /api/version-check` 使用语义化版本比对并返回更新日志预览、当前平台适配安装包信息及安装策略；新增 `POST /api/update/start` 与 `GET /api/update/status` 流式下载与进度查询接口；
  - 下载前强制校核官方仓库地址前缀，落盘前**强制进行 SHA-256 完整性校验**（对照 GitHub 资产摘要或 `SHA256SUMS.txt`），损坏或不匹配立即删除中止；
  - **Windows 桌面端**：自动识别当前安装目录、优雅退出 `TokenPulse.exe`、后台静默覆盖升级并自动重新拉起新版窗口；同步修正 `scripts/installer.nsi` 的 `.onInit` 确保静默参数 `/D=` 始终生效；
  - **Linux / WSL2 用户态**：免 `sudo` 从校验后的 `.deb` 解压并原子替换当前二进制，自动触发 `systemd --user` 或后台重启并自动刷新 Web 界面；系统 `/usr/bin` 安装场景下载校验后提供一键复制的 `sudo apt install` 命令；
  - 前端新增启动时自动检查更新开关（每 6 小时静默探测一次，可在「设置 → 通用与外观 → 软件更新」中关闭），桌面右下角状态栏与 Web 顶栏均在发现新版时呈现一键更新入口与弹窗进度条。

### 修复

- 修复 `.github/workflows/release.yml` 在 `windows-latest` 上缺少 `makensis.exe` 导致 NSIS 构建失败的问题（自动通过 Chocolatey 安装 NSIS）。

## [2.8.1] - 2026-12-12

### 新增

- **SSH 一键部署并连接远程设备（免 `sudo`、远端无需外网）**：
  - 在「设置 → 多设备与远程 → 添加远程设备」中新增 **SSH 一键部署（推荐）** 引导向导：填入 SSH 主机与认证信息（支持 SSH 密钥免密，或经 `SSH_ASKPASS` 临时密码登录——绝不落盘保存，并可顺便自动部署本机公钥到远端 `~/.ssh/authorized_keys`），自动完成远端探测、本机下载/缓存 Linux 包并经 SSH 管道直传解压至 `~/.local/bin/tokenpulse`、生成随机令牌写入远端配置、通过 `systemd --user` 或后台守护进程启动服务以及本机自动配对连通测试，全程提供 5 步实时进度条与诊断日志。
- **内置 SSH 加密隧道管理**：
  - 支持「直连模式（局域网/Tailscale）」与「内置 SSH 隧道模式（仅开放 22 端口的云服务器）」双模式；隧道模式下远端仅监听 `127.0.0.1` 不对外暴露端口，本机自动维护 `ssh -N -L` 转发、断线重连与退出清理，所有远程会话、扩展与多设备实时额度均透明经隧道路由。

### 优化

- **默认数据目录切换至 `~/.tokenpulse`**：新安装直接使用 `~/.tokenpulse`（支持 `TOKENPULSE_DATA_DIR` 与旧版 `DORAMONITOR_REWRITE_DATA_DIR`），已有 `~/.doramonitor-rewrite` 在下次启动时自动原子迁移（若被旧进程占用则安全回退读取，零数据丢失）。
- **重塑「多设备与远程」设置界面**：左侧导航更名为「多设备与远程」，顶部拆分为「远程设备直连」与「用量摘要同步」双标签页；「添加远程设备」支持 SSH 一键部署 / 粘贴配对码（支持 `tokenpulse-pair:` 与兼容 `dora-pair:`）/ 手动填写三种模式，支持直接编辑已连设备、快捷填入模板、保存即测试与二次确认移除；「共享本机给其他设备」收拢为清晰的单开关折叠卡片；SSH 同步表单补齐 `BatchMode=yes` 免密公钥说明。
- **CI & 自动发版工作流**：新增 `.github/workflows/release.yml`，推送 `v*` 标签自动编译上传 Windows NSIS `setup.exe`、Linux 完整桌面版 `.deb` 与无头版 `.deb`；修复 Unix 平台 Clippy 告警。

## [2.8.0] - 2026-12-12

### 架构重构与品牌升级

- **Rust 2024 + Tauri v2 原生客户端与服务端重构**：正式更名为 **TokenPulse**，以原生 Rust 工作区（`dm-core`、`dm-collect`、`dm-store`、`dm-server`、`dm-cli`、`src-tauri`）与 React 19 + TypeScript + Tailwind 前端全面取代旧版 Node.js 架构，彻底零运行时依赖，内存占用降至 ~8–15 MB，桌面端与无头 Web/CLI 共用同一套 SQLite + Axum 核心引擎。
- **全新品牌视觉（Precision Aperture Dial）**：更新应用桌面图标、托盘图标、Favicon 与侧栏/顶栏品牌标识。

### 新增

- **多设备额度监控、变化追踪与测算（`/quota`）**：
  - 同时支持查看本机、实时远程节点（`RemoteNode`，如 WSL2）与已同步对端的额度卡片与设备归属徽标；
  - 交互式额度趋势图支持 `6h / 24h / 7d / 30d` 切换、剩余/已用视图切换、周期重置标记、变化点与悬停增量 Δ 提示；
  - 新增「额度变化记录」明细表（支持仅看变化点 / 全部采样筛选），以及多设备维度下的等效用量测算与手动校准进度条。
- **桌面原生交互与客户端布局**：
  - 桌面端默认侧边栏 + 自定义无边框标题栏 + 系统托盘 + 窗口位置尺寸记忆 + 全局单实例锁（Windows 命名互斥体唤醒已有窗口；Linux/macOS 基于 `fs2` 排他文件锁）；
  - 保留顶栏模式与 `⌘K` 命令面板、洞察页环比、筛选同步到 URL、数据新鲜度徽标与表格排序/密度切换。
- **会话列表优先视图与跨设备只读互访（`/sessions`）**：
  - 先按工作区（标注设备来源）浏览会话列表，点击进入详情页支持 Markdown/原文切换、对话目录、关键词高亮与敏感密钥自动脱敏；
  - 支持通过 `RemoteNode` + `X-Dora-Session-Token` 只读访问 WSL2/远程设备的会话与实时额度。
- **MCP 与 Skills 九应用矩阵托管（`/mcp`、`/skills`）**：
  - 统一 Switch 矩阵式托管 Claude Code、Codex、Gemini CLI、Kimi Code、dsh、Oh My Pi、ZCode、Antigravity 与 Cursor，支持配置体检、导入、多端只读对比与先备份后应用。
- **五分区设置页重构（`/settings`）**：
  - 清晰拆分为「常规与外观 / 数据与工具 / 价目表 / 多端同步与远程访问 / CC Switch 与系统」，支持手动只读检查 GitHub 最新版本。
- **跨平台标准安装包**：
  - **Windows**：新增免管理员权限 NSIS 安装向导脚本 `scripts/build-setup-windows.ps1` + `scripts/installer.nsi`（生成 `TokenPulse-2.8.0-x64-setup.exe`，存在 D 盘时默认安装至 `D:\TokenPulse`，包含桌面端、CLI、快捷方式、PATH、可选自启与卸载程序）；
  - **Linux / WSL2**：新增 Debian/Ubuntu 打包脚本 `scripts/build-deb-linux.sh`，支持 `--desktop`（完整 Tauri v2 桌面端 + `.desktop` + `hicolor` 图标 + `systemd --user`）与 `--headless`（零 GUI 依赖 CLI + 内嵌 Web UI）。

### 修复

- **修复 Antigravity 本地额度采集**：按活跃进程 PID（Windows `OpenProcess` / Linux `/proc/<pid>`）过滤失效 `hub_*.json` 并按最新修改时间排序，正确映射主模型 5h/周窗口、写入缓存并接入等效额度测算。
- 修复多段深链白屏、390px 顶栏横向溢出、会话/工作区设备归属显示及多项 UI 交互细节。
- 全面刷新 `README.md`、`README.en.md` 与全部 26 篇 `docs/*.md` 文档。

## [2.7.0] - 2026-12-07

### 新增

- **单进程后台调度与 SSE 实时更新**：`doramonitor-web` 默认在主进程内通过 `worker_threads`（`src/scheduler-worker.js`）运行采集、`status.cache` 写入、会话预热、额度采样、多设备同步与 CC Switch 桥接；新增 `GET /api/events`（SSE）向浏览器实时推送数据变化，新增 `GET /api/health` 单进程与缓存诊断；安装/自启与自更新脚本统一收敛为单个 `doramonitor-web` 服务（`doramonitor daemon` 仅作兼容保留）。
- **MCP 与 Skills 独立托管页（`/mcp`、`/skills`）**：
  - 统一管理 Claude Code、Codex、Gemini CLI、Kimi Code、dsh、Oh My Pi、ZCode、Antigravity 与 Cursor 共 9 个应用的全局与项目级配置矩阵；
  - MCP 支持 `stdio / http / sse` 配置、插件扩展识别、应用导入与实时 JSON-RPC 握手体检；
  - Skills 中心库（SSOT）支持新建/编辑 `SKILL.md`、多语言描述提取、目录导入与 `symlink / copy / auto` 同步策略切换，自动过滤工具内置与 `.system` 系统技能。
- **统一会话管理与安全预览（`/sessions`、`/sessions/detail`）**：
  - 统一读取 Kimi Code、Claude Code、Codex、Antigravity、dsh、Oh My Pi、ZCode 会话并按工作区目录分组展示；
  - 详情页支持 Markdown / 原文切换、对话目录定位与会话内关键词搜索高亮；预览自动剔除工具调用载荷并将疑似密钥文本脱敏为 `[redacted: possible secret content]`；Kimi 会话支持归档、恢复与带二次确认的删除。
- **多端同步强化与 CC Switch 桥接（`/settings`）**：
  - 将价目、工具显隐、多端同步与隐私控制统一整合到 `/settings`（保留原路径跳转）；
  - 新增「标准同步 / 严格隐私 / 自定义」7 项细粒度同步隐私开关与跨端 `sessionPeers` 一键配对互访；
  - 新增 `<device>.mcp-skills.json` 脱敏清单并列同步，支持跨机只读浏览、差异对比与先备份再确认应用；
  - 新增 `sessionNode` 访问控制（对端只读需携带 `X-Dora-Session-Token`，写操作始终仅限本机）；
  - 新增 CC Switch 多设备用量桥接（`/settings#ccswitch` 与 `doramonitor ccswitch sync|status|watermark-reset`），按时间水位线幂等增量写入 `cc-switch.db`，支持与 `ccs-ssh-sync` 共存或冲突保护。
- **Antigravity 额度与对端回退**：接入 Antigravity 额度采样与等效估算，并在本机未运行时自动回退展示最新对端快照。

### 优化与性能

- **SQLite 查询缓存与轻量化元数据**：`store.usageQuery()` 新增 32 槽位 LRU 缓存（按 `localWriteSeq` 与 `PRAGMA data_version` 自动失效）；新增轻量化 `GET /api/usage/meta` 与载荷级弱 `ETag`/`304`，总览和洞察彻底摆脱重型 `/api/summary`。
- **前端状态缓存与无缝切换**：引入 `@tanstack/react-query`、`PageErrorBoundary` 与 Keep-Alive 页面保留机制，菜单切换免重载；`collect()` 与 `sync` 引入单飞并发去重，对端摘要读取与会话列表元数据（`meta-cache.js`）均新增持久化/签名缓存。
- **实时扫描与手动刷新联动**：Worker 定时采集传入 `skipTtl: true`（跳过 15 秒内存 TTL 直接走轻量文件 `stat` 探针），手动 `?refresh=1` 等待 Worker `scan-done` 回执后再返回，确保最新记录稳定落盘后刷新界面。

### 变更

- **价目与目录**：在线目录查询与导入金额跟随当前显示币种（CNY 自动按汇率换算）；GLM-5.4 改为官方已发布价格并补充 MiniMax-M4 官方价目。
- **工具对齐**：清理无行存旧前端分支与残留的 MiniMax Code 采集器引用，明确区分 8 个用量采集器与 9 个 MCP/Skills 托管应用。

### 修复

- 修复洞察页 `InsightTables` 时间上限 `to` 固定在组件挂载时刻，导致页面停留期间新请求被过滤、必须整页刷新才出现的缺陷。
- 修复 MCP/Skills/配置写入后 `ETag` 未覆盖载荷或未递增修订号、SSE `sessions-updated` 未清除列表内存缓存，以及 Worker 就绪未重置重连退避计数的问题。
- 修复 Tooltip 层级被粘性表头遮挡、Antigravity/Claude 空占位与子代理会话污染列表、用户家目录被误扫为项目根、以及 Antigravity 在启用同步时对 WSL 路径重复计数等问题。

### 文档、脚本与 README

- 重构中英文 README（`README.md` / `README.en.md`），增设独立「功能与界面」章节、突出多端同步与会话/MCP/Skills 托管，并刷新全部 6 张新版界面脱敏截图（`assets/screenshot*.png`）。
- 全面同步 `docs/` 文档与配色规范，升级 `install-linux.sh` / `install-windows.ps1` / `register-autostart.ps1` 的 Node.js 版本校验至 `22.13+` 并清理双进程 `daemon` 遗留说明。

### 说明

- npm 包已内置预构建前端产物 `dist/`，执行 `npm install -g doramonitor` 后可直接运行；前端依赖仅在 `devDependencies`，不随全局安装下载。
- 本版 GitHub Release 不附带 exe；对外分发渠道为 npm（`npm install -g doramonitor`）与源码部署（`npm run deploy`）。

## [2.6.0] - 2026-12-03

### 新增

- **洞察页自定义时间区间**：时间筛选新增「自定义」——起止日期 + 时间（精确到分钟）、月历点选、预设快捷按钮、「结束时间跟随当前时刻」。窗口语义 `[from, to)`，终点超出现在自动收敛，起点在未来或起止倒置会提示且无法确定；≤48 小时的窗口趋势图按小时。汇总、趋势、三表、请求日志、模型明细、筛选菜单用量和对端工作区全部使用同一窗口。
- **近 14 天**预设（总览与洞察均可用）。
- **API**：`/api/usage/query` 与 `/api/usage/peer-workspaces` 支持 `from` / `to`（epoch ms）；`/api/summary` 支持 `range=14d`（见 [docs/api.md](docs/api.md)）。
- **可搜索筛选框**：设备/工具/工作区/模型的多选改为 cmdk + Popover 组合框，支持搜索与键盘操作；选项旁的用量数字不再随当前选择消失（按"忽略自身选择"的口径单独取数）。
- **额度剩余趋势图**与采样记录；Kimi API key 额度落盘采样。
- **动效**：总览/洞察的大数字 count-up 过渡、页面切换淡入（均尊重 `prefers-reduced-motion`；Motion 动态加载，不进主包）。
- **线性动画图标**：导航与操作按钮改用线性动画图标（悬停触发），集中在 `web/src/components/icons.jsx`。

### 修复

- Select / Tooltip 入场动画引用了不存在的 keyframes，现改为真实定义。
- 额度采样器的模块引用错误；`.gitattributes` 强制 `*.sh` 使用 LF，避免 Windows 检出后脚本无法执行。
- 清理多处未使用的导入与临时文件。

### 说明

- 前端依赖（含 `kubai-icons-react`、`motion`、`cmdk`）均为 devDependencies，构建时打进 `dist/`；`npm install -g doramonitor` 不会额外安装它们。
- 本版 GitHub Release 不附带 exe。安装用 `npm install -g doramonitor`，或克隆后 `npm run deploy`。

## [2.5.0] - 2026-11-30

### 新增

- **单文件 exe 打包**：`npm run dist` 一键构建 `dist-pkg/DoraMonitor.exe`（Node 22 运行时 + 前端静态资源 + 全部后端，约 60 MB，零外部依赖，免安装 Node）。经 `scripts/dist.js` 在干净暂存目录打包，避免开发目录里安全软件对构建产物的干扰。
- **单文件自解压启动器（Windows）**：最终产物就是 `dist-pkg/DoraMonitor.exe` 一个文件。它是 GUI 子系统外壳（图标 + 系统托盘，双击无控制台弹窗）与完整后端（约 60 MB）的合体式打包——首次运行把后端解包到 `%LocalAppData%\DoraMonitor\bin`（按版本缓存，升级自动重解），托盘菜单含「打开看板 / 重启服务 / 退出」；通过 Windows Job Object（KILL_ON_JOB_CLOSE）托管后端，外壳退出或被强杀时后端随之停止，重复双击只打开看板不多开。带命令行参数运行时（如 `DoraMonitor.exe status --range today`）自动分配控制台、透传参数并把输出按 UTF-8 显示，退出码原样传递。
- **单进程模式**：打包版 exe 内嵌采集/同步/CC Switch 桥接调度器（原 daemon 循环的镜像：5s 节拍重读 `scan.interval` 采集、60s 同步节拍、30s 桥接节拍），启动 Web 服务即拥有一切，无需第二个守护进程；桌面版也可用 `doramonitor web --scheduler` 显式开启。调度器检测到独立 daemon 正在运行时会自动让位，不会双份采集。

### 说明

- exe 内为单进程架构：HTTP 服务、静态资源、定时采集、跨设备同步、配额采样都在同一进程；`daemon`/`status`/`sync`/`tools` 等子命令在 exe 内同样可用（daemon 仍保留给 WSL 无头场景）。打包版不支持 `-d` 后台分离（无 node 可派生），自动降级为前台运行。

## [2.4.0] - 2026-11-30

### 新增

- **工作区身份加密同步**：同步设置页新增"工作区同步密钥"（不回显，留空保持不变）。各端填写相同密钥后，工作区路径与名称以 AES-256-GCM 加密后经过 SSH/WebDAV/本地目录同步通道，到达本机再解密显示——对端工作区展示真实名称与路径，跨设备同路径工作区自动合并为同一行；未配置时保持原有不可逆哈希模式，新旧版本共存无感。加密算法为 scrypt 拉伸 + AES-256-GCM（硬件加速），密钥本身从不上传。
- **工作区卡片显示完整路径**：工作区用量卡片名称下方直接显示路径（等宽小字，悬停看全路径）；对端工作区在密钥配对后同样显示解密路径。
- **同步状态显示解密情况**：同步设置页状态卡新增"对端工作区身份：N 个已解密 · M 个仅哈希"，一眼确认密钥配对是否生效。

### 修复

- **看板时间范围泄漏**："今天 / 24 小时"视图下，对端工作区行曾显示近 7 天的累计用量（如 11-24 的工作区出现在今天的面板）。对端请求现在严格跟随当前选择的时间范围。
- **Kimi Code `wm_<uuid>` 会话目录**：新版会话目录 scheme 未被识别为工作区，导致显示原始 uuid 且用量与真实工作区分裂；现与 `wd_*` 一样反查真实路径并合并。
- **数据库迁移可靠性**：迁移机制从版本门控改为全量幂等执行——旧库 `user_version` 可能高于迁移列表长度，导致后加的迁移（如 Orca 后缀）被静默跳过的问题不再存在。
- **历史工作区名称**：v4 迁移给 `~/.orca/bots/` 下工作区加 ` (Orca)` 后缀（v5 之前的旧库也会补执行）；v5 迁移把旧版 Kimi 原始会话 ID（如 `wd_c_82179da17054`）解码为可读名称（`c`）。
- 测试：两个写死 Windows 路径/Windows pid 的用例改为跨平台写法，WSL 下测试全量通过。

## [2.3.0] - 2026-11-30

### 新增

- **洞察页汇总面板**：固定 90 天热力图旁新增按当前筛选（时间/工具/设备/工作区/模型）的汇总面板——总 token、会话数与按工具的占比 / 费用 / 缓存命中率排行；窄屏自动单列堆叠。

### 修复

- 无障碍：价目页与筛选器输入框补齐可访问标签；多选筛选支持下拉列表键盘导航（↑↓/Home/End，Escape 归还焦点）；洞察页与总览页软加载增加 `aria-busy` 与屏幕阅读器提示；修正洞察页标题层级与堆叠图图例顺序；热力图格子可访问名附带 token 量。
- 同步：合并视图把对端记录并入滚动窗口的按模型小时序列（`hourlyByModel`）。

## [2.2.1] - 2026-11-29

### 修复

- 设备多选全选时触发文案显示「合并 · N / 设备 · N」：全选归并为空（= 全部设备），洞察筛选用「全部设备」。
- 多设备 `local,<peer>` 时工作区下拉为空、工作区用量面板打不开：合并视图不再误走「仅对端」；`peer-workspaces` 正确解析含 `local` 的设备列表。

## [2.2.0] - 2026-11-29

### 新增

- **工具显示设置**（`/tools`）：按设备分段查看安装状态与路径；`dashboard.hiddenTools` 键为 `local:<toolId>` / `<peer>:<toolId>`，只影响看板查询与 UI，不停止采集或同步。
- **QuerySpec 筛选**：总览 / 洞察统一经 `buildUsageQueryParams`；`tool=all` 时服务端按设备应用默认排除；合并视图按 `(device, tool)` 过滤（例：藏 `wsl:codex` 不影响本机 Codex）；空列表用 `__hidden__` 哨兵，不回落假 `all`。
- **同步摘要 `tools[]` / `quotas[]`**：对端路径与额度快照；旧摘要回退推断；额度页/首页限制按设备分段，同 `accountKey` 合并不双开卡。

### 变更

- `/` 固定打开总览，不再从 `localStorage` 恢复上次标签。
- 额度页：账号级进度条，按设备/工具估算范围；隐藏额度卡与隐藏工具联动。
- 注册表移除 `qoder-cn`、`qoder-cn-cli`、`gemini`（保留 Antigravity 与 dsh Qoder 路由码）。

### 修复

- 合并视图 `hiddenTools` 误把 peer 隐藏当成全局 `tool=` 排除的问题。
- summary `byTool` 按 `id` 匹配工具筛选（此前滤空）；日桶 `eventDays` 同步剥离隐藏工具；`peerTools` 尊重隐藏键。
- 今日小时图、Cursor notes、会话日志 TTFT 相关回归。

## [2.1.0] - 2026-11-29

### 变更

- **模型×多工具**：总览 / 洞察 / `usageQuery` / summary 按 `modelResolved` 合并跨工具同名模型，行内 `tools[]` 列出全部使用工具（按 token 降序，`tool` 为用量最高者）；趋势 `dailyByModel` 同口径；对端 `mergePeerUsage` 同步合并模型日序列。
- **文档精简**：仓库 `docs/` 只保留对外/贡献者文档；PRD、改进方案、已交付实施记录等私人开发文档移出仓库。

### 修复

- 洞察 `visibleModels` 在行存开启时优先用 `usageData.models`，与工具表/图表一致。
- 模型筛选匹配 `model` 或 `model_resolved`；下钻弹层传 `resolved`。
- 无行存请求日志翻页在范围/工具/设备/模型变更时重置；多模型筛选用逗号拆分匹配。
- `kcd_page` / `kcd_trend_dim` 读写白名单；筛选 prefs 的 `homeMetric`/`day` 写入校验；同页 prefs 订阅重读消毒。

## [2.0.0] - 2026-11-29

### 变更

- **前端壳拆分**：洞察整页抽为 `UsageInsightsPage`，仅在 `/usage` 挂载时请求 usageQuery / 对端工作区，避免总览等页重复拉数。
- **配额 UI 复用**：`quota-shared` + `QuotaWindowBar` 统一首页限制条、额度概览与 QuotaCard 进度条；首页「限制」尊重 `hiddenQuotaCards`。
- **筛选条组件**：`UsageFilterBar`；InsightTables 模型行可下钻 `ModelDetailDialog`；Home / 请求日志失败时显示错误提示。
- **死码归档**：`DayDetailDialog` / `DailyBars` / `HeroCard` / `ModelInsights` → `web/src/_archive/`。
- 文档与 README 截图对齐五档时间、图窗 90 天上限与 v7 同步说明。

### 说明

2.0 以工程与 UX 整理为主；图窗 90 天与筛选体系已在 1.5.0 对用户生效。API 仍兼容 query `90d`。

## [1.5.0] - 2026-11-29

### 新增

- **洞察 / 总览筛选**：时间五档（今天 / 24h / 7d / 30d / 全部，日历日口径）；工具·设备·工作区·模型多选（图标 + Token，跨页 `doramonitor_filters_v1`）；热力受控 tooltip；点趋势/热力日期筛选下方三表（主路径去掉 DayDetail）；趋势可切换按模型 / 按工具；宽屏热力|趋势左右分栏。
- **同步协议 v7**：`requests[].w` 与 `wsDaily` 同槽哈希；对端工作区请求明细经 `mergePeerRequestDetail` 进入 `/api/usage/query` 与 records。

### 变更

- **图窗上限 90 本地日历日**（`CHART_MAX_DAYS`）：选「全部」时热力与每日趋势只画最近 90 天；总览合计、洞察 KPI、请求日志 / 工具 / 模型表仍为全历史。
- 筛选偏好升至 prefs v2：默认工作区为「全部」；不再把旧 `kcd_ws` 迁成默认。

### 修复

- 折线交互：按折线段距离命中；贴线选曲线、点空白选日期；堆叠只命中层上沿。
- 改模型等筛选时工作区被 legacy 键复活为 compare 的问题。
- 「全部」下热力全历史铺格导致空白 / 卡死。

### 新增（既有 Unreleased 摘录，随本版一并发布）

工具图标由 `ProviderMark` 按**工具 id**绘制（非模型供应商：明细表/排行一律显示所属工具标，不按 `gpt-*`/`claude-*` 换成 OpenAI/Anthropic），接入排行榜、明细表、工具下拉与图表 tooltip。
- **按提供方聚合与滚动 24h 窗口 API**（`src/store.js` `usageQuery` 扩展 + `docs/api.md` §24）：新增 `tools[]`（每工具 token 四分 + 费用 + 缓存命中率 + 缓存节省）、`dailyByTool`（连续日期、零填充、含 `valuesCost`）、`sessions`（按工具 `COUNT(DISTINCT session)`）、`totals.cacheSavedCny`（缓存读取 × (输入价 − 缓存价)，查询时计价，随显示币种换算为 `cacheSaved`）；`range=24h` 滚动窗口——`groupedCells` 新增 `byHour` 模式（GROUP BY day, hour, tool, model, rate_key）并按记录时间 `time >= sinceMs` 过滤，`hourly`/`hourlyByTool` 常填。`GET /api/tools` 响应新增 `devices[]`（本机 + 同步对端，供首页筛选条轻量取元数据）。
- **对端小时序列合并（排行与折线图同口径）**（`src/usage-merge.js`，新模块）：对端合并逻辑从 `server.js` 拆出为独立数据整理层（`mergePeerUsage`/`mergePeerWorkspaces`/`peerMatchesResolved`/`usageHitRate`）；滚动窗口内对端请求级记录带真实时间戳，按本地小时分桶并入 `hourly`/`hourlyByTool`（对端独有小时补行、按时间排序）——修复「提供方排行含对端用量而折线图缺失（如 Codex 全在对端）」的口径不一致；`totals = Σtools = ΣhourlyByTool` 三口径一致（测试锁定）。
- **首页图表渲染架构**（`web/src/components/usage/ProviderAreaChart.jsx`）：ResizeObserver 量取绘图区实际像素后按真实尺寸绘制，线条/圆点/虚线 1:1 无 viewBox 拉伸形变；y 轴 nice 刻度（1/2/5×10ⁿ）与 x 轴首/中/尾标签保持在 HTML 层；Fritsch–Carlson 单调三次插值、各系列从 0 起叠加（非堆叠）+ 半透明填充、按总量降序 z-order、hover 竖向参考线 + 翻面 tooltip + 数据点标记 + sr-only 数据表镜像。

### 变更

- 前端导航语义调整：新首页为「总览」（默认 `/`），原用量仪表盘改为「用量」（`/usage`）；UI 字体由 IBM Plex Sans 改为 Inter（IBM Plex Mono 保留）。
- `web/src/format.js` 新增 `fmtTokensCompact`（三位有效数字无小数：`625M`/`41.6M`/`2.40M`）。

- **CC Switch 桥接**（`src/ccswitch-bridge.js` + `/sync` 设置页新区块 + `doramonitor ccswitch sync|status`）：把通过 SSH/WebDAV/本地目录同步拉取的**多设备用量**写入 Windows 版 CC Switch 的使用统计（`cc-switch.db` 的 `proxy_request_logs`），按 `设备名 · 工具` 独立归因：
  - 写入 `data_source = 'dora_bridge'` 独立命名空间，与 ccs-ssh-sync 的 `remote_sync` 互不干扰；动态 `PRAGMA table_info` 列投影对 CC Switch 升级免疫；
  - 确定性 `request_id` + 内容哈希侧车账本（`~/.doramonitor/cc-switch-bridge-state.db`）：幂等增量写入、内容变化走条件 UPDATE、CC Switch 30 天 `rollup_and_prune` 归档过的行绝不复活、检测到主库被重置时自动清账本全量回填；
  - 费用实时读取 CC Switch 自带 `model_pricing` 表按 BigInt 定点计算 USD 分项（`src/ccswitch-pricing.js`，与 CC Switch 原生行口径完全一致）；Codex/Gemini 按 `TOTAL` 输入语义回填总输入；
  - **ccs-ssh-sync 冲突自动暂停**：检测到 ccs-ssh-sync 守护进程运行或库中已有 `remote_sync` 数据时，桥接即使启用也自动暂停并在设置页显示琥珀色横幅（「立即写入」置灰），冲突消失后下一同步周期自动恢复；
  - 本机用量默认不写入（`includeLocal` 可选，避免与 CC Switch 原生采集重复计费）；daemon 每轮多设备同步成功后自动执行，UI/CLI 可手动触发。
- **节奏设置**（/sync 页）：新增「本机扫描间隔」（`scan.interval`，10–600s，默认 30——daemon 采集节拍，增量式短间隔低开销）与「CC Switch 写入间隔」（`ccSwitch.interval`，30–3600s，默认 60——桥接独立定时写入，每轮同步成功后仍立即写入）；对端主机在其自身设置页配置自己的节奏。daemon 周期同步去掉强制全量重扫，60s 短周期下开销依然很低。
  - **与 ccs-ssh-sync 共存（时间水位线增量续写）**：以对方行（`remote_sync`）的每工具 `MAX(created_at)` 为续写起点——水位线之前的请求视为已写入，只写其后；水位线单调持久（30 天归档剪枝不回退）；边界请求（+120s 内）按指纹（app + 归一化模型 + tokens + ±10s 时间容差）核对去重，吸收两个项目时间戳来源差异。数据级冲突**不再暂停**（随时切换、无需 reset），仅 ccs-ssh-sync 守护进程运行时暂停；`doramonitor ccswitch watermark-reset` 可在对方数据被手工清理后重置水位线。
- **请求耗时/速度/首字全链路**：记录契约新增 `latencyMs`/`firstTokenMs`/`durationMs`（`src/record-schema.js`），本地采集器补齐 timing 计算：
  - Claude Code：`parentUuid` 父链 + `api-request` 起点回溯 + `thinkingDurationMs` 估算 TTFT；
  - Kimi Code：`RequestIndex` 状态机（`step.begin`/`llm.request`/`step.end` 归同 Turn，剔除工具停顿），优先原生 `llmFirstTokenLatencyMs`/`llmStreamDurationMs`；
  - dsh：`step/start` 配对 + `data.stream` 最早时间戳估首字；Codex：user 消息/task_started 锚点 + 逐响应链式重置；Oh My Pi：消息自带 `duration` 直读；
  - `usage_records` 迁移 v2 追加三列并升级指纹至 `fp11:`（升级后首次采集自动回填历史 timing）；日桶升级 v4 携带 `lat/ft/dur` 聚合；
  - 多设备同步摘要升级 **v5**：天×工具×模型 格子增加可选 `lat/ft/dur` 耗时聚合（双向兼容，旧版对端留空）；
  - 看板新增「平均速度（tok/s）」「平均首字（TTFT）」列：模型统计表、`/api/usage/query` 明细与最近请求表均支持，加权平均口径（Σ输出 ÷ Σ生成时长），无数据显示 `—`。
- **请求级明细同步与桥接（摘要 v6）**：多设备摘要升级——最近 7 天（含当天）携带 `requests[]` 请求级行（紧凑 JSON，约 200B/行），每行带稳定身份（`nativeId`：Claude message id、Codex response_id、dsh message id、omp 条目 id、Kimi step.end messageId、ZCode rowid、Antigravity message id；无原生 ID 的工具回退内容哈希）与 per-request timing；更早的天保持日聚合：
  - 全部供应商适配器补齐 `nativeId`；`usage_records` 迁移 v3 持久化 `native_id`（指纹升级 `fp12:` 自动回填）；
  - **Antigravity 耗时高保真解码**：新增 gen_metadata 字段 11/12 的 Duration（秒+纳秒）解码 → 每请求 TTFT/流式时长/总耗时（经 steps 类型 15 → metadata 字段 20 → gen 索引关联）；
  - 看板多设备视图：被请求窗口覆盖的天改用请求级合成记录（`summaryToRecords`），远端「最近请求」同样显示单请求明细与速度/首字；
  - 桥接写入路由：请求窗口内的天按请求级写入（`dora_bridge:r:<设备>:<身份>`），窗口外的天写日聚合行（`dora_bridge:<设备>:<工具>:<模型>:<日>`），侧车库新增 `covered_days` 账本——天滑入窗口时自动删除对应聚合行，**同一设备同一天绝不双写**；
  - 修复桥接行 `created_at` 单位（毫秒 → 秒，对齐 CC Switch 全库约定）；
  - 修复日桶持久载荷陈旧问题：`BUCKET_VERSION` 升至 5（records 载荷含 nativeId 后强制重折叠）。

## [1.4.2] - 2026-11-27

### 新增

- 内置价目表查缺补漏（`src/pricing.js`、`docs/pricing.md`）：
  - **OpenAI（`OPENAI_PRICES`）**：新增 `gpt-6.2-astra`（`$8/$40/$0.40`）、`gpt-6.2-sol`（`$2/$10/$0.10`）、`gpt-6.1-terra`（`$1/$5/$0.05`，修正此前被误降解至 `gpt-6.1-sol` 且标为估算的问题），补齐 `gpt-5.5`（`$5/$30`）、`gpt-5.4`/`mini`/`nano`、`gpt-5.3-codex`、`gpt-5.2`、`gpt-5-mini`/`nano`、`gpt-4.1`/`mini`、`gpt-4o`/`mini` 与 `o3`；
  - **Anthropic（`CLAUDE_PRICES`）**：新增 `claude-fable-5-2`（`$8/$40/$0.20`，5m `$10` / 1h `$16`）、`claude-fable-5-1`、`claude-sonnet-5-5`（缓存读 `$0.10`）与 `claude-haiku-5-5`（`$0.10/$0.50`，>100K 阶梯 ×5）；修复日期版本号如 `claude-fable-5-20260301` 的边界匹配；
  - **智谱 BigModel（`ZHIPU_PRICES`）**：新增 `glm-5.4`（官方按量计费开放前暂按同档 ¥8/¥28/¥2 标记估算）、`glm-5.3-flashx`（¥2/¥7/¥0.57）、`glm-5.1`、`glm-5-turbo`、`glm-4.7-flashx`、`glm-4.7`、`glm-4.6`；
  - **xAI Grok（`XAI_PRICES`）**：新增 `grok-4.7-fast`（高速档 `$4/$12/$1.00`）、`grok-4.7`（兼容 `-xhigh`/`-high`/`-medium`/`-low` 思考后缀，`$2/$6/$0.50`，≥200K ×2）、`grok-4.6`、`grok-4.3`、`grok-4.20`、`grok-4.1-fast`、`grok-build-0.1`；
  - **Cursor（`CURSOR_PRICES`）**：新增 `composer-2.5`（`$0.50/$2.50/$0.20`）与 `composer-2.5-fast`（`$3/$15/$0.50`）；
  - **Kimi / Google / Qwen / MiniMax / 扩展厂商**：补齐 `kimi-k2.8-preview`（覆盖 `K2.8-Preview-256k` / `K2.8 Preview 512k`）、`gemini-2.5-pro`、`gemini-2.5-flash`、`qwen4-max`、`qwen3.7-flash`、`minimax-m3.1-flash`、`minimax-m2.7-highspeed`、`minimax-m2.5`、`step-5-preview`、`mimo-v2.6-pro`/`flash`，并将 `hy4`/`hy4-preview` 拆出 `hy3` 单独按 `$0.834/$2.501` 计价。

### 修复

- 修复 Claude Code 缓存创建 TTL 字段解析（`src/tools/claude-code.js`）：实际 JSONL 使用 `usage.cache_creation.ephemeral_5m_input_tokens` 与 `ephemeral_1h_input_tokens`（此前只读取 `*_write_tokens`），导致全部带缓存写入的 Claude Code 记录被误判为无 TTL 分档并常驻「估算」徽标、且按两档均价多算费用。兼容旧写法并新增真机字段回归测试。
- 修正 Anthropic 1 小时缓存写入倍率（`src/pricing.js`）：对齐官方文档按 `2× input` 计费（`cacheWriteLong = input * 2`），而非此前按 `5m 写入 × 2`（即 `2.5× input`）。
- 扩展长上下文阶梯倍率配置并升级存储指纹至 `fp10:`（`src/store.js`），升级后自动刷新已持久化记录的 `price_id`、`cost_estimated` 与 TTL 拆分。

## [1.4.1] - 2026-11-27

### 修复

- 统一 Antigravity 模型统计口径（不区分思考强度）：
  - `antigravity.js` 在采集解析阶段自动剥离思考强度与角色后缀（`(XHigh)` / `(High)` / `(Medium)` / `(Low)` / `(Minimal)` / `(Thinking)` / `(Orchestrator)` 及 `Orchestrator (<模型>)` 包装，含 response id 尾部的 `-xhigh` 等后缀），与其他工具一致统一按基础模型归并，同时保留准确的计价身份（`modelResolved`）；
  - `store.js` 将 `model` / `modelDisplay` 纳入工具指纹并升级至 `fp9:`，确保已入库的历史记录在升级后首次采集即自动重入库清洗；
  - `sync.js` 对来自尚未升级对端同步缓存中的历史 Antigravity 带档位模型键同步做去后缀归一化，保证多设备「合并」视图与本机口径完全对齐；
  - `ModelInsights.jsx`、`i18n.js` 与文档移除 Antigravity 思考档位拆行特判，模型明细表恢复按计价身份统一合并展示。

## [1.4.0] - 2026-11-27

### 新增

- 新增 Cursor 用量采集：Cursor 不在本地记录 Token，采集器读取本机登录会话并调用 cursor.com 账号接口，按「天 × 模型」统计总量。仅 Windows（依赖 DPAPI 解密登录态），仅覆盖最近 31 天；无输入/输出/缓存拆分，`requests` 记为 0，同一账号的多台设备会重复计数。登录令牌只存在于采集进程内存，不落盘、不写日志。
- 新增 Google Antigravity 用量采集：直接只读（锁库时副本读取）`~/.gemini/{antigravity,antigravity-cli}/conversations/*.db` 与 WSL 发行版中的会话库，解析 protobuf `steps.metadata` / `gen_metadata.data`（含编排会话与无独立 generation 的检查点）与 `conversation_summaries.db` 工作区 URI，按 message id 跨端去重，并补充 Gemini 4 / 3.x 官方价目。

### 修复

- 自动更新链路加固（`update-check.js`、`self-update.js`、`UpdateDialog.jsx`）：
  - 源码部署将 `git status`、游离 `HEAD`/分支上游解析、`git fetch` 与分叉检测提前到停服务之前，前置校验失败时不再误杀在线服务；不再硬编码 `origin/main`；
  - 取消 `3847` 端口与 `127.0.0.1` 硬编码，从请求真实端口/绑定地址向脱离进程传入 `--port` / `--host`，修复非默认端口（如 `3848`）与自定义绑定地址健康检查必败的问题，并在无计划任务或无 systemd 单元时自动回退至 `doramonitor web/daemon --background` 重启；
  - 从磁盘读取更新后 `package.json` 解决 `require.cache` 导致目标版本号仍记录旧版本的问题；为 `npm install -g` 补全安装前缀（`--prefix`）推导以适配 `install-linux.sh`（`~/.local`）；Windows 改用 `cmd.exe /d /c` 消除 Node 24 `DEP0190` 警告并保留命令错误尾日志；
  - 全量覆盖 `running / fetching / installing / building / restarting` 进行中状态的并发锁与 10 分钟超时检测，并在 `spawnApply` 启动子进程前立即预写入初始状态消除首轮轮询竞态；
  - `update-check.js` 放宽回退超时至 10 秒，避免冷连接环境下 302 跳转回退来不及完成；`UpdateDialog` 补齐中英文阶段文案、重试进度重置与重新打开弹窗时续接进行中状态。
- 对端工作区面板（`peerWorkspaceSummaries` / `/api/usage/peer-workspaces`）：修复未按当前所选 `tool` 或时间范围（`range`）过滤对端工作区、以及工具标签错用筛选参数导致对端行统一显示为 `<设备名> · all` 的问题；`buildWsDaily` 随表携带 `c`（CNY 账本费用），选中对端工作区时四张概览卡（`today`/`7d`/`30d`/`all`）、估算费用与连续日历日 `每日趋势` 均与所选工作区保持一致；工作区面板与下拉选项统一随当前时间范围、设备与工具联动；工具标签页支持展示仅存在于对端同步中的工具。
- 多设备口径与详情弹窗一致性：`GET /api/usage/query` 在指定单个对端设备（`device=<对端设备名>`）时不再混入本机行存数据；`mergePeerUsage` 补齐 `resolved` 计价身份过滤并修正对端合并后 `cacheHitRate` 的计算口径（与 `inputCacheRead / (inputOther + inputCacheRead + inputCacheCreation)` 一致）；桶聚合路径下的 `recentFromRecords` 改为按相同日历日起点过滤 `7d`/`30d`；前端 `ModelInsights` 保留 Antigravity 思考/编排档位分开统计，修复全局模型筛选在合并/对端视图下 `估算费用` 误归零及 `App.jsx` 初始默认汇率残留 `7.2`（现统一为 `6.67`）的问题；当前视图 CSV 导出与展示模型列表保持一致。
- Antigravity 多端与路径适配：同一 Windows 宿主机上的 WSL 发行版已通过多设备同步（本地目录 / SSH / WebDAV）上报 `antigravity` 时，Windows 采集器会自动跳过 `\\wsl.localhost` 扫描以防双算；`sourceFiles` 纳入活动 `-wal` 与 `conversation_summaries.db`；Windows 盘符路径（`d:/...` → `D:\...`）在工作区归一化时统一格式；`pricing.js` 支持按 Antigravity 显示名（如 `Claude Opus 5.5 (High)`、`Claude Opus 4.6 (Thinking)`、`Orchestrator (Argon)`）直接匹配官方价目，确保各对端同步记录计价一致。

## [1.3.3] - 2026-11-05

### 修复

- 当日明细弹窗口径不一致：趋势图默认包含对端设备，但点开的明细只算本机，同一天的合计对不上。现在明细的合计、模型统计与工作区并入对端日汇总（对端仅同步到天粒度），小时分布与逐请求列表仍为本机数据并在界面明确标注；弹窗跟随顶部「设备」筛选。

### 变更

- 当日明细移除「逐请求明细」表格：该表格只覆盖本机且与上方合计口径不同，容易误读；逐请求明细保留在页面主列表（`detailLocalNote` 仍说明对端明细需在该设备查看）。

## [1.3.2] - 2026-11-05

### 新增

- Windows 启动脚本内置守护：`start-windows.bat` 先注册计划任务再从任务启动，注册不可用时自动回退到 `keep-alive.cmd` 循环守护（进程退出 5 秒后重启）；启动前先释放 3847 端口，避免旧实例占用导致 `EADDRINUSE` 重启死循环。

### 修复

- 模型匹配鲁棒性：价目表匹配改为阶梯式降级（直连 → 剥客户端路由前缀 `sn-`/`sd-`/`sv-` → 逐段剥尾部署名），模式化噪音（日期构建 `-1017`、上下文档位 `-512k`）剥离后保持官方价，未知词后缀剥离后降级为估算；版本段（`5`/`4.5`）与泛词（`model`/`router`/`default`）永不剥离——防止侵蚀到相邻模型的错误价格。
- `gfmodel`、`sn-glm-5-3-flash`、`sn-deepseek-v4-1-flash-1017` 等路由码不再落入 Kimi K2.6 兜底估算；`gfmodel` 补入计价映射（GLM-5.3-Flash），DeepSeek 与 GLM 正则补破折号代替点号的变体。
- 估算标识污染：`rateKeyFor` 在无价目行时不再标记 estimated（该判断应由查询时 `priceForCell` 派生），修复合约违背——补价目行后估算徽标永久无法清除的问题。
- 入库指纹未覆盖派生字段：`fingerprintOf` 现包含 `modelResolved`/`priceId`/`costEstimated`，修复身份映射或计价逻辑变更时指纹不变、旧数据永不重写的问题（此前只能靠手工递增 fp 版本号绕过）。
- `recostRecords` 现在同时重新解析模型身份：磁盘 bucket 缓存中旧解析的 `model_resolved` 也能修正，无需触碰源文件。
- `register-autostart.ps1` 不再静默吞掉注册失败（此前 `| Out-Null` 使其假报「已注册」，服务实际无守护）；失败时明确报错并以退出码 2 通知调用方回退。

## [1.3.1] - 2026-11-03

### 修复

- DeepSeek Flash 变体计价：上下文限制型(`deepseek-v4.1-flash-1017-512k`)与客户端路由前缀(`sn-deepseek-...`)此前落入 Kimi K2.6 兜底估算(高估约 5 倍)，现归入官方 Flash 价目行(与日期后缀 `-1017` 同一惯例)。

## [1.3.0] - 2026-11-03

### 新增

- **Kimi 额度支持 API Key 读取**:在额度详情页可配置 Kimi Code Console 生成的 API Key(`sk-kimi-...`,存储于 `settings.kimiApiKey`,多账号可用 `quotaAccounts[].apiKey` 按账号覆盖),配置后优先经 `https://api.kimi.com/coding/v1/usages` 以 Bearer Key 读取 5 小时/周额度,不再依赖 15 分钟即过期的 Kimi Code 登录凭证——在其他机器使用 Kimi 时额度照常可读;保存时立即实测并显示校验结果,已配置状态常驻徽标提示;API Key 在设置接口中打码,不回显明文。

## [1.2.3] - 2026-11-01

### 修复

- 自更新期间不再弹出命令行窗口:`windowsHide` 补齐至全部外部调用(netstat、taskkill、schtasks、git status、git diff),此前 `sh()` 内的调用已带而裸 `execFileSync` 调用遗漏,从无控制台的 detached 更新器拉起控制台程序时 Windows 会分配可见控制台;

### 变更

- 一键更新的"未提交修改"保护仅检查已跟踪文件(`--untracked-files=no`):未跟踪文件不受 ff-only merge 与 reset --hard 影响,不再阻断更新;已跟踪文件的未提交修改与远端分叉仍照常中止。

## [1.2.2] - 2026-11-01

- 更新过程不再弹出命令行窗口(`windowsHide`),对话框内以进度条展示实时进度;
- 自更新第二轮验证版本。

## [1.2.1] - 2026-11-01

- 自更新管线首个验证版本,内容与 1.2.0 相同(新增一键更新、版本探测数据源切换至 GitHub Releases)。

## [1.2.0] - 2026-11-01

### 新增

- **一键更新**:检测到新版本后,可在看板头部直接执行更新(自动识别源码部署或 npm 全局安装;停服务 → 拉取/安装 → 构建 → 重启服务,全程脱离进程执行并汇报进度);本地有未提交修改或与远端分叉时自动中止,不丢弃任何工作;
- 版本探测数据源改为 GitHub Releases API,提示点击直达发布说明页。

### 变更

- 隐私条款:新版本探测为唯一自动出站请求(只读、缓存 6 小时、可关闭),`docs/privacy.md` 已修订。

## [1.1.0] - 2026-11-01

### 新增

- 本地 SQLite 行存存储引擎（`node:sqlite`，WAL）：逐请求全历史持久化，聚合口径与既有实现等价（测试守护），旧版按日聚合桶一次性导入，源文件已删除的历史不丢失；
- 工作区维度用量统计：按工作区切片、来源机器与贡献工具标注、仅本机生效的别名（FR-10）；
- 多设备同步协议 v4：同步载荷附带工作区维度（键经共享盐 HMAC 哈希，目录名经 `wsNames` 明文同步——2026-11-01 所有者修订隐私条款，仅用于自建同步通道的合并视图展示）；
- 每日趋势与热力图点击下钻当日明细：小时分布、按模型/工作区分项、逐请求列表（FR-11）；
- 模型用量明细：按计价身份合并跨工具同名模型，逐请求分页明细（FR-12）；
- 统一筛选条（时间 × 工作区 × 模型）、Hero 总览卡、当前视图 CSV 导出；
- 新增 HTTP 端点：`GET /api/usage/query`、`GET /api/usage/records`、`GET /api/usage/peer-workspaces`、`GET/POST /api/workspace-aliases`；`/api/summary` 新增 `rangeModels`、`storeWorkspaces`、`storeEnabled` 字段；
- ZCode 用量工作区归属：采集器联接 `session` 表的工作目录，用量 100% 可归属；
- 文档：新增统一术语表 `docs/terminology.md`。

### 变更

- 运行环境要求提升至 Node.js 22.13+（`node:sqlite` 免实验标志的最低版本），不再支持 Node 18；
- `input_tokens` 口径修正：ZCode 的总输入按缓存组件拆分，缓存命中率反映真实情况；
- 全部文档完成书面语与专业术语规范化，新增统一术语表。

### 修复

- 双进程（daemon 与 web）并发写入 SQLite 时因缺少 busy_timeout 偶发静默失败的问题；
- 瞬态扫描失败（如 WAL 短暂不可读）会清空对应工具全部行存历史的问题；
- 工作区键解析对含连字符、下划线、点的 Kimi 工作区 id 失效的问题；
- 模型明细按计价身份筛选时触发 SQLite 聚合误用（`misuse of aggregate: MAX()`）的问题；
- 多设备合并视图下对端摘要的键名原型污染与数值类型校验缺失。

### 已知限制

- 多设备同步暂不携带工作区×模型交叉维度：选中对端工作区时，模型明细区展示本机同筛选数据并附提示；
- 逐请求明细仅为本机数据，对端明细请访问对应设备的看板；
- 大历史体量下，任一源文件变化会触发该工具的全量重折叠（后续版本将引入差量更新）。

## [1.0.2] 及更早

见 npm 发布历史与 Git 提交记录。
