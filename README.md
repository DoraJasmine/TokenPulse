# DoraMonitor

[![许可证：MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![平台](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-blue)](#环境要求)

[English](./README.en.md) · **简体中文**

**支持 Windows 和 Linux（包括 WSL）。** 本地、隐私优先的 AI 编码工具用量看板。统一展示 Token、API 刊例价等效费用、缓存命中率、额度窗口、会话与多设备用量，同时提供 Web UI 和命令行。

![DoraMonitor 看板](./assets/screenshot.png)

## 支持的工具

| 工具 | 本地数据源 | 统计内容 |
| --- | --- | --- |
| Kimi Code | `~/.kimi-code/sessions/**/wire.jsonl` | Token、费用、5h/周额度 |
| Codex | `~/.codex/sessions/**` 与归档 rollout | Token、费用、额度快照 |
| Claude Code | `~/.claude/projects/**/*.jsonl` | Token、费用 |
| Oh My Pi（omp） | `~/.omp/agent/sessions/**`（兼容旧 `~/.pi/agent`） | Token、费用 |
| Gemini CLI | Gemini 设置与 OpenTelemetry 导出 | Token、工具事件 |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/conversations/*.db`（含 WSL 各发行版） | Token、费用 |
| ZCode | `~/.zcode/cli/db/db.sqlite` | Token、费用 |
| QoderCN IDE | QoderCN `local.db` | Token |
| QoderCN CLI | `~/.qoder-cn/projects/**/*.jsonl` | Credits |
| dsh | `~/.dsh/sessions/**` | Token、费用 |
| Cursor | cursor.com 账号用量接口（本机 Cursor 登录态） | Token（仅账号级每日总量，需 Windows） |

某个工具不存在或数据损坏时，不影响其他工具。SQLite 均以只读方式打开。

## 环境要求

- Node.js **22.13+**（22.13/23.4 起 `node:sqlite` 免实验 flag），推荐 **24.x**；22.5+ 原生 zstd。
- 旧版 Node 不受支持；压缩会话使用包内 `fzstd` 回退。
- 不需要数据库服务、Rust 工具链或管理员权限。

## 安装与启动

```bash
npm install -g doramonitor
doramonitor
```

访问 <http://127.0.0.1:3847>。npm 包已包含构建好的 Web UI，无需手动构建。

源码运行：

```bash
git clone https://github.com/DoraJasmine/DoraMonitor.git
cd DoraMonitor
npm run deploy
npm start
```

`npm run deploy` 会检查 Node、安装锁定依赖并构建前端；也可使用 `npm run deploy -- --background` 在部署后后台启动，或用 `--skip-install` 只重新构建。前端开发使用 `npm run dev`，会同时启动 API 和 Vite 热更新。

## 一键安装、静默启动与自启

Linux（包括 WSL）使用用户级安装器，无需 sudo；`--with-web` 注册 systemd 用户服务，`--start` 安装后立即启动：

```bash
bash scripts/install-linux.sh --with-web --start
```

Windows 使用 PowerShell 安装器，注册隐藏登录任务并立即启动：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-windows.ps1 -WithWeb -Start
```

两个安装器都只使用 nodejs.org 与 npm 官方源，不包含私人同步配置，并支持没有预装 Node.js 的环境。安装后如提示找不到 `doramonitor`，请重开终端；Windows 也可显式运行 `doramonitor.cmd`。

已有安装可手动后台启动 Web 和 daemon：

```bash
doramonitor daemon --background
doramonitor web --background --no-open
```

Windows 还可双击 `scripts/start-windows.bat` 同时启动两者，或单独运行 `scripts/register-autostart.ps1` 注册登录自启。Linux 的 systemd 单元为 `doramonitor-web.service` 和 `doramonitor-daemon.service`。

默认仅监听本机回环地址。修改监听地址前请阅读[部署与故障排查](./docs/deployment.md)。

## 命令行

```text
doramonitor [web]                 启动 Web 看板
doramonitor web -d --no-open     后台启动且不打开浏览器
doramonitor status                输出单行用量摘要
doramonitor daemon                状态缓存与周期同步守护进程
doramonitor sync                  立即同步
doramonitor tools                 列出检测到的工具和数据目录
doramonitor stop                  停止 daemon
doramonitor --help                查看全部参数
```

## 主要功能

- **总览首页**（T3 Code 风格）：时间五档 **今天 / 近 24 小时 / 近 7 天 / 近 30 天 / 全部**（与洞察跨页同步筛选），费用 / token / 限制三指标，工具排行（品牌图标 + 缓存命中率）、按工具叠加面积图、缓存节省与按类型 token 分段条。
- **洞察页**：多选工具·设备·工作区·模型；热力与每日趋势（按模型 / 按工具）；点日期筛选下方请求日志 / 工具 / 模型三表；模型行可下钻明细与 CSV 导出。
- **图窗上限 90 本地日历日**：选「全部」时热力与趋势只画最近 90 天；KPI、三表与总览合计仍为全历史。
- 普通输入、模型输出、缓存读取、缓存创建 Token 及各模型缓存命中率。
- 官方定价链接、自定义价格、USD/CNY 展示与内部统一人民币账本。
- Kimi/Codex/Antigravity 额度窗口、按账号控制首页卡片显示，以及明确标注为推测值的等效额度估算。
- Kimi 额度可配置 Kimi Code Console 的 API Key（`sk-kimi-...`）读取，无需保持 Kimi Code 登录。
- 跨客户端模型归属、客户端限定开关、手动测算、区间实际用量和完整历史。
- 工作区用量统计与筛选（按来源机器与贡献工具标注）；同步协议 **v7** 对端工作区请求明细。
- Kimi 会话与工作区管理，安全预览会脱敏疑似凭据。
- `/sync` 设置页支持可选 SSH/WebDAV/本地目录同步，展示配置完整性、最近同步结果和对端设备，并包含用于额度估算的一分钟 Token 桶。

等效额度与 API 刊例价金额都不是厂商账单，也不代表官方承诺的套餐上限。

## 隐私

只读取模型、时间、Token 等用量元数据，不读取提示词、回复、代码或 Provider 凭据。服务默认绑定 `127.0.0.1`，不开放 CORS。多设备上传必须显式配置才会启用。唯一例外是 Cursor：它不写任何本地用量，只能用本机登录会话令牌向 cursor.com 官方接口取数（令牌仅存在于采集进程内存，不落盘、不写日志）。详见[隐私与安全](./docs/privacy.md)。

## 文档

- [文档中心](./docs/README.md)
- [功能与计算方式](./docs/features.md)
- [项目需求（PRD）](./docs/product-requirements.md)
- [架构重构方案](./docs/architecture-refactor-plan.md)与[数据迁移方案](./docs/data-migration-plan.md)
- [当前架构](./docs/architecture.md)
- [用量统计与工具数据源](./docs/tools.md)
- [配置](./docs/configuration.md)
- [计价与价目表](./docs/pricing.md)
- [额度估算](./docs/quota-capacity-estimation.md)
- [已知限制与注意事项](./docs/limitations.md)
- [部署](./docs/deployment.md)
- [npm 发布检查](./docs/release.md)
- [开发指南](./docs/development.md)

## 验证与贡献

```bash
npm test
npm run build
npm pack --dry-run
```

CI 在 Ubuntu、Windows 和 Node 22/24 组合上执行相同检查。新增工具采集器的约定见[开发指南](./docs/development.md)。

## 许可证与来源

MIT。本项目由 [kimicode-dashboard](https://github.com/JochenYang/kimicode-dashboard) 二次开发并进行了大量重构。保留 Jochen 原版权与 MIT 许可；DoraMonitor 版权及来源说明见 [LICENSE](./LICENSE) 和 [NOTICE](./NOTICE)。
