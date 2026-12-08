<div align="center">

# DoraMonitor

**本地、隐私优先的 AI 编码工具统一看板、会话审计、扩展托管与多端同步中心**

支持 **Windows** 与 **Linux（含 WSL）** · 同时提供 Web UI 与 CLI

[![CI](https://github.com/DoraJasmine/DoraMonitor/actions/workflows/ci.yml/badge.svg)](https://github.com/DoraJasmine/DoraMonitor/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/doramonitor.svg?color=366AE5)](https://www.npmjs.com/package/doramonitor)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%2F%20WSL-blue)](#30-%E7%A7%92%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

[English](./README.en.md) · **简体中文**

[核心特色](#核心特色) · [功能与界面](#功能与界面) · [支持工具矩阵](#支持工具矩阵) · [30 秒快速开始](#30-秒快速开始) · [CLI 速查](#cli-命令速查) · [隐私与安全](#隐私与安全) · [文档中心](#文档导航)

<br />

<img src="./assets/screenshot.png" alt="DoraMonitor 总览仪表盘" width="100%" />

</div>

---

## 核心特色

- **全工具用量与缓存账本**
  自动只读采集本机 Kimi Code、Codex、Claude Code、Antigravity、ZCode、dsh、Oh My Pi 与 Grok Build (Cursor) 数据，统一输出 Token 构成、缓存命中率、缓存节省金额与 API 刊例价等效费用；某个工具目录缺失或损坏不影响其余工具。
- **零中心服务的多端同步与桥接体系**
  无需自建中转计算服务器，通过 **本地共享目录**（天然适配同机 Windows + WSL）、**SSH/SCP** 或 **WebDAV** 即可实现多设备聚合看板：
  - 支持 **AES-256-GCM 工作区加密**与 **7 项细粒度同步隐私开关**（标准同步 / 严格隐私 / 自定义），提示词与代码正文永不进入同步通道；
  - 用量同步附带 **MCP / Skills 脱敏配置清单**与对端工作区近 7 天逐请求明细，支持一键应用到本机并自动留存备份；
  - 支持将跨设备用量按时间水位线幂等增量写入 **CC Switch**（`cc-switch.db`），并与 `ccs-ssh-sync` 无缝共存切换。
- **会话审计与 9 应用 MCP / Skills 托管**
  集中按工作区归类多工具历史会话，支持对话检索与自动敏感凭据脱敏预览；同时在一处管理 9 个主流 AI 工具的全局与项目级 MCP 服务和 Skills 技能包。

---

## 功能与界面

### 1. 总览仪表盘（`/`）

- **六档时间与跨页同步**：支持 `今天 / 近 24 小时 / 近 7 天 / 近 14 天 / 近 30 天 / 全部`，并与洞察页共享筛选状态；可在「费用 / Token」视图间瞬时切换。
- **多维分解**：左侧工具排行与会话数、右侧可切换堆叠/非堆叠的面积图，以及下方「处理的 Token / 缓存读取 / 未缓存输入 / 输出 / 缓存节省」分段条与跨工具合并模型明细表。

### 2. 用量洞察与逐请求明细（`/usage`）

- **精准时间与多维检索**：支持设备、工具、工作区、模型多选组合过滤，并内置**精确到分钟的自定义时间区间**（「结束时间跟随当前时刻」与日历点选）。
- **趋势与请求级下钻**：90 个本地日历日热力图联动按模型/按工具每日趋势（≤48 小时自动切小时粒度）；点击任意日期即可下钻筛选「请求日志 / 工具 / 模型」三表，查看单次请求的输入输出、缓存命中、生成速度（`tok/s`）与首字延迟（TTFT），支持行点击历史下钻与 CSV 导出。

<img src="./assets/screenshot-insights.png" alt="DoraMonitor 洞察与逐请求明细" width="100%" />

### 3. 会话管理与安全预览（`/sessions`）

- **统一会话视图**：自动聚合 Kimi Code、Claude Code、Codex、Antigravity、dsh、Oh My Pi、ZCode 等多端会话并按工作区目录分组，支持跨已配对设备实时只读查看。
- **安全预览与检索**：对话详情页支持 **Markdown / 原文切换**、右侧对话目录跳转与会话内关键词搜索高亮；预览重建会主动剔除工具调用载荷并自动将疑为凭据的片段脱敏为 `[redacted: possible secret content]`；同时提供 Kimi 会话归档、恢复与带二次确认的删除管理。

<img src="./assets/screenshot-sessions.png" alt="DoraMonitor 会话安全预览" width="100%" />

### 4. MCP 与 Skills 统一托管（`/mcp`、`/skills`）

- **9 应用全局与项目级矩阵**：以统一矩阵开关管理 Claude Code、Codex、Gemini CLI、Kimi Code、dsh、Oh My Pi、ZCode、Antigravity 与 Grok Build (Cursor) 的 MCP 与 Skills（同时覆盖 `~/.grok/config.toml`、`~/.grok/{skills,commands}` 与 `.cursor/`）。
- **MCP 连通性探活**：支持 `stdio / http / sse` 配置编辑与实时 JSON-RPC 握手体检，自动识别插件内置 MCP 与项目级配置。
- **Skills 中心库（SSOT）**：支持直接新建/编辑 `SKILL.md`、从已有目录导入、`symlink / copy / auto` 同步策略切换，以及通过同步清单或实时节点跨机浏览与应用对端配置。

<table>
  <tr>
    <td width="50%"><img src="./assets/screenshot-mcp.png" alt="MCP 多应用托管矩阵" /></td>
    <td width="50%"><img src="./assets/screenshot-skills.png" alt="Skills 中心库管理" /></td>
  </tr>
</table>

### 5. 多端同步、价目与扩展设置（`/settings`）

- **多端同步与隐私中心**（`/settings#sync`）：可视化切换本地目录 / WebDAV / SSH 后端，展示设备身份与最近同步状态；内置「标准同步 / 严格隐私 / 自定义」隐私等级、工作区密钥加密、以及跨端 `sessionPeers` 一键配对互访。
- **价目、工具显隐与 CC Switch**（`/settings#prices`、`#tools`、`#ccswitch`）：支持 USD/CNY 展示与汇率设置、模型自定义价格与在线目录导入、按 `(设备, 工具)` 精细控制看板可见性，以及 CC Switch 独立开关与增量状态面板。

<img src="./assets/screenshot-sync.png" alt="DoraMonitor 多端同步与隐私设置" width="100%" />

---

## 支持工具矩阵

| 工具 | 用量采集 | 会话浏览 | MCP & Skills 托管 | 多端同步支持 |
| --- | :---: | :---: | :---: | :---: |
| **Kimi Code** | ✅ | ✅（含读写管理） | ✅ | ✅ |
| **Codex** | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | ✅ | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | ✅ | ✅ | ✅ |
| **dsh** | ✅ | ✅ | ✅ | ✅ |
| **Oh My Pi (`omp`)** | ✅ | ✅ | ✅ | ✅ |
| **Grok Build (Cursor)** | ✅（CLI 本地 `usage.json` + 账号日总量对账） | — | ✅ | ✅（用量汇总） |
| **Gemini CLI** | — | — | ✅ | ✅（配置清单） |

> 某个工具不存在或本地数据损坏时，不影响其他工具正常加载；所有 SQLite 数据源一律以只读方式打开。

<details>
<summary>展开查看各工具默认数据目录与环境变量覆盖</summary>

| 工具 | 默认数据目录 | 环境变量覆盖 | 统计 / 备注 |
| --- | --- | --- | --- |
| Kimi Code | `~/.kimi-code/sessions/**/wire.jsonl` | `KIMI_CODE_HOME` | Token、缓存写/读、fork 去重 |
| Codex | `~/.codex/sessions/**` 与归档目录 | `CODEX_HOME` | Token、速度、TTFT（支持 `.zst`） |
| Claude Code | `~/.claude/projects/**/*.jsonl` | `CLAUDE_CONFIG_DIR` | Token、分级缓存写入 |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/conversations/*.db` | `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` | 聚合 App、CLI 与 WSL 各发行版（`ANTIGRAVITY_INCLUDE_WSL=1`） |
| ZCode | `~/.zcode/cli/db/db.sqlite` | `ZCODE_HOME` | Token、JOIN `session` 归属工作区 |
| dsh | `~/.dsh/sessions/**` | `DSH_HOME` | Token、多帧 zstd、路由模型映射 |
| Oh My Pi | `~/.omp/agent/sessions/**`（兼容 `~/.pi/agent`） | `PI_CODING_AGENT_DIR` | Token、逐请求 |
| Grok Build (Cursor) | `%APPDATA%\Cursor` + `~/.grok/agent-host/sessions/*/usage.json` | `CURSOR_HOME` / `GROK_HOME` | CLI 逐轮精确拆分与 `cursor.com` 账号残余对账防双算 |

更多口径与去重细节见[数据源与采集文档](./docs/tools.md)与[配置与环境变量](./docs/configuration.md)。

</details>

---

## 30 秒快速开始

> **环境要求**：Node.js **22.13+**（推荐 24.x），无需安装外部数据库、Rust 工具链或管理员权限。

### 方式一：npm 全局安装（推荐）

```bash
npm install -g doramonitor
doramonitor
```

启动后自动打开 <http://127.0.0.1:3847>。npm 包已内置预构建前端产物，开箱即用。

### 方式二：一键安装与开机自启

只使用 nodejs.org 与 npm 官方源，不含任何私人同步配置；缺少 Node.js 时会自动为用户级目录下载便携版 Node 22。

- **Linux / WSL**（无需 sudo，注册 `doramonitor-web.service` 并立即启动）：

  ```bash
  bash scripts/install-linux.sh --with-web --start
  ```

- **Windows PowerShell**（注册隐藏登录计划任务 `doramonitor-web` 并立即启动）：

  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/install-windows.ps1 -WithWeb -Start
  ```

<details>
<summary>从源码部署、开发模式与 Windows 备用启动</summary>

```bash
git clone https://github.com/DoraJasmine/DoraMonitor.git
cd DoraMonitor
npm run deploy          # 检查 Node >=22.13、npm ci 并构建前端
npm start               # 启动 Web 看板（--skip-install 可跳过依赖重装）
```

- 前端热更新开发：`npm run dev`（同时启动 API `:3847` 与 Vite `:5173`）
- 手动后台启动：`doramonitor web --background --no-open`
- Windows 备用脚本：双击 `scripts/start-windows.bat` 或运行 `scripts/register-autostart.ps1`；跨平台也可执行 `npm run deploy -- --background`

部署排查与端口修改见[部署与运行](./docs/deployment.md)。

</details>

---

## CLI 命令速查

```text
doramonitor [web]                 启动 Web 看板（含后台采集与同步调度）
doramonitor web -d --no-open     后台启动且不打开浏览器
doramonitor status                输出单行用量摘要（适配终端 / tmux）
doramonitor sync                  手动执行一次多设备同步
doramonitor ccswitch sync|status  写入或查看 CC Switch 桥接状态
doramonitor tools                 列出检测到的工具与数据目录
doramonitor stop                  停止本机 3847 上的 Web 服务
doramonitor --help                查看全部参数
```

在 `~/.tmux.conf` 中直接 `cat ~/.doramonitor/status.cache` 即可零开销展示状态栏（完整参数见[CLI 文档](./docs/cli.md)）。

---

## 隐私与安全

- **仅读取用量元数据**：采集器不解析代码、仓库文件或模型凭据；会话预览仅限明确打开会话详情时即时读取，并自动脱敏疑似密钥文本。
- **默认本机回环**：服务默认仅绑定 `127.0.0.1` 且不开放 CORS，写接口实施同源校验。
- **同步与节点默认关闭**：多设备上传与对端远程会话只读访问均默认关闭；WebDAV 密码与 `sessionNode` 令牌只保存在本机 `~/.doramonitor/config.json`，永不写入同步目录或同步清单。
- **Grok Build / Cursor 账号接口例外**：Grok Build CLI 会话直接从本地 `usage.json` 只读采集；桌面端因不在本地写入 Token 记录，仅在采集阶段从本机登录态提取令牌请求 cursor.com 官方用量接口，令牌仅驻留内存、不落盘也不记日志。

```text
本地工具日志/SQLite (只读) ─▶ 本机分析与 SQLite 行存 ─▶ http://127.0.0.1:3847 看板
                                      │
                           (可选，显式启用后触发)
                                      ▼
                     Local / SSH / WebDAV 脱敏同步目录
                    (日汇总 + 可选加密工作区 + MCP/Skills 清单)
```

详见[隐私与安全](./docs/privacy.md)与[已知限制](./docs/limitations.md)。

---

## 文档导航

| 主题 | 文档 | 说明 |
| --- | --- | --- |
| 总览与使用 | [功能详解](./docs/features.md) · [多设备同步](./docs/sync.md) · [会话管理](./docs/sessions.md) | 页面使用、同步协议 v7、工作区加密与 CC Switch 桥接 |
| 数据与计价 | [数据源与采集](./docs/tools.md) · [计价体系](./docs/pricing.md) · [已知限制](./docs/limitations.md) | Token 口径、去重规则、CNY 账本与边界说明 |
| 部署与配置 | [配置与环境变量](./docs/configuration.md) · [CLI 手册](./docs/cli.md) · [部署排查](./docs/deployment.md) | 配置文件结构、自启服务管理与常见故障排查 |
| 架构与开发 | [系统架构](./docs/architecture.md) · [HTTP API](./docs/api.md) · [开发指南](./docs/development.md) · [发布检查](./docs/release.md) | 模块地图、接口列表、测试门禁与新增采集器规范 |

> API 文档直达：[docs/api.md](./docs/api.md) · 完整索引：[docs/README.md](./docs/README.md)

---

## 验证、贡献与许可

```bash
npm test
npm run build
npm pack --dry-run
```

GitHub Actions 在 Ubuntu / Windows 与 Node 22 / 24 矩阵上运行完整测试与打包检查；新增工具采集器或 API 规范请参考[开发指南](./docs/development.md)。

**许可证与来源**：[MIT](./LICENSE)。本项目基于 [kimicode-dashboard](https://github.com/JochenYang/kimicode-dashboard) 进行深度重构与扩展，保留原项目版权与 MIT 许可；详细署名说明见 [NOTICE](./NOTICE)。
