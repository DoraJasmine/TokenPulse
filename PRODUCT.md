# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

使用多种 AI 编码工具、需要了解本机及多设备 Token、费用和额度情况的开发者。用户同时使用浏览器和 Windows 桌面客户端，希望两种形态并存并共享数据与设置。

## Product Purpose

DoraMonitor 是本地、隐私优先的 AI 编码工具用量看板，统一展示 Token、API 刊例价等效费用、缓存命中率、额度窗口、会话与多设备用量。成功意味着用户可以在不重传提示词、回复或代码的前提下理解用量，并完成计价、同步和显示设置。

## Positioning

直接读取各 AI 工具的本地用量元数据，以 Node.js 采集与 SQLite 为唯一业务核心，同时提供 Web、CLI 和 Tauri 桌面壳。桌面与浏览器可附着同一回环后台，而不是两套独立统计系统。

## Operating Context

- Web 使用顶部导航，适合浏览器地址栏与多标签使用；
- Windows 桌面使用原生窗口、托盘和常驻后台，需要更紧凑的顶部菜单栏与独立内容滚动，避免重复窗口标题中的 Logo 和低效侧栏；
- 设置工作覆盖显示、价目、同步、工具可见性、后台连接、项目链接与许可信息；
- 数据留在 `~/.doramonitor`，默认后台仅绑定 `127.0.0.1`。

## Capabilities and Constraints

- 支持总览、洞察、额度、工具管理、价目表、同步和统一设置中心；
- 旧 `/prices`、`/sync` 深链继续可用，并映射到设置中心对应分组；
- 设置页必须复用既有价目和同步业务实现，不复制保存逻辑；
- 桌面和 Web 可调整布局与交互，但共享 API、数据模型、主题与功能；
- 项目介绍包含 GitHub、Release、文档、Issue、MIT/NOTICE 和隐私说明；
- 桌面连接页展示 owned/attached、API origin 和应用/后台版本，不展示凭据。

## Brand Commitments

保留 DoraMonitor 名称、现有 Logo、深色/浅色主题、克制的面板式看板视觉和中英文文案。桌面不重复展示原生窗口标题已有的 Logo，但不改变品牌本身。

## Evidence on Hand

- `README.md` 与 `docs/` 中的功能、隐私、架构和许可说明；
- `assets/doramonitor.ico`、`assets/screenshot.png`；
- `web/src/App.jsx` 的现有顶部导航；
- `web/src/pages/PricesPage.jsx` 和 `web/src/pages/SyncSettingsPage.jsx` 的现有设置实现；
- `LICENSE` 与 `NOTICE`。

## Product Principles

- 本地与隐私优先，不读取提示词、回复、代码或 Provider 凭据；
- 同一业务核心，多客户端并存；
- 布局服从使用场景，而不是把网页机械缩进桌面窗口；
- 设置集中且可发现，同时保留旧链接与既有工作流；
- 事实与统计口径优先于装饰。
