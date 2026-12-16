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
| **SSH 一键远程部署与多端配对** | 支持自动读取本机 `~/.ssh/config` 主机与带口令加密私钥（自动授权专用无口令密钥 `tokenpulse_ed25519`，不改原私钥）；对 Linux 自动探测架构、免 sudo 部署至 `~/.local/bin/tokenpulse` 并建立**内置加密隧道**，对 Windows 仅启动约 20 MB 内存的轻量无头 `tokenpulse-cli`（无需常驻重型桌面端）。 |
| **真·多设备自动汇总** | 每台设备可分别控制「连接与同步」和「在各页面显示」。断连保留历史，隐藏可在设置中恢复。已连接的远程设备默认每 15 秒自动拉取只读摘要，直接汇入统一「用量」页的趋势与排行、90 天热力图、工作区切片、实时额度与**带「设备」来源列的请求日志**；支持版本比对与**一键升级远端服务**。 |
| **官方额度 + 容量反推** | 原生追踪 Codex（含官方重置卡数量与到期分布）/ Kimi Code / Antigravity 5h 与 7d 窗口，自动识别会员等级徽章（Ultra 5x/20x、Pro、Trial、Allegretto 等）并按验证账号严格隔离或合并跨设备同账号；按 `85% / 90% / 95% / 98%` 四档缓存命中率反推满窗等效容量，支持**自定义测算来源（任意设备 × 工具组合）**。 |
| **统一会话与 9 工具扩展矩阵** | 跨设备浏览会话记录、脱敏全文阅读与一键复制恢复命令；矩阵化管理全局 / 项目级 MCP（含 JSON-RPC / HTTP 连通性探测）与跨工具 Skills 分发，写入前自动备份。 |
| **全平台打包与软件内自更新** | 覆盖 Windows NSIS 安装包、Linux `.AppImage` / `.rpm` / `.deb`（桌面版 + 无头版）与 `.tar.gz`，全量校验 `SHA256SUMS.txt`；内置断点续传更新器与平滑自动重启。 |
| **默认零泄露安全边界** | 主服务仅绑定 `127.0.0.1`、强制 `Host` 与写接口 `Origin` 校验、绝不向前端明文回显 API Key / 密码、不落盘完整提示词，远端只读端口物理隔离且强制 `X-Dora-Session-Token` HMAC 鉴权。 |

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

### 1. 统一用量页、90 天活跃热力图与四联明细表
支持按工具、设备、工作区、模型与自定义日期区间多维下钻；同屏呈现 Token/费用双指标用量概况、90 天活跃热力图、本区间官方额度消耗归因、趋势图与联动排行，以及含「请求日志 / 模型 / 工具 / 按天」四联视图、独立「设备」来源列与 CSV 导出的明细表。
Kimi Code 请求未标明思考等级时，日志会按请求发生时对应 agent 的配置补全等级。增量扫描和重启后仍会沿用该配置。

<img src="assets/screenshot-insights.png" alt="TokenPulse 深度洞察与热力图" width="100%" />

### 2. 多设备官方额度观测与等效容量测算
聚合本机与远程节点的实时官方额度卡片（等高 2/4 单位账号网格 + 历史切换账号留存 + 右侧吸顶「即将重置」竖向时间轨、`4px` 剩余进度条与时间进度线、`.tp-device-chip` 设备微标、按窗口独立新鲜度、按紧迫度排序的「未就绪的额度来源」诊断面板、Codex 重置卡与到期分布悬停详情、零占用二级窗口折叠），并在「用量」页同步提供紧凑线性额度消耗视图；变化趋势曲线与容量测算面板默认折叠（点击卡片右上角轻箭头展开），让下方的「额度配置」与自定义测算来源触手可及。

<img src="assets/screenshot-quota.png" alt="TokenPulse 官方额度观测与测算" width="100%" />

### 3. SSH 一键免 sudo 远程部署与远端服务一键升级
在「设置 → 多设备与远程」中直接添加任意 Linux / WSL 开发机，自动完成探测、免 sudo 安装、内置 SSH 隧道保活与用量摘要汇总；当本机升级新版本时，界面自动识别旧版本远端节点并支持单台或批量一键升级。

<img src="assets/screenshot-sync.png" alt="TokenPulse 多设备直连、SSH 隧道与远端服务升级" width="100%" />

### 4. 跨设备统一会话中心
按设备、工具、归档状态与关键字统一检索所有 AI 编程会话，支持 Antigravity 镜像会话去重、Codex 子代理父子层级折叠与本机桌面宿主只读元数据/正文回退预览，进入全宽详情页脱敏浏览完整对话，并支持一键复制原生续聊命令（如 `claude --resume`、`codex resume`）。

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
| **Linux 无头服务器 / WSL** | `tokenpulse_<ver>_amd64-headless.deb` 或 `tokenpulse-<ver>-linux-x86_64.tar.gz` | 无 GUI 的远程服务器 / WSL 节点（或直接由本机桌面端 SSH 一键免 sudo 自动部署） |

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
tar -xzf tokenpulse-*-linux-x86_64.tar.gz
./tokenpulse web -p 3847 --no-open
```

### 从源码构建

前置依赖：Rust 1.85+（Edition 2024）、Node.js 22.13+（构建前端与运行前端测试；运行时无需 Node）。

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. 构建前端静态资源（内嵌至 Rust 二进制）
npm --prefix frontend ci
npm --prefix frontend run build

# 2. 构建并运行无头单二进制服务端（Web UI 位于 http://127.0.0.1:3847）
cargo run --release --locked -p dm-cli -- web -p 3847

# 3. 或构建原生 Tauri v2 桌面客户端
cargo build --release --locked -p dm-desktop --bin TokenPulse
```

### 桌面端快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+K` | 打开全局命令面板（跳转页面、切换工具、触发操作） |
| `Ctrl+1` ~ `Ctrl+4` | 快速切换 用量 / 额度 / 会话 / 扩展中心（`Ctrl+5` 直达 Skills） |
| `Ctrl+,` | 快速打开设置 |
| `Ctrl+R` / `F5` | 立即刷新当前视图并触发增量采集 |
| `Ctrl+B` / `Alt+←` / `Alt+→` | 折叠侧边栏 / 历史记录后退与前进 |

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
    CoreLib["dm-core\n领域模型、计价目录与模型别名"]
    Collect["dm-collect\n增量扫描与会话解析"]
    Store["dm-store\nSQLite WAL 账本与游标"]
    Server["dm-server\nAxum Loopback API / SSE\n同步 / 额度 / 扩展 / SSH 隧道 / 自更新"]
  end

  subgraph Surface["交互与远程协同"]
    Desktop["Tauri v2 桌面客户端\n托盘 / 窗口记忆 / React 19 UI"]
    Remote["远程只读节点\nHMAC Token / 自动聚合 / 一键升级"]
  end

  Logs --> Collect --> Store
  CoreLib --> Collect
  CoreLib --> Store
  Store --> Server
  Ext --> Server
  Official --> Server
  Server <--> Desktop
  Server <-->|"SSH 加密隧道 / 直连"| Remote
```

| Crate / 目录 | 职责 |
| :--- | :--- |
| `crates/dm-core` | 领域模型、内置官方价目表、峰谷价与长上下文计价、模型别名与路径规范化 |
| `crates/dm-collect` | 8+ 工具只读增量采集器、动态子目录发现与会话解析 |
| `crates/dm-store` | SQLite WAL 全量账本、增量游标、分页聚合查询、会话索引与自动迁移 |
| `crates/dm-server` | Loopback Axum HTTP/SSE 服务、官方额度与容量测算、9 工具 MCP/Skills 管理、多设备摘要同步、RemoteNode、SSH 部署/隧道与跨平台自更新器 |
| `crates/dm-cli` | `tokenpulse-cli` 无头单二进制 CLI（Web 服务、后台守护、状态栏、同步、CC Switch 桥接与用量查询） |
| `src-tauri/` | Tauri v2 桌面入口、系统托盘、单实例锁、原生标题栏、窗口记忆与无头守护自动接管 |
| `frontend/` | React 19 + TypeScript + Tailwind CSS v3 + 零重依赖原生 SVG 图表桌面界面 |

---

## CLI 速查

```bash
tokenpulse web -p 3847                      # 启动本地工作台并打开浏览器
tokenpulse web -p 3847 -d --no-open         # 后台无头模式运行（约 20 MB 内存）
tokenpulse status --style json              # 查看运行状态与今日统计（支持 json / plain / tmux）
tokenpulse stop                             # 优雅停止后台运行中的 TokenPulse 服务
tokenpulse tools                            # 离线检查本地 AI 工具数据源与 MCP/Skills 能力
tokenpulse sync status                      # 查看多设备摘要同步状态（支持 sync run 立即同步）
tokenpulse usage summary --range 7d         # 离线查询最近 7 天聚合统计（支持 usage records）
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
