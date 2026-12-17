<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>面向多工具、多设备的本地 AI 编程观测与资产工作台</strong><br />
  纯 Rust 2024 + Tauri v2 原生桌面客户端与无头服务端：把本机、WSL 与远程 Linux / Windows 开发机上的所有 AI 编程用量、费用、官方额度、会话历史与 MCP / Skills 资产，汇聚到同一个极速、私密、离线可控的界面里。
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
  <a href="#v30-架构演进">v3.0 架构演进</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#界面实览">界面实览</a> ·
  <a href="#支持的-ai-编程工具">支持工具</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#文档导航">文档索引</a>
</p>

<br />

<img src="assets/screenshot.png" alt="TokenPulse v3.0 统一用量工作台" width="100%" />

</div>

---

## v3.0 架构演进

**TokenPulse v3.0** 是全新 **Rust 2024 + Tauri v2 + React 19 + SQLite WAL** 统一架构的正式大版本，全面取代早期无桌面端的旧版 Node.js CLI/Web 架构：

| 维度 | 旧版架构（无桌面端 Node.js Web/CLI） | 新版 v3.0 架构（Rust 2024 + Tauri v2 + SQLite WAL） |
| :--- | :--- | :--- |
| **运行形态与体验** | 仅支持终端启动本地 Web 服务并在浏览器访问，依赖外部 Node.js 运行时，无原生托盘与窗口记忆 | 提供原生桌面端（自定义无边框标题栏、可折叠侧边栏、系统托盘、窗口记忆、单实例唤醒与快捷键）与零 GUI 依赖的无头 CLI/Web 服务，共享同一套单进程 Rust 核心引擎 |
| **存储与查询性能** | 文件扫描缓存 + 内存聚合，冷启动和翻页开销高，缺乏事务边界与预汇总表 | 采用独立 `usage.sqlite3`（WAL + V1–V14 自动迁移 + 按日 / TTFT / 输出速度预汇总）与 `quota.sqlite3` 双账本，页缓存收敛至 `16 MiB`、读连接池上限 `2`，CTE 先分页后批量计价使会话查询提速超过 **18 倍** |
| **体积与资源占用** | 依赖外部 Node.js 与 `node_modules`，常驻内存偏高，缺少统一安装包与自更新 | 无头服务常驻内存仅约 **8–20 MB**，Windows 安装包仅约 **7 MB**；内置覆盖 Windows / Linux 全平台的发布构建与基于 `SHA256SUMS.txt` 校验的一键软件内更新 |
| **官方额度与多账号** | 零散 JSON 缓存与字符串启发式合并，切号或跨端同账号易出现分裂或串号 | 类型化身份门禁（`AccountIdentity` / `ProbeOutcome`）+ 独立 `quota.sqlite3`（含 `quota_aliases` 别名表），精准区分同工具多账号、自动合并跨端同账号与升级前历史样本 |
| **工作台信息架构** | 旧版「总览 / 洞察」双页功能重叠，切换筛选易闪动 | 整合为 **「用量 / 额度 / 会话 / 扩展中心 / 设置」五大工作台**，双表面视觉层级、全站无障碍自定义控件、按需路由分包与筛选快照无闪动切换 |
| **多设备与安全边界** | 以共享目录文件同步为主，部署与跨端会话能力受限 | 支持 `RemoteNode` 直连与内置加密 SSH 隧道、免 `sudo` 一键部署与一键升级远端节点、远端工作区路径 `scrypt + AES-256-GCM` 端到端加密同步 |

> 历史用户从旧版 `~/.doramonitor-rewrite/` 升级时，首次启动会自动平滑迁移至 `~/.tokenpulse/` 并保留全部账本与配置。

---

## 核心能力

当你同时在桌面端、WSL 与多台远程 Linux / Windows 开发机上切换使用 Claude Code、Codex、Kimi Code、Antigravity、Oh My Pi、ZCode 等工具时，TokenPulse 从底层原生架构出发，提供开箱即用的一站式观测与管理体验：

| 核心能力 | TokenPulse 的实现方式 |
| :--- | :--- |
| **实时重算精准账本** | 只读增量采集 **8 款 AI 编程工具** 的原生日志，按请求级元数据（含四类 Token、思考强度、TTFT 首字延迟与输出速度）入库；查询时动态套用内置/自定义单价、峰谷价、长上下文分段价、汇率与模型别名，**历史账本永不因改价失真**。 |
| **统一用量与 90 天热力图联动** | 同屏整合核心 KPI、**各工具 / 各模型双栏贡献榜（含比例条、占比、缓存命中与 Token）**、90 天活动热力图与本区间官方额度消耗；点击热力图任意日期即可全页联动筛选单日数据，配合趋势图与四联明细表实现秒级下钻与 CSV 导出。 |
| **多设备官方额度观测** | 原生追踪 Codex（含官方重置卡数量与 7 天内过期提示）、Kimi Code 与 Antigravity 的 5h / 7d 官方窗口；自动识别会员等级徽章（Ultra 5x/20x、Pro、Trial、Plus、Allegretto 等），支持跨设备同账号自动合并、历史切换账号留存与分级不可用诊断。 |
| **SSH 一键远程部署与多端汇总** | 自动读取 `~/.ssh/config` 主机与带口令加密私钥（可一键授权独立免密专用密钥 `tokenpulse_ed25519`，不改动原私钥）；对 Linux / WSL 免 `sudo` 部署至 `~/.local/bin/tokenpulse` 并维护内置加密隧道，对远端 Windows 托管轻量无头 `tokenpulse-cli`；支持每台设备独立控制「连接同步」与「页面显示」以及**一键升级远端服务**。 |
| **跨设备会话中心与 9 工具扩展矩阵** | 统一检索并脱敏阅读本机与远程会话，支持桌面宿主归档态同步、Codex 子代理父子层级折叠与一键复制原生续聊命令；集中管理 **9 款工具** 的全局 / 项目级 MCP（含真实 JSON-RPC / HTTP 连通性探测）与跨工具 Skills 分发，写入前自动备份。 |
| **默认零泄露安全边界** | 主服务仅绑定 `127.0.0.1`，强制 `Host` 与写接口 `Origin` 校验，不落盘完整提示词，绝不向前端明文回显 API Key / 密码；远端只读端口物理隔离并强制 `X-Dora-Session-Token` HMAC 鉴权，同步工作区路径默认端到端加密。 |

---

## 支持的 AI 编程工具

| 工具 | Token / 费用采集 | 官方实时额度 | 会话阅读与管理 | MCP 矩阵管理 | Skills 矩阵管理 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅（全局 + 项目级） | ✅ |
| **Codex (OpenAI)** | ✅ | ✅（5h / 7d + 重置卡） | ✅ | ✅（TOML） | ✅ |
| **Kimi Code** | ✅ | ✅（5h / 7d） | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅（Hub RPC 5h / 7d） | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | — | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | — | ✅ | ✅ | ✅ |
| **dsh** | ✅ | — | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | — | ✅（全局 + 项目级） | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> Windows 下支持自动发现 WSL 发行版日志目录，并智能跳过已被远程节点覆盖的 WSL 实例与工具，避免跨端重复计费。

---

## 界面实览

### 1. 统一用量页、趋势图与四联明细表
上方首屏整合筛选栏、核心 KPI 与各工具/各模型双栏贡献榜（含缓存命中率）、90 天活动热力图（点击任意日期全页单日联动）以及本区间官方额度消耗；向下滚动可查看按小时/按天聚合的柱状与曲线趋势图，以及含 **「请求日志 / 模型 / 工具 / 按天」** 四联视图、独立「设备」来源列、模型矢量图标、思考强度徽标、平均 TTFT、输出速度与 CSV 导出的明细表和工作区切片。

<img src="assets/screenshot-usage-details.png" alt="TokenPulse 用量趋势与四联明细表" width="100%" />

### 2. 多设备官方额度观测
基于独立 `quota.sqlite3` 账本与账号身份门禁，全设备直呈并自动合并跨端同账号卡片；配合自适应等高账号网格、右侧吸顶「即将重置」时间线、带时间进度参考线的剩余额度条、来源设备标签、Codex 重置卡到期分布悬停详情、历史切换账号留存与按紧迫度排序的诊断面板；变化趋势曲线默认折叠在卡片右上角，让下方「额度配置」一眼可见。

<img src="assets/screenshot-quota.png" alt="TokenPulse 多设备官方额度观测" width="100%" />

### 3. SSH 一键免 sudo 远程部署与远端服务升级
在 **「设置 → 多设备与远程」** 中直接管理 WSL、Linux 服务器与远端 Windows 开发机：支持识别 `~/.ssh/config`、带口令私钥解锁、免 `sudo` 自动部署、内置 SSH 隧道保活、独立连接/可见性开关、端到端加密工作区路径同步，以及自动发现旧版本远端节点并一键同步升级。

<img src="assets/screenshot-sync.png" alt="TokenPulse 多设备直连、SSH 隧道与远端服务升级" width="100%" />

### 4. 跨设备统一会话中心
按设备、工具、归档状态、排序维度与关键字统一检索本机与远程会话，支持按工作区分组展示 `Token` 消耗、本机桌面宿主归档态自动同步、Antigravity 镜像会话去重与 Codex 子代理父子层级折叠；点击任意会话可进入全宽脱敏阅读器并一键复制原生续聊命令（如 `claude --resume`、`codex resume`）。

<img src="assets/screenshot-sessions.png" alt="TokenPulse 跨设备会话中心" width="100%" />

### 5. 9 工具 MCP 与 Skills 资产矩阵
在「扩展中心」用统一矩阵管理 9 款 AI 编程工具的扩展资产：左侧集中启停、编辑、克隆、导入全局 / 项目级 MCP 并实时执行 JSON-RPC / HTTP 连通性探测，右侧可视化管理并跨工具一键分发共享 Skills，每次写入前均自动备份原配置。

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
提供自定义无边框标题栏、可折叠侧边栏、`Ctrl+K` 全局命令面板、深浅色主题与中英双语切换、系统托盘驻留，以及集成版本信息复制与 `SHA256SUMS.txt` 校验断点续传更新器的「关于」页面。

<img src="assets/screenshot-about.png" alt="TokenPulse v3.0 关于页与软件内更新器" width="100%" />

---

## 快速安装

前往 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases/latest) 下载对应平台的预编译安装包（每次发布均附带 `SHA256SUMS.txt` 校验清单）：

| 平台 | 推荐安装包 | 适用场景 |
| :--- | :--- | :--- |
| **Windows (x64)** | `TokenPulse-<ver>-x64-setup.exe` | 桌面端安装向导（NSIS，支持静默自更新、可选开机自启与桌面快捷方式） |
| **Linux 通用桌面 (x64)** | `TokenPulse-<ver>-x86_64.AppImage` | 免安装跨发行版桌面包（Arch / Fedora / Ubuntu / Debian / openSUSE 通用） |
| **Fedora / RHEL / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | RPM 系原生桌面安装包 |
| **Debian / Ubuntu 桌面** | `tokenpulse_<ver>_amd64.deb` | DEB 系原生桌面安装包 |
| **Linux 无头服务器 / WSL** | `tokenpulse_<ver>_amd64-headless.deb` 或 `tokenpulse-<ver>-linux-x86_64.tar.gz` | 无 GUI 的远程服务器 / WSL 节点（或直接由本机桌面端 SSH 一键免 sudo 部署） |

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

前置依赖：Rust 1.85+（Edition 2024）、Node.js 22.13+（仅用于构建前端与运行前端测试，运行时零 Node 依赖）。

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. 构建前端静态资源（编译期内嵌至 Rust 二进制）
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
| `Ctrl+1` ~ `Ctrl+5` | 快速切换 用量 / 额度 / 会话 / MCP / Skills |
| `Ctrl+,` | 快速打开设置 |
| `Ctrl+R` / `F5` | 立即刷新当前视图并触发增量采集 |
| `Ctrl+B` / `Alt+←` / `Alt+→` | 折叠侧边栏 / 历史记录后退与前进 |

---

## 系统架构

TokenPulse 采用严格的 Cargo Workspace 单向依赖分层，核心引擎纯 Rust 驱动，前端静态资产编译期直接内嵌，桌面端与无头服务端共享同一套本地 HTTP / SSE 引擎：

```mermaid
flowchart LR
  subgraph Sources["本地 & WSL 日志与配置源"]
    Logs["8 工具 JSONL / SQLite / JSON 日志"]
    Ext["9 工具 MCP & Skills 配置文件"]
    Official["官方额度接口 (Codex / Kimi / Antigravity)"]
  end

  subgraph Core["Rust 2024 核心引擎"]
    CoreLib["dm-core\n领域模型、计价目录与模型别名"]
    Collect["dm-collect\n增量采集器与会话解析"]
    Store["dm-store\nusage.sqlite3 (WAL V1-V14)\n+ quota.sqlite3 独立额度账本"]
    Server["dm-server\nAxum Loopback API / SSE\n额度门禁 / 扩展 / SSH 隧道 / 加密同步 / 自更新"]
  end

  subgraph Surface["交互与远程协同"]
    Desktop["Tauri v2 桌面客户端\n托盘 / 窗口记忆 / React 19 UI"]
    Remote["远程只读节点\nHMAC Token / 加密同步 / 一键升级"]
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
| `crates/dm-core` | 纯领域模型（零 I/O）、内置官方价目表、峰谷与长上下文计价、模型别名与路径规范化 |
| `crates/dm-collect` | 8 款工具只读增量采集器、动态容器目录发现、共享 SQLite 只读快照与会话解析 |
| `crates/dm-store` | `usage.sqlite3`（WAL 账本、V1–V14 自动迁移、按日/TTFT/速度预汇总、桌面宿主归档联查）与 `quota.sqlite3`（账号、通道、采样与别名表） |
| `crates/dm-server` | Loopback Axum HTTP/SSE 服务、官方额度 `AccountIdentity` 门禁、9 工具 MCP/Skills 托管、多设备加密同步、RemoteNode、SSH 部署/隧道、CC Switch 桥接与跨平台自更新器 |
| `crates/dm-cli` | `tokenpulse-cli` 无头单二进制 CLI（Web 服务、后台守护、状态栏、同步、CC Switch 桥接与离线用量查询） |
| `src-tauri/` | Tauri v2 桌面入口、系统托盘、单实例锁、原生标题栏、窗口记忆与后台无头进程自动接管 |
| `frontend/` | React 19 + TypeScript + Tailwind CSS v3 + 零重依赖原生 SVG 图表与双表面设计系统界面 |

---

## CLI 速查

```bash
tokenpulse web -p 3847                      # 启动本地工作台并打开浏览器
tokenpulse web -p 3847 -d --no-open         # 后台无头模式运行（约 8–20 MB 内存）
tokenpulse status --style json              # 查看运行状态与今日统计（支持 json / plain / tmux）
tokenpulse stop                             # 优雅停止后台运行中的 TokenPulse 服务
tokenpulse tools                            # 离线检查本地 AI 工具数据源与 MCP/Skills 能力
tokenpulse sync status                      # 查看多设备摘要同步状态（支持 sync run 立即同步）
tokenpulse ccswitch status                  # 查看 CC Switch 桥接状态（支持 sync / reset）
tokenpulse usage summary --range 7d         # 离线查询最近 7 天聚合统计（支持 usage records）
```

完整参数与环境变量清单见 [CLI 参考](docs/cli.md) 与 [配置指南](docs/configuration.md)。

---

## 文档导航

所有开发者文档均已按 **TokenPulse v3.0** 架构完整重写并校对：

- [文档总目录](docs/README.md) · [功能全景说明](docs/features.md) · [术语说明](docs/terminology.md)
- [系统架构设计](docs/architecture.md) · [多设备同步与 SSH 远程部署](docs/sync.md)
- [支持工具与路径对照](docs/tools.md) · [模型定价与实时重算](docs/pricing.md) · [会话阅读与恢复机制](docs/sessions.md)
- [部署与打包说明](docs/deployment.md) · [版本发布与校验流程](docs/release.md) · [本地开发指南](docs/development.md)
- [前端设计系统与 UI 工程规范](docs/frontend-design-system.md) · [配色方案](docs/design-colors.md) · [项目工程与设计规范](docs/engineering-spec.md)
- [配置与环境变量](docs/configuration.md) · [HTTP / SSE API 参考](docs/api.md) · [CLI 命令参考](docs/cli.md)
- [隐私与安全边界](docs/privacy.md) · [已知边界与限制](docs/limitations.md) · [更新日志](CHANGELOG.md)

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
