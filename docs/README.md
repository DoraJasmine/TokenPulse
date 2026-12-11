# TokenPulse 文档中心

TokenPulse 是本地优先、隐私优先的 AI 编程工具观测工作台（基于 Rust 2024 + Tauri v2 + React 19），统一支持 Kimi Code、Codex、Claude Code、Oh My Pi、Antigravity、ZCode、dsh 和 Grok Build (Cursor) 的用量、费用、额度、会话与 9 工具 MCP/Skills 管理。

## 文档导航

| 文档 | 内容 | 适合谁读 |
| --- | --- | --- |
| [统一术语表](./terminology.md) | 领域术语与规范译法对照、写作约定 | 所有读者与维护者 |
| [功能与计算方式](./features.md) | 总览、洞察、额度、会话、MCP/Skills、五分区设置与 CLI 总览 | 想快速了解全部功能的人 |
| [配色方案](./design-colors.md) | Cornflower 主题语义色、工具色、图表与 Token 类型色约定 | 修改 UI / 图表时对照 |
| [当前架构总览](./architecture.md) | Rust Workspace 分层、SQLite 账本、文件系统监控、Tauri 桌面端与 React 前端 | 想理解项目如何运转的人 |
| [用量统计与数据源](./tools.md) | 8 款工具采集器的数据目录、Token 口径、去重规则与 WSL 探测 | 关心数字准确性的用户与开发者 |
| [计价体系](./pricing.md) | CNY 账本、内置官方价目、峰谷价、长上下文、自定义价格与模型别名 | 关心费用估算的用户 |
| [额度估算](./quota-capacity-estimation.md) | 跨客户端归属、四档缓存命中推算、定期测算与手动校准 | 使用额度测算的用户与维护者 |
| [HTTP API](./api.md) | 本地与 RemoteNode 全部端点、参数、SSE 事件与错误码 | 二次开发者 |
| [配置与设置](./configuration.md) | `~/.doramonitor-rewrite/` 配置文件、环境变量、Kimi `config.toml` 与 CC Switch | 需要精细调整的用户 |
| [会话管理](./sessions.md) | 多工具工作区、本机/对端跨设备浏览、安全脱敏预览与 Kimi 归档/删除 | 使用会话功能的人 |
| [多设备同步](./sync.md) | SSH/WebDAV/本地目录同步、RemoteNode 实时直连、脱敏清单与 CC Switch 桥接 | 多设备与 WSL 用户 |
| [CLI 与后台运行](./cli.md) | `tokenpulse` 子命令、后台守护、状态栏与 tmux 集成 | 终端与服务器用户 |
| [部署与运行](./deployment.md) | Windows（默认 `D:\TokenPulse\bin`）、Linux/WSL systemd 服务与故障排查 | 部署和维护服务的人 |
| [构建与发布](./release.md) | 本地门禁、Release 构建、GitHub Release 与升级验证 | 发布维护者 |
| [开发指南](./development.md) | Rust + Vite 本地开发、质量门禁、新增工具采集器与 API 规范 | 贡献者 |
| [隐私与安全](./privacy.md) | 数据边界、凭据脱敏、回环/Origin 防护与出站请求清单 | 所有人 |
| [已知限制与注意事项](./limitations.md) | 部署、统计、计价、额度、同步与跨端互访的真实边界 | 上线、对账或排障前阅读 |

## 30 秒了解

- **原生运行**：桌面端直接运行 `TokenPulse.exe`（支持托盘常驻与单实例唤起）；无头/服务器/WSL 运行 `tokenpulse web -d -p 3847` 或 `tokenpulse-web.service`。
- **只读采集 + 隐私默认**：默认仅监听 `127.0.0.1` 回环地址，不上传提示词或密钥；多设备同步与跨端 RemoteNode 均需显式启用。
- **安装脚本**：
  - Windows：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start`（有 D 盘默认装到 `D:\TokenPulse\bin`）
  - Linux / WSL：`bash scripts/install-linux.sh --with-web --port 3847 --start`（安装到 `~/.local/bin/tokenpulse`，附兼容软链 `doramonitor`）
- **历史归档**：旧版 Node.js 实现（DoraMonitor v1）完整归档在 Git Tag `legacy-node-v1`；历史重写设计文档见 `docs/rewrite-*.md` 等归档文件。

其他入口：[中文 README](../README.md) · [英文 README](../README.en.md) · [MIT 许可证](../LICENSE) · [来源与署名](../NOTICE)
