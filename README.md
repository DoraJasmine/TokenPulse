<div align="center">
  <img src="assets/tokenpulse.svg" width="84" height="84" alt="TokenPulse Logo" />
  <h1>TokenPulse</h1>
  <p>本地优先、隐私优先的 AI 编程工具用量、费用、额度、会话与 MCP/Skills 观测工作台</p>
  <p><a href="README.en.md">English</a> · 简体中文 · <a href="docs/README.md">完整文档中心</a></p>
</div>

---

## 核心特性

- **Rust 2024 + Tauri v2 原生架构**：单文件原生后端（`dm-server` / `tokenpulse-cli`）与轻量桌面端（`TokenPulse.exe`，支持系统托盘与单实例唤起），前端 React 19 + Tailwind CSS 产物直接内嵌，运行时零 Node.js 依赖。
- **8 款 AI 编程工具增量采集与设备归属**：统一采集 Claude Code、Codex、Kimi Code、Grok Build (Cursor)、Antigravity、ZCode、dsh、Oh My Pi 的增量账本（`usage.sqlite3`），按工作区与设备来源（本机、WSL2 发行版、同步对端）清晰标注。
- **实时用量、费用与缓存分析**：内置 CNY 单一账本与 CNY/USD 双向切换，支持自定义价格覆盖、模型显示别名与 `models.dev` 价目检索；提供总览、90 天活动热力图、自适应小时/按日趋势图、工作区切片与逐笔请求日志。
- **官方额度与等效容量测算**：实时拉取与后台采样 Kimi / Codex / Antigravity 官方额度窗口，展示剩余百分比与重置倒计时，并按 85%/90%/95%/98% 缓存命中档推算等效容量与支持手动校准。
- **多工具会话中心与跨设备直连浏览**：按工作区与时间浏览本机及配对对端（如 Windows 直连 WSL2）的会话历史，点击进入全宽对话详情页，支持站内搜索、目录大纲、安全脱敏 Markdown 渲染及 Kimi 会话归档/恢复/删除。
- **9 工具 MCP 与 Skills 统一矩阵**：跨 9 款 AI 编程工具统一管理全局与项目级 MCP Server 和 Skills，支持一键开关、JSON-RPC/HTTP 连通性探活、本地目录导入、同步清单只读预览与自动备份。
- **五分区设置中心**：`/settings` 集中管理「常规与显示」「价格与汇率」「工具与 WSL」「多设备同步与跨端互访」「Kimi 配置与 CC Switch 联动」，所有修改即时生效并带内联校验与高危操作二次确认。
- **隐私与安全红线**：本地 HTTP 服务仅绑定 `127.0.0.1` 回环地址；写接口强制校验 `Origin`；HTTP GET 永不回传明文密码/Token/API Key；向后兼容历史 `~/.doramonitor` 数据与 `doramonitor` 命令别名。

## 快速开始

### 前置依赖（仅源码编译时需要）

- Rust `1.85+`（Edition 2024）
- Node.js `22.13+`（仅用于构建 `frontend/dist`）

### Windows

```powershell
# 打包标准 Windows 安装向导（生成 target\release\TokenPulse-2.8.10-x64-setup.exe）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-setup-windows.ps1

# 或直接一键编译并安装（有 D 盘时默认安装到 D:\TokenPulse\bin，可用 -InstallDir 自定义）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start

# 启动桌面客户端（TokenPulse.exe）
.\scripts\start-windows.ps1

# 或双击启动
scripts\start-windows.bat

# 以无窗口 Web 服务模式后台启动（默认 http://127.0.0.1:3847）
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
```

### Linux / WSL2

```bash
# 一键编译安装到 ~/.local/bin/tokenpulse（自动创建兼容软链 doramonitor）并注册 systemd 用户服务
bash scripts/install-linux.sh --with-web --port 3847 --start

# 或打包 Ubuntu/Debian .deb 安装包（自动检测 GUI 环境；支持 --desktop / --headless）
bash scripts/build-deb-linux.sh

# 手动后台启停与状态检查
bash scripts/start-linux.sh -d -p 3847
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

## 常用 CLI 命令

```bash
tokenpulse                      # 默认启动本地 Web 服务（http://127.0.0.1:3847）
tokenpulse web -p 3848 -d       # 后台启动并监听 3848 端口
tokenpulse status               # 输出 JSON 格式运行态与账本诊断
tokenpulse status --style plain # 输出单行摘要（也支持 --style tmux）
tokenpulse stop                 # 优雅停止后台运行的 TokenPulse 服务
tokenpulse tools                # 离线探测本机 AI 工具与扩展目录
tokenpulse sync status          # 查看多设备同步状态与对端缓存
tokenpulse sync run             # 触发一次立即同步
tokenpulse ccswitch status      # 查看 CC Switch 桥接水位与状态
tokenpulse usage summary --range 7d   # 离线查询本地账本聚合 JSON
```

## 文档导航

完整中文文档位于 [`docs/README.md`](docs/README.md)：

| 主题 | 文档 |
| --- | --- |
| 架构与数据流 | [docs/architecture.md](docs/architecture.md) · [docs/design-colors.md](docs/design-colors.md) |
| 功能与口径 | [docs/features.md](docs/features.md) · [docs/tools.md](docs/tools.md) · [docs/pricing.md](docs/pricing.md) · [docs/quota-capacity-estimation.md](docs/quota-capacity-estimation.md) |
| 会话、同步与设置 | [docs/sessions.md](docs/sessions.md) · [docs/sync.md](docs/sync.md) · [docs/configuration.md](docs/configuration.md) |
| CLI、部署与开发 | [docs/cli.md](docs/cli.md) · [docs/deployment.md](docs/deployment.md) · [docs/api.md](docs/api.md) · [docs/development.md](docs/development.md) · [docs/release.md](docs/release.md) |
| 隐私、术语与边界 | [docs/privacy.md](docs/privacy.md) · [docs/terminology.md](docs/terminology.md) · [docs/limitations.md](docs/limitations.md) |

> 历史 Node.js 版本（DoraMonitor v1）已完整归档于 Git Tag `legacy-node-v1`。新版数据目录默认位于 `~/.tokenpulse/`（若检测到历史 `~/.doramonitor-rewrite/` 将在启动时自动无损迁移），并继续兼容读取历史 `~/.doramonitor/` 设备身份。

## License

MIT — 见 [LICENSE](LICENSE)。
