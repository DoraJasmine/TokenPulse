# DoraMonitor 轻量桌面化（方案 B）与通用发布部署（方案 A）实施与交接文档

> **文档用途**：面向接手开发者的架构设计、实测基线、分阶段实施清单与仓库交接指南。

---

## 1. 仓库交接状态（截至 2026-11-29）

### 1.1 当前 Git 状态与近期基线

- **当前 HEAD**：`315213a`（`feat: add custom date/time range picker on insights page`）
- **上一里程碑**：`68320dd`（`feat: fix speed/TTFT accuracy, add = vs approx prefix and tok/s unit`）
- **工作区待提交改动（已完成并本地验证，尚未 commit / push）**：
  - [`web/src/pages/UsageInsightsPage.jsx`](../web/src/pages/UsageInsightsPage.jsx)
  - [`web/src/components/insights/InsightTables.jsx`](../web/src/components/insights/InsightTables.jsx)
  - [`web/src/App.jsx`](../web/src/App.jsx)
  - **改动内容**：Phase 0 第一项——修复洞察页开启「结束时间跟随当前时刻（`liveEnd`）」时每 30 秒触发全屏 `opacity-60` 闪烁、表格闪成「扫描中…」并重置分页回第 1 页的问题，改为后台静默刷新。
- **注意**：个人审查笔记属于仓库所有者本地文档（若看到未跟踪文档请勿擅自提交/推送）。

### 1.2 开发与测试基线

- **Node 运行时要求**：[`package.json`](../package.json) 要求 `node >= 22.13`（SQLite 存储层 [`src/store.js`](../src/store.js) 依赖内置 `node:sqlite`）。
  - 注意部分 Linux/WSL 环境默认 `/usr/bin/node` 可能是 Node 20，跑单测与启动服务务必使用 Node 22+。
- **常用校验命令**：
  - 代码检查：`npm run lint`（Windows PowerShell 若策略限制可直接运行 `node node_modules/eslint/bin/eslint.js . --quiet`）
  - 前端打包：`npm run build`（或 `node node_modules/vite/bin/vite.js build`）
  - 完整测试：`npm test`（当前 Windows Node 24 下 **407 / 407 全部通过**）
  - 前端专项：`node --test test/frontend-libs.test.js test/frontend-components.test.js`（**12 / 12 通过**）

---

## 2. 现状实测与架构评估

### 2.1 运行时实测基线（Windows 本机）

| 指标 | 实测值 | 根因分析 |
|---|---|---|
| **在线双进程总内存** | `doramonitor.js daemon` **393.5 MB** + `server.js --port 3847` **309.2 MB** = **702.7 MB** | 守护进程与 Web 服务拆成两个独立 V8 进程，双倍占用 Node 运行时、SQLite 连接与缓存。 |
| **冷扫描堆剖析（`--expose-gc`）** | Node 启动底座 **76.9 MB** → `collect()` 后 RSS **225.5 MB**（`heapUsed 73.6 MB`）→ 手动 GC 后实际活对象仅 **`30.4 MB`** | 高内存主因不是数据规模本身，而是：**双进程重复 + 短期解析对象懒 GC 扩堆 + [`src/collect.js`](../src/collect.js) 在 `storeOn = true` 入库后仍保留未按窗口裁剪的全量非分桶记录（如 `zcode` / `antigravity` / `omp`）及全套内存 `buckets`**。 |
| **生产依赖规模** | 仅 2 个生产依赖：`fzstd`（WASM）与 `smol-toml`（纯 JS）；SQLite 用内置 `node:sqlite`。 | **无 C++ 原生插件，无需各端编译工具链交叉编原生模块**。 |
| **跨平台逻辑现状** | [`src/cursor-usage.js`](../src/cursor-usage.js)、[`src/tools/antigravity.js`](../src/tools/antigravity.js)、[`src/doramonitor.js`](../src/doramonitor.js) 均已有 `win32`/`darwin`/Linux 适配分支。 | 核心业务已跨平台；无需为了多端构建或桌面端重写业务逻辑。 |

### 2.2 关键架构结论

1. **不需要推翻现有架构（无需 Rust 重写采集器/聚合层）**
   - 前端 React + Vite 产物（`dist/`）唯一通过 [`web/src/lib/backend.js`](../web/src/lib/backend.js) 通信；后端采集、SQLite、定价、Sync 核心模块已有 407 项测试护航。
   - **唯一需要调整的两处轻量收敛**：
     - 将 `daemon` 与 `server` 合并为**单进程可嵌入运行模式**（`server.js --with-daemon`）；
     - 清理 [`web/src/lib/backend.js`](../web/src/lib/backend.js) 中后端并不存在的空 Rust `invoke(...)` 死分支，仅保留 `@tauri-apps/plugin-shell` / 更新器等原生交互，业务 API 统一走本机回环 HTTP（`127.0.0.1:<port>`）。
2. **关于端口、`.exe` 与共存能力**
   - **为什么保留仅本机回环端口（`127.0.0.1:<port>`，绝不监听 `0.0.0.0`）**：零成本复用 30+ `/api/*` 路由，且这是**桌面端与浏览器 Web 端共存共享同一后台**的必要条件；同时可通过 `--port 0` 或冲突探测顺延规避端口冲突。
   - **桌面端与 Web 端共存策略（附着优先 + 自动拉起）**：Tauri 启动先探测目标端口 `/api/health`，若外部已有实例运行则直接附着连接（零额外内存、不抢 SQLite 锁）；未运行才拉起自带单进程 Sidecar。
   - **`.exe` 交付形式**：Tauri 原生产出 Windows NSIS `setup.exe` / `.msi`（压缩包约 **25–35 MB**）及便携目录版 `.zip`（内置 `doramonitor.exe` + 同目录运行时）。
   - **多端构建**：依靠 GitHub Actions 矩阵（`windows-latest` / `ubuntu-22.04` / `macos-latest`）分别编对应桌面端，并共用一套预构建运行时包 `doramonitor-runtime`；macOS 公证签名可作为可选增强步骤。

---

## 3. 目标整体架构

```mermaid
flowchart TD
    TAG["Git Tag Release (CI)"] --> BUILD["npm run lint && npm test && npm run build && npm prune --omit=dev"]
    BUILD --> RT["共享核心产物: doramonitor-runtime.tar.gz\n(src/ + dist/ + 仅 fzstd/smol-toml)"]

    RT --> PLANA["方案 A: Headless / WSL / Linux / CLI"]
    RT --> PLANB["方案 B: Tauri v2 桌面端 (NSIS .exe / .msi / .dmg / .AppImage)"]

    PLANA --> INST["curl / irm 一键安装器\n锁定 Node 22+ 路径 & 保留自定义 port"]
    PLANA --> UPD["self-update.js ('release' 通道)\n校验 SHA256 后原子替换并重启"]

    PLANB --> TRAY["Tauri Rust 壳 + 系统托盘\n(关窗销毁 WebView 释放 UI 内存)"]
    PLANB --> SIDECAR["附着优先 / 单进程 Sidecar:\nnode server.js --with-daemon --max-old-space-size=192"]
    PLANB --> TUPD["tauri-plugin-updater (签名 latest.json)\n更新前优雅停止自启 Sidecar 防文件锁"]
```

---

## 4. 分阶段开发与验收清单

### Phase 0：无感刷新修复与单进程内存瘦身（已完成 1/2）

- [x] **1. 修复 30s 突兀刷新与分页跳回**（已完成，待随下一批一起 commit）
  - 文件：[`UsageInsightsPage.jsx`](../web/src/pages/UsageInsightsPage.jsx)、[`InsightTables.jsx`](../web/src/components/insights/InsightTables.jsx)、[`App.jsx`](../web/src/App.jsx)
- [ ] **2. 单进程合并（`server.js --with-daemon`）**
  - 将 [`src/cli.js`](../src/cli.js) 中的 `startQuotaSampler`、周期 `collect()` 扫盘、`maybeSync()`、`maybeBridge()` 与状态文件写回抽出为可复用的调度器模块（如 `src/daemon-runner.js`）。
  - [`src/server.js`](../src/server.js) 支持 `--with-daemon`（以及对应配置/启动参数），单进程内复用同一 SQLite 与内存状态；保留原 `doramonitor daemon` CLI 命令向后兼容。
  - 更新 Windows [`scripts/register-autostart.ps1`](../scripts/register-autostart.ps1) / [`scripts/start-windows.bat`](../scripts/start-windows.bat) 与 Linux systemd 模板默认使用单进程启动。
- [ ] **3. 内存治理**
  - [`src/collect.js`](../src/collect.js)：当 `storeOn === true` 且记录已入 SQLite 后，对非 `BUCKET_TOOLS` 同样截断或释放历史 `out.records` 与冗余 `buckets`，避免全量对象长驻堆中。
  - [`src/sync.js`](../src/sync.js)：为 `peerRecordsCached()` 的 `peerRecordsMemo` 增加空闲超时释放（例如 60s 无访问后自动清缓存，下次按需重建）。
  - 为服务/Sidecar 启动参数统一加上 `--max-old-space-size=192`（可根据机器负载配置覆盖）。
- **Phase 0 验收标准**：
  - 全部单测通过（407+）。
  - Windows 单进程常驻工作集较当前 **702.7 MB** 下降 50% 以上（目标 **100–200 MB** 区间），且停止出现双进程抢写 `usage.db` 锁告警。

---

### Phase 1：方案 A — 通用 GitHub Release 分发与零依赖升级器

- [ ] **1. Release 构建工作流（`.github/workflows/release.yml`）**
  - 触发：`v*.*.*` git tag。
  - 步骤：`npm run lint` → `npm test` → `npm run build` → `npm prune --omit=dev` → 打包 `doramonitor-runtime-vX.Y.Z.tar.gz` 与 `.zip`（仅含 `package.json`, `src/`, `dist/`, `scripts/`, `assets/`, `node_modules/`），生成 `SHA256SUMS.txt` 并发布至 GitHub Releases。
- [ ] **2. 持久化安装元数据（`~/.doramonitor/install.json`）**
  - 记录 `{ mode: "release" | "npm" | "source", port, host, nodeBin, installDir, withWeb }`。
  - 重装或升级时先读取已有 `install.json`（及现存 systemd/计划任务中的端口与 host），严禁再用默认 `3847` 覆盖用户自定义端口（如 WSL `3848`）。
- [ ] **3. 重构 [`scripts/install-linux.sh`](../scripts/install-linux.sh) 与 [`scripts/install-windows.ps1`](../scripts/install-windows.ps1)**
  - 默认优先从 GitHub Release 拉取预构建包，可选 `--from npm|source`；增加 `--port <p>`、`--host <addr>`。
  - Linux / WSL 严格检测支持 `node:sqlite` 的 Node `>= 22.13`（实跑 `node -e "require('node:sqlite')"` 探测）；若仅存在 Node 20（如 `/usr/bin/node v20.20.2`），自动部署便携 Node 22.x 到专用目录并写入服务 `ExecStart` 绝对路径，隔离系统旧版 Node。
- [ ] **4. 升级 [`src/self-update.js`](../src/self-update.js)**
  - 在原有 `"source"` 与 `"npm"` 两种更新模式基础上新增 `"release"` 模式：查询 GitHub Releases API → 下载对应包并校验 SHA256 → 停止服务 → 解压原子替换程序目录（保留 `~/.doramonitor` 数据和 `install.json`）→ 用原端口/参数重启。
- **Phase 1 验收标准**：
  - 在无 git、无系统 Node 22 的干净 Linux/WSL/Windows 环境，通过单条安装脚本安装后直接启动成功。
  - 从旧 Release 升级到新 Release 后，历史数据完好，原有自定义端口保持不变。

---

### Phase 2：方案 B — Tauri v2 轻量桌面端壳

- [ ] **1. 初始化 `src-tauri/`（Tauri v2）**
  - 最小插件集：`tauri-plugin-shell`、`tauri-plugin-single-instance`、`tauri-plugin-autostart`、`tauri-plugin-updater`、`tauri-plugin-process`。
  - 配置 `src-tauri/capabilities/default.json` 最小权限集（仅允许调用自有 sidecar 与外部浏览器打开）。
- [ ] **2. 附着优先 + Sidecar 生命周期管理（Rust 侧）**
  - 准备目标三元组命名的 Node 运行时 `src-tauri/binaries/dora-node-<target-triple>[.exe]`（Windows/macOS/Linux 按架构在 CI 拉官方精简二进制），搭配内置 `runtime/` 资源目录运行单进程 `server.js --with-daemon --max-old-space-size=192`。
  - **启动探测**：先探活目标端口（默认 `127.0.0.1:3847/api/health`）；若已有外部实例运行，直接附着并标记 `owns_sidecar = false`；否则分配可用端口拉起 Sidecar，监听就绪信号后再显示主窗口（消除白屏）。
  - **安全退出**：监听退出事件及自动更新前钩子，若 `owns_sidecar == true`，必须先向 Sidecar 发优雅退出信号并等待进程退出再杀除/覆盖安装，避免 Windows `.exe` 文件锁导致更新失败。
- [ ] **3. 托盘模式与 WebView 内存释放**
  - 点击主窗口关闭按钮默认隐藏进系统托盘并**销毁主 WebView 窗口**（仅保留 Rust 主进程 + 后台服务端），托盘菜单提供：「打开仪表盘」「立即扫描同步」「开机自启开关」「检查更新」「退出」。
- [ ] **4. 清理 [`web/src/lib/backend.js`](../web/src/lib/backend.js)**
  - 统一通过本机 HTTP `origin` 请求 `/api/*`，移除不存在的 Rust `invoke()` 分支，保留外链打开和更新器桥接。
- **Phase 2 验收标准**：
  - Windows 下双开阻止生效；关闭窗口进托盘后，Task Manager 仅见 Rust 主进程（约 10–20 MB）+ 单 Node 后端进程，WebView2 子进程释放归零；点击托盘 1 秒内重建打开窗口。
  - 先用 CLI 启动 `3847` 后再打开桌面端，能正常附着共存且不额外起第二个后端。

---

### Phase 3：桌面多端发布与签名自动更新

- [ ] **1. 扩展 `.github/workflows/release.yml` 矩阵**
  - `windows-latest`：构建 NSIS `*-setup.exe`、`.msi` 与便携 `.zip`。
  - `ubuntu-22.04`：构建 `.AppImage` / `.deb`（按需启用）。
  - `macos-latest`：构建 `.dmg` / `.app.tar.gz`（按需启用签名公证）。
  - 使用 `TAURI_SIGNING_PRIVATE_KEY` 对安装包签名并统一生成发布清单 `latest.json` 上传 Release。
- [ ] **2. 端到端联调清单**
  - 桌面端内点击「检查更新」→ 下载更新包 → 优雅停 Sidecar → 安装重启完成版本号升级。
  - Windows 桌面端（`3847`）与 WSL 方案 A 守护服务（`3848`）跨端 peer 同步正常。

---

## 5. 关键源码入口速查（给接手开发者的地图）

| 模块 | 路径 | 职责说明 |
|---|---|---|
| 命令行入口 | [`src/doramonitor.js`](../src/doramonitor.js) | `web` / `daemon` / `stop` / `sync` / `ccswitch` 子命令分发与 Windows VBS 隐藏拉起 |
| 守护进程循环 | [`src/cli.js`](../src/cli.js) | 现状中周期 scan / sync / ccswitch 调度所在地（Phase 0 拆分目标） |
| HTTP 与 API 服务 | [`src/server.js`](../src/server.js) | 全部 `/api/*` 路由、静态资源托管与 `requestAllowed` 同源安全校验 |
| 采集调度与缓存 | [`src/collect.js`](../src/collect.js) | 调度 [`src/tools/*.js`](../src/tools)，存在 `cache.byTool` 内存优化空间 |
| SQLite 持久化 | [`src/store.js`](../src/store.js) | 基于 Node 22+ `node:sqlite` 的用量行存与聚合查询 |
| 多端同步与缓存 | [`src/sync.js`](../src/sync.js) | 跨设备摘要同步、`peerRecordsCached()` 与工作区汇总 |
| 自更新编排器 | [`src/self-update.js`](../src/self-update.js) | 现状支持 `source` 与 `npm` 模式（Phase 1 新增 `release` 模式） |
| 部署/安装脚本 | [`scripts/deploy.js`](../scripts/deploy.js)、[`scripts/install-linux.sh`](../scripts/install-linux.sh)、[`scripts/install-windows.ps1`](../scripts/install-windows.ps1) | 源码部署与跨平台安装脚本 |
| 前端数据访问层 | [`web/src/lib/backend.js`](../web/src/lib/backend.js) | 需清理无效 Rust `invoke()` 分支、统一 HTTP + Tauri 壳桥接 |
