# TokenPulse 文档中心

TokenPulse 是本地优先、隐私优先的 AI 编程工具全链路观测与多设备协作工作台（基于 Rust 2024 + Tauri v2 + React 19），统一支持 Claude Code、Codex、Kimi Code、Oh My Pi、Antigravity、ZCode、dsh 和 Grok Build (Cursor) 的用量、费用、官方额度、会话中心与 9 工具 MCP / Skills 管理。

## 文档导航

| 文档 | 内容 | 适合谁读 |
| --- | --- | --- |
| [统一术语表](./terminology.md) | 领域术语与规范译法对照、写作约定 | 所有读者与维护者 |
| [功能与计算方式](./features.md) | 总览、洞察、额度、会话、MCP/Skills、六分区设置、桌面快捷键与 CLI 总览 | 想快速了解全部功能的人 |
| [配色方案](./design-colors.md) | 主题语义色、工具色、图表色板与 Token 类型色约定 | 修改 UI / 图表时对照 |
| [当前架构总览](./architecture.md) | Rust Workspace 分层、SQLite WAL 账本、文件监听、RemoteNode、自动更新与 Tauri 桌面端 | 想理解项目如何运转的人 |
| [用量统计与数据源](./tools.md) | 8 款工具采集器的数据目录、Token 口径、去重规则与 WSL 探测 | 关心数字准确性的用户与开发者 |
| [计价体系](./pricing.md) | CNY 账本、内置官方价目、峰谷价、长上下文、自定义价格与模型别名 | 关心费用估算的用户 |
| [额度估算](./quota-capacity-estimation.md) | 多设备官方额度、变化曲线、四档缓存命中推算、自定义测算来源与手动校准 | 使用额度测算的用户与维护者 |
| [HTTP API](./api.md) | 本地、自动更新、RemoteNode 与 SSH 远程部署全部端点、SSE 事件与错误码 | 二次开发者 |
| [配置与设置](./configuration.md) | `~/.tokenpulse/` 配置文件、环境变量、Kimi `config.toml` 与 CC Switch | 需要精细调整的用户 |
| [会话管理](./sessions.md) | 多工具工作区、本机/远端跨设备浏览、安全脱敏预览与 Kimi 归档/删除 | 使用会话功能的人 |
| [多设备同步与远程节点](./sync.md) | SSH 一键免 sudo 部署、内置隧道、自动汇入总览/日志、远端一键升级与目录同步 | 多设备、Linux 服务器与 WSL 用户 |
| [CLI 与后台运行](./cli.md) | `tokenpulse` 子命令、后台守护、状态栏与 tmux 集成 | 终端与服务器用户 |
| [部署与运行](./deployment.md) | Windows `setup.exe`、Linux `.AppImage`/`.rpm`/`.deb`/`.tar.gz`、软件内自动更新与 SSH 远程部署 | 部署和维护服务的人 |
| [构建与发布](./release.md) | 本地门禁、全平台打包脚本、GitHub Actions 自动发布与 `SHA256SUMS.txt` | 发布维护者 |
| [开发指南](./development.md) | Rust + Vite 本地开发、质量门禁、新增工具采集器与 API 规范 | 贡献者 |
| [项目工程与设计规范](./engineering-spec.md) | 架构分层、Rust 并发安全、前端设计系统、采集/远程/发布红线与全项目审查整改清单 | 核心维护者与 AI 协作者 |
| [隐私与安全](./privacy.md) | 数据边界、凭据脱敏、回环/Origin 防护、SSH 隧道与出站请求清单 | 所有人 |
| [已知限制与注意事项](./limitations.md) | 部署、统计、计价、额度、同步与跨端互访的真实边界 | 上线、对账或排障前阅读 |

## 30 秒了解

- **全平台安装包**：直接从 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases) 下载 Windows `setup.exe`，或 Linux `.AppImage`（通用免安装桌面端）、`.deb`、`.rpm`、`.tar.gz`，均内置软件内 SHA-256 校验更新。
- **零门槛多机联动**：在「设置 → 多设备与远程」中填写 SSH 地址即可免 `sudo` 一键安装并启动远程 Linux 服务端（支持直连与内置加密隧道），自动汇入总览、洞察、额度、逐笔请求日志、会话与 MCP/Skills，后续本机升级后还可一键同步升级远端服务。
- **只读采集 + 隐私默认**：默认仅监听 `127.0.0.1` 回环地址，写接口强制 `Origin` 校验，所有账本与配置均保存在 `~/.tokenpulse/`（自动无损迁移历史 `~/.doramonitor-rewrite/`），永不上传提示词或明文密钥。

其他入口：[中文 README](../README.md) · [英文 README](../README.en.md) · [更新日志](../CHANGELOG.md) · [MIT 许可证](../LICENSE)
