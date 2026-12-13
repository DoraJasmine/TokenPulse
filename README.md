<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>面向多工具、多设备的本地 AI 编程观测与资产工作台</strong><br />
  纯 Rust 2024 + Tauri v2 原生桌面客户端与无头服务端：把本机、WSL 与远程 Linux 服务器上的所有 AI 编程用量、费用、官方额度、会话历史与 MCP / Skills 资产，汇聚到同一个极速、私密、离线可控的界面里。
</p>

<p>
  <a href="https://github.com/DoraJasmine/TokenPulse/releases/latest">
    <img src="https://img.shields.io/github/v/release/DoraJasmine/TokenPulse?style=flat-square&color=2563eb&label=Release" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Rust-2024-ea580c?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" />
  <img src="https://img.shields.io/badge/Tauri-v2-0ea5e9?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20WSL-6366f1?style=flat-square" alt="Platforms" />
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#为什么选择-tokenpulse">核心优势</a> ·
  <a href="#界面实览">界面实览</a> ·
  <a href="#支持的-ai-编程工具">支持工具</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#文档导航">文档索引</a>
</p>

<br />

<img src="assets/screenshot.png" alt="TokenPulse 总览工作台" width="100%" />

</div>

---

## 为什么选择 TokenPulse？

当你同时在桌面端、WSL 与多台远程 Linux 开发机上切换使用 Claude Code、Codex、Kimi Code、Antigravity、ZCode 等工具时，用量分散、费用难算、额度摸黑、会话散落、MCP/Skills 反复复制是最常见的痛点。

TokenPulse 从底层原生架构出发，把「本地观测、多机协同、额度测算与扩展管理」做成开箱即用的单一工作台：

| 核心能力 | TokenPulse 的实现方式 |
| :--- | :--- |
| **极速纯原生架构** | Rust 2024 后端 + Tauri v2 桌面外壳 + SQLite WAL 增量账本，**零 Node.js 运行时依赖**，单二进制秒级启动，静默低占用驻留系统托盘。 |
| **实时重算精准账本** | 只读增量解析 8+ 工具原生日志，按请求级元数据入库；查询时动态套用最新单价、汇率、缓存读写折算与模型别名，**历史账本永不因改价失真**。 |
| **SSH 一键免 sudo 远程部署** | 无需手工登录服务器装包或放行防火墙端口：填写 SSH 主机信息后自动探测架构、免 sudo 部署至 `~/.local/bin/tokenpulse`、配置随机令牌并建立**内置自动保活加密隧道**；远端无外网也可经本机缓存包推送。 |
| **真·多设备自动汇总** | 已连接的远程设备默认每 60 秒自动拉取只读摘要，直接汇入总览趋势、90 天热力图、工作区排行、实时额度与**带「设备」来源列的请求日志**；支持版本比对与**一键升级远端服务**。 |
| **官方额度 + 容量反推** | 原生追踪 Codex / Kimi Code / Antigravity 5h 与 7d 窗口，按 `85% / 90% / 95% / 98%` 四档缓存命中率反推 100% 满窗等效容量，支持**自定义测算来源（任意设备 × 工具组合）**。 |
| **统一会话与 9 工具扩展矩阵** | 跨设备浏览会话记录、脱敏全文阅读与一键复制恢复命令；矩阵化管理全局 / 项目级 MCP（含 JSON-RPC / HTTP 连通性探测）与跨工具 Skills 分发，写入前自动备份。 |
| **全平台打包与软件内自更新** | 覆盖 Windows NSIS 安装包、Linux `.AppImage` / `.rpm` / `.deb`（桌面版 + 无头版）与 `.tar.gz`，全量校验 `SHA256SUMS.txt`；内置断点续传更新器与平滑自动重启。 |
| **默认零泄露安全边界** | 主服务仅绑定 `127.0.0.1`、强制 `Host` 与写接口 `Origin` 校验、绝不向前端明文回显 API Key / 密码、不落盘完整提示词，远端只读端口物理隔离且强制 Bearer Token 鉴权。 |

---

## 支持的 AI 编程工具

| 工具 | Token / 费用采集 | 官方实时额度 | 会话阅读与管理 | MCP 矩阵管理 | Skills 矩阵管理 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅（全局 + 项目级） | ✅ |
| **Codex (OpenAI)** | ✅ | ✅（5h / 7d） | ✅ | ✅（TOML） | ✅ |
| **Kimi Code** | ✅ | ✅（5h / 7d） | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅（Hub RPC） | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | ✅ | ✅（全局 + 项目级） | ✅ |
| **ZCode** | ✅ | — | ✅ | ✅ | ✅ |
| **dsh** | ✅ | — | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | — | ✅ | ✅ | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> Windows 上同时支持自动发现 WSL 发行版日志目录，并智能跳过已被远程节点覆盖的 WSL 实例，避免跨端重复计费。

---

## 界面实览

### 1. 深度洞察、90 天活跃热力图与多设备请求日志
支持按工具、设备、工作区、模型与自定义日期区间多维下钻；同屏呈现 90 天活跃热力图、本区间官方额度消耗归因、多模型堆叠 / 非堆叠趋势图，以及带独立「设备」来源列与 CSV 导出的请求明细日志。

<img src="assets/screenshot-insights.png" alt="TokenPulse 深度洞察与热力图" width="100%" />

### 2. 多设备官方额度观测与等效容量测算
聚合本机与远程节点的实时官方额度卡片，未配置凭据的工具自动收敛为紧凑提示卡片；变化趋势曲线与容量测算面板默认折叠，让下方的「额度配置」与自定义测算来源（按设备 + 工具粒度自由勾选）触手可及。

<img src="assets/screenshot-quota.png" alt="TokenPulse 官方额度观测与测算" width="100%" />

### 3. SSH 一键免 sudo 远程部署与远端服务一键升级
在「设置 → 多设备与远程」中直接添加任意 Linux / WSL 开发机，自动完成探测、免 sudo 安装、内置 SSH 隧道保活与用量摘要汇总；当本机升级新版本时，界面自动识别旧版本远端节点并支持单台或批量一键升级。

<img src="assets/screenshot-sync.png" alt="TokenPulse 多设备直连、SSH 隧道与远端服务升级" width="100%" />

### 4. 跨设备统一会话中心
按设备、工具、归档状态与关键字统一检索所有 AI 编程会话，进入全宽详情页脱敏浏览完整对话，并支持一键复制原生续聊命令（如 `claude --resume`、`codex resume`）。

<img src="assets/screenshot-sessions.png" alt="TokenPulse 跨设备会话中心" width="100%" />

### 5. 9 工具 MCP 与 Skills 资产矩阵
一份配置跨工具启停、编辑、克隆与导入：左侧集中管理全局 / 项目级 MCP 并实时做协议健康检查，右侧可视化分发共享 Skills 并在每次修改前自动备份配置。

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-mcp.png" alt="MCP 服务器矩阵" width="100%" />
      <p align="center"><sub>全局 / 项目级 MCP 矩阵与连通性探测</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-skills.png" alt="Skills 跨工具矩阵" width="100%" />
      <p align="center"><sub>跨工具 Skills 矩阵、目录导入与一键分发</sub></p>
    </td>
  </tr>
</table>

### 6. 原生桌面体验、关于页与软件内自更新
提供原生自定义标题栏、可自动收缩侧边栏、`Ctrl+K` 全局命令面板、深浅色主题切换、中英双语、系统托盘驻留，以及集成环境诊断复制与断点续传更新器的「关于」页面。

<img src="assets/screenshot-about.png" alt="TokenPulse 关于页与软件内更新器" width="100%" />

---

## 快速安装

前往 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases/latest) 下载对应平台的预编译安装包（每次发布均附带 `SHA256SUMS.txt` 校验清单）：

| 平台 | 推荐安装包 | 适用场景 |
| :--- | :--- | :--- |
| **Windows (x64)** | `TokenPulse-<ver>-x64-setup.exe` | 桌面端安装向导（NSIS，支持静默自更新、可选开机自启与桌面快捷方式） |
| **Linux 通用桌面 (x64)** | `TokenPulse-<ver>-x86_64.AppImage` | 免安装跨发行版运行（Arch / Fedora / Ubuntu / Debian / openSUSE 通用） |
| **Fedora / RHEL / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | RPM 系原生桌面安装包 |
| **Debian / Ubuntu 桌面** | `tokenpulse_<ver>_amd64.deb` | DEB 系原生桌面安装包 |
| **Linux 无头服务器 / WSL** | `tokenpulse-headless_<ver>_amd64.deb` 或 `.tar.gz` | 无 GUI 的远程服务器 / WSL 节点（或直接由本机桌面端 SSH 一键免 sudo 自动部署） |

### 常用启动方式

```bash
# Linux AppImage
chmod +x TokenPulse-*.AppImage
./TokenPulse-*.AppImage

# Debian / Ubuntu 桌面版
sudo apt install ./tokenpulse_*_amd64.deb

# Fedora / RHEL 桌面版
sudo dnf install ./tokenpulse-*-1.x86_64.rpm

# 无头服务端（单二进制 tar.gz）
tar -xzf tokenpulse-headless-*-linux-x86_64.tar.gz
./tokenpulse serve --port 3847
```

### 从源码构建

前置依赖：Rust 1.85+（Edition 2024）、Node.js 20+（构建前端；运行时无需 Node）。

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. 构建前端静态资源（内嵌至 Rust 二进制）
npm --prefix frontend ci
npm --prefix frontend run build

# 2. 构建并运行无头单二进制服务端（Web UI 位于 http://127.0.0.1:3847）
cargo run --release -p dm-cli -- serve --open

# 3. 或构建原生 Tauri v2 桌面客户端
cargo tauri build
```

### 桌面端快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+K` | 打开全局命令面板（跳转页面、切换工具、触发操作） |
| `Ctrl+1` ~ `Ctrl+6` | 快速切换 总览 / 洞察 / 额度 / 会话 / MCP & Skills / 设置 |
| `Ctrl+,` | 快速打开设置 |
| `R` | 立即刷新当前视图并触发增量采集 |

---

## 系统架构

TokenPulse 采用 Cargo Workspace 分层设计，所有核心逻辑由纯 Rust 驱动，前端静态资产编译期直接内嵌，桌面与无头模式共享同一套本地 HTTP / SSE 引擎：

```mermaid
flowchart LR
  subgraph Sources["本地 & WSL 日志与配置源"]
    Logs["8+ AI 工具 JSONL / SQLite / JSON 日志"]
    Ext["9 工具 MCP & Skills 配置文件"]
    Official["官方额度接口 (Codex / Kimi / Antigravity)"]
  end

  subgraph Core["Rust 2024 核心引擎"]
    Collect["dm-collect\n增量扫描与会话解析"]
    Pricing["dm-pricing\n实时重算与模型别名"]
    Store["dm-store\nSQLite WAL 账本与游标"]
    Sync["dm-sync\n多机摘要同步与隐私过滤"]
    Server["dm-server\nAxum Loopback API / SSE\nSSH 部署 / 隧道 / 自更新"]
  end

  subgraph Surface["交互与远程协同"]
    Desktop["Tauri v2 桌面客户端\n托盘 / 窗口记忆 / React 19 UI"]
    Remote["远程只读节点\nBearer Token / 自动聚合 / 一键升级"]
  end

  Logs --> Collect --> Store
  Pricing --> Store
  Store --> Server
  Ext --> Server
  Official --> Server
  Sync <--> Server
  Server <--> Desktop
  Server <-->|"SSH 加密隧道 / 直连"| Remote
```

| Crate / 目录 | 职责 |
| :--- | :--- |
| `crates/dm-core` | 领域模型、数据目录与路径解析（`~/.tokenpulse/`）、脱敏与格式化工具 |
| `crates/dm-pricing` | 模型价格目录、汇率换算、模型别名解析、自定义单价与查询期实时重算 |
| `crates/dm-collect` | 8+ 工具增量扫描器、WSL 发现、会话全文解析、官方额度与容量测算、9 工具 MCP / Skills 读写 |
| `crates/dm-store` | SQLite WAL 全量账本、增量游标、分页聚合查询与自动迁移 |
| `crates/dm-sync` | Local / WebDAV / SSH 摘要同步、隐私预设过滤与双源 `PeerCache` |
| `crates/dm-server` | Loopback Axum HTTP/SSE 服务、远程只读节点、SSH 一键免 sudo 部署器、内置隧道保活与跨平台自更新器 |
| `crates/dm-cli` | `tokenpulse` 单二进制 CLI（服务端、统计、同步、远程管理、诊断与导出） |
| `src-tauri/` | Tauri v2 桌面入口、系统托盘、单实例锁、原生标题栏与窗口记忆 |
| `frontend/` | React 19 + TypeScript + Tailwind CSS v4 + ECharts 现代化桌面界面 |

---

## CLI 速查

```bash
tokenpulse serve --port 3847 --open         # 启动本地工作台并打开浏览器
tokenpulse scan                             # 执行增量采集并写入本地 SQLite 账本
tokenpulse stats --range 7d --by model      # 终端查看最近 7 天按模型聚合统计
tokenpulse sync status                      # 查看多设备摘要同步状态
tokenpulse remote enable --bind 127.0.0.1   # 启用远程只读节点并生成配对令牌
tokenpulse export --format csv              # 导出请求级账本（JSON / CSV）
tokenpulse doctor                           # 检查本地数据源、权限与环境健康度
```

完整参数与环境变量清单见 [CLI 参考](docs/cli.md) 与 [配置指南](docs/configuration.md)。

---

## 文档导航

所有文档均已按最新 TokenPulse 架构完整维护：

- [文档总目录](docs/README.md) · [功能全景说明](docs/features.md) · [术语说明](docs/terminology.md)
- [系统架构设计](docs/architecture.md) · [多设备同步与 SSH 远程部署](docs/sync.md) · [官方额度与等效容量测算](docs/quota-capacity-estimation.md)
- [支持工具与路径对照](docs/tools.md) · [模型定价与实时重算](docs/pricing.md) · [会话阅读与恢复机制](docs/sessions.md)
- [部署与打包说明](docs/deployment.md) · [版本发布与校验流程](docs/release.md) · [本地开发指南](docs/development.md)
- [配置与环境变量](docs/configuration.md) · [HTTP / SSE API 参考](docs/api.md) · [CLI 命令参考](docs/cli.md)
- [隐私与安全边界](docs/privacy.md) · [已知边界与限制](docs/limitations.md) · [更新日志](CHANGELOG.md)

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
