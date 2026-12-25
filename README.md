<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>一站式本地 AI 编程用量、官方额度、会话与扩展管理工作台</strong><br />
  把本机、WSL 与远程开发机上的 Claude Code、Codex、Kimi Code、Antigravity 等工具数据汇聚到同一个轻快、私密的原生桌面端中。
</p>

<p>
  <a href="https://github.com/DoraJasmine/TokenPulse/releases/latest">
    <img src="https://img.shields.io/github/v/release/DoraJasmine/TokenPulse?style=flat-square&color=2563eb&label=Release" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20WSL-6366f1?style=flat-square" alt="Platforms" />
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#核心特性">核心特性</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#支持的工具">支持的工具</a> ·
  <a href="#下载与安装">下载与安装</a> ·
  <a href="#命令行与开发">命令行与开发</a>
</p>

<br />

<img src="assets/screenshots/usage.png" alt="TokenPulse 用量工作台" width="100%" />

</div>

---

## 核心特性

日常开发同时使用多款 AI 编程工具，或在本机、WSL、远程 Linux 服务器之间切换时，用量分散、费用难算、额度剩余不透明、会话难以找回、MCP 与 Skills 反复配置是最常见的烦恼。TokenPulse 用一个轻量原生客户端把这些全部收拢到一起：

- **全景用量与费用核算**：自动读取本地 8 款 AI 编程工具的日志，实时统计 Token、缓存命中率、估算费用、首字响应耗时（TTFT）与输出速度；自定义单价、汇率或模型别名后历史费用立即重算。
- **实时官方额度监控**：直连查看 Codex（含官方重置卡与过期提醒，5h / 周）、Kimi Code（5h / 月）、Antigravity（5h / 周）的剩余额度、重置倒计时与会员等级，多设备同一账号自动合并、多账号清晰隔离；同一套餐在命令行工具和 omp 中使用时只显示一张卡片，并保留较新的读数；ZCode 的套餐余额、已用／总量与到期时间一并显示。
- **多设备一键联通**：内置 SSH 一键免 sudo 部署与加密隧道，直接连接 WSL、远程 Linux 服务器或远程 Windows 开发机，每台设备独立控制同步与显示，还能在桌面端一键升级远端服务。
- **跨设备会话中心**：按工作区、工具、设备与归档状态统一搜索全部历史会话，支持脱敏阅读完整对话，并一键复制原生续聊命令（如 `claude --resume`、`codex resume`）。
- **9 工具 MCP & Skills 只读盘点**：在一个紧凑清单页面跨 9 款工具只读查看全局与项目级 MCP 服务器及共享 Skills 的安装分布、配置差异与 `SKILL.md` 内容，绝不改写本地配置，也不回显密钥明文。
- **轻快、原生、数据完全留在本机**：开箱即用无需额外运行环境，低内存驻留系统托盘；所有统计与查询都在本地完成，不上传代码与对话内容，不向界面明文暴露密钥。

---

## 支持的工具

| 工具 | 用量与费用 | 官方实时额度 | 会话浏览与续聊 | MCP 管理 | Skills 管理 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅（全局 + 项目级） | ✅ |
| **Codex (OpenAI)** | ✅ | ✅（5h / 周 + 重置卡） | ✅ | ✅ | ✅ |
| **Kimi Code** | ✅ | ✅（5h / 月） | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅（5h / 周） | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | ✅（所用账号的额度） | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | ✅（套餐余额） | ✅ | ✅ | ✅ |
| **dsh** | ✅ | ✅（DeepSeek 余额） | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | — | ✅（全局 + 项目级） | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> Windows 上会自动发现 WSL 中的工具日志，并自动跳过已配对的远程 WSL 节点，避免重复计算。
>
> omp 自身没有套餐。它会记录所用账号的额度：Kimi Code、Codex 与 Google AI 账号的读数按账号与官方额度合并，本机有同一账号的官方额度时采用较新的一份，否则使用 omp 的记录。
>
> ZCode 的额度来自它自己记录的套餐余额，TokenPulse 读取最近一天的记录，不查询需要登录令牌的接口。
>
> dsh 的额度卡片是它保存的 DeepSeek 密钥所属账号的余额。TokenPulse 用这个密钥向 DeepSeek 查询余额；dsh 经其他渠道发起的请求不在这张卡片里。

---

## 界面预览

### 1. 用量趋势、明细日志与工作区分析
首页顶部汇聚核心指标、各工具与各模型贡献排行（含缓存命中率）、90 天活跃热力图（点击任意日期即可全页下钻查看当天用量）与当前区间官方额度消耗；向下滚动可查看小时/按天趋势图、带设备来源与思考强度标记的请求日志，并支持一键导出 CSV。

<img src="assets/screenshots/usage-details.png" alt="TokenPulse 用量趋势与请求日志" width="100%" />

### 2. 多设备官方额度监控
在一屏内直览所有设备的官方剩余额度卡片与右侧「即将重置」倒计时时间线，清晰标识来源设备与会员等级；支持展示 Codex 重置卡数量与即将过期提示、保留历史切换过的账号记录，并可在卡片右上角随时展开历史消耗趋势。

<img src="assets/screenshots/quota.png" alt="TokenPulse 官方额度监控" width="100%" />

### 3. 多设备与远程一键部署
在「设置 → 多设备与远程」中直接选择 `~/.ssh/config` 主机或填写 SSH 信息，即可免 sudo 自动安装并拉起加密隧道，实时汇总远程服务器与 WSL 的用量、额度与会话；发现旧版本远端节点时支持一键远程升级。

<img src="assets/screenshots/sync.png" alt="TokenPulse 多设备连接与远程升级" width="100%" />

### 4. 跨设备会话中心
统一浏览本机与远程设备上的全部历史会话，按工作区分组显示 Token 消耗、自动同步桌面端归档状态并折叠子代理线程；点击任意会话即可打开脱敏阅读视图，或直接复制恢复命令回到终端继续对话。

<img src="assets/screenshots/sessions.png" alt="TokenPulse 跨设备会话中心" width="100%" />

### 5. MCP 与 Skills 只读盘点
在「拓展」中以紧凑清单跨 9 款工具只读查看 MCP 服务器与 Skills：每行仅展示已配置/已安装的工具标签（支持停用态弱化与悬停展开），点击可打开按工具逐项展示的配置详情或 `SKILL.md` 只读预览；界面不修改任何本地文件或目录。

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/mcp.png" alt="MCP 服务器只读清单" width="100%" />
      <p align="center"><sub>全局 / 项目级 MCP 只读清单与配置详情</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/skills.png" alt="Skills 只读清单" width="100%" />
      <p align="center"><sub>跨工具 Skills 分布与只读预览</sub></p>
    </td>
  </tr>
</table>

### 6. 原生桌面体验与软件内自更新
支持深浅色主题、中英双语、可折叠侧边栏、`Ctrl+K` 全局命令面板与系统托盘驻留；内置「关于」与软件内更新器，自动校验安装包完整性并平滑重启升级。

<img src="assets/screenshots/about.png" alt="TokenPulse 关于与软件内更新" width="100%" />

---

## 下载与安装

前往 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases/latest) 下载对应系统的安装包（所有发布产物均附带 `SHA256SUMS.txt` 校验文件）：

| 平台 | 安装包 | 说明 |
| :--- | :--- | :--- |
| **Windows (x64)** | `TokenPulse-<ver>-x64-setup.exe` | 标准桌面安装向导，支持软件内静默更新与开机自启 |
| **Linux 通用桌面 (x64)** | `TokenPulse-<ver>-x86_64.AppImage` | 下载即用，无需安装，适配主流 Linux 发行版 |
| **Ubuntu / Debian 桌面** | `tokenpulse_<ver>_amd64.deb` | DEB 桌面安装包 |
| **Fedora / RHEL / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | RPM 桌面安装包 |
| **Linux 服务器 / WSL（无界面）** | `tokenpulse_<ver>_amd64-headless.deb` 或 `tokenpulse-<ver>-linux-x86_64.tar.gz` | 轻量后台服务（也可直接在桌面端通过 SSH 一键自动部署） |

### 安装示例

```bash
# Linux AppImage
chmod +x TokenPulse-*.AppImage
./TokenPulse-*.AppImage

# Ubuntu / Debian 桌面版
sudo apt install ./tokenpulse_*_amd64.deb

# Fedora / RHEL 桌面版
sudo dnf install ./tokenpulse-*-1.x86_64.rpm

# 无界面服务器（tar.gz）
tar -xzf tokenpulse-*-linux-x86_64.tar.gz
./tokenpulse web -p 3847 --no-open
```

### 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+K` | 打开全局命令面板 |
| `Ctrl+1` ~ `Ctrl+5` | 切换 用量 / 额度 / 会话 / MCP / Skills |
| `Ctrl+,` | 打开设置 |
| `Ctrl+R` / `F5` | 立即刷新数据 |
| `Ctrl+B` / `Alt+←` / `Alt+→` | 折叠侧边栏 / 后退与前进 |

---

## 命令行与开发

### 常用 CLI 命令

除了桌面客户端，TokenPulse 也提供单文件无头 CLI，适合在服务器、WSL 或终端状态栏中使用：

```bash
tokenpulse web -p 3847                      # 启动本地 Web 界面
tokenpulse web -p 3847 -d --no-open         # 后台静默运行
tokenpulse status --style json              # 查看运行状态与今日统计（支持 json / plain / tmux）
tokenpulse stop                             # 停止后台服务
tokenpulse tools                            # 检查本机已识别的工具与扩展目录
tokenpulse sync status                      # 查看多设备同步状态（sync run 立即同步）
tokenpulse ccswitch status                  # 查看 CC Switch 桥接状态（支持 sync / reset）
tokenpulse usage summary --range 7d         # 离线查询最近 7 天汇总统计
```

### 从源码构建

前置环境：Rust 1.85+、Node.js 22.13+（仅构建前端时需要，运行软件无需 Node.js）。

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. 构建前端资源
npm --prefix frontend ci
npm --prefix frontend run build

# 2. 启动无头 Web 服务（http://127.0.0.1:3847）
cargo run --release --locked -p dm-cli -- web -p 3847

# 3. 或构建桌面客户端
cargo build --release --locked -p dm-desktop --bin TokenPulse
```

### 详细文档

需要深入了解配置项、CLI 参数、多设备部署、API 接口或二次开发，请参阅文档目录：

- [文档总目录](docs/README.md) · [功能说明](docs/features.md) · [多设备同步与部署](docs/sync.md)
- [支持工具与日志路径](docs/tools.md) · [计价规则](docs/pricing.md) · [会话机制](docs/sessions.md)
- [配置与环境变量](docs/configuration.md) · [CLI 命令参考](docs/cli.md) · [HTTP API 参考](docs/api.md)
- [系统架构](docs/architecture.md) · [本地开发指南](docs/development.md) · [前端设计规范](docs/frontend-design-system.md)
- [隐私与安全](docs/privacy.md) · [更新日志](CHANGELOG.md)

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
