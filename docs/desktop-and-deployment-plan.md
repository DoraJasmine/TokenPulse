# DoraMonitor 桌面客户端、性能优化与发布实施方案

> **文档用途**：桌面客户端实施的总方案与阶段交接文档。目标是保留现有 Node.js 业务核心，交付低内存、响应快、安装包较小的常驻桌面应用。
>
> **当前决策**：采用 **Tauri v2 + 内置 React + Node.js Sidecar + 本机回环 HTTP**。先做 Windows x64，再按需求扩展 macOS / Linux。
>
> **更新日期**：2026-11-29。

---

## 1. 背景与结论

DoraMonitor 当前已经具备完整的本地采集、SQLite 行存、聚合计价、额度、同步、CLI 和 React Web UI。桌面化的主要问题不是重写业务，而是：

1. Web 与 daemon 两个 Node.js 进程重复占用运行时、缓存和数据库连接；
2. 部分采集记录、peer 记录和聚合结果长期驻留内存；
3. 周期任务分散，可能重复扫描和重复构造聚合视图；
4. 当前没有真正的桌面壳、Sidecar 生命周期和桌面更新链路；
5. 安装包需要避免捆绑 Chromium、开发依赖和不必要的 Node.js 工具。

最终选择：

- 不使用 Electron，不捆绑 Chromium；
- 不使用 Rust 重写采集、聚合、计价或同步；
- 不采用 Node SEA、pkg、nexe 或 UPX 作为主要压缩手段；
- 使用 Tauri 管理窗口、托盘、单实例、自启、更新和 Sidecar；
- 业务 API 继续统一走 `127.0.0.1:<port>` 的 HTTP `/api/*`；
- 合并 Web 与 daemon 为可嵌入的单进程模式，同时保留原 CLI 兼容入口；
- 桌面安装包携带 Node.js、生产运行时和前端，用户无需安装 Node.js、npm、git 或 Rust。

通用 Headless Release 自更新器不再是桌面客户端的前置依赖。现有 npm / source 自更新方式保留，桌面端单独使用 Tauri 签名更新。

---

## 2. 参考的成熟架构与官方方案

### 2.1 Tauri Sidecar

[Tauri Sidecar 官方文档](https://v2.tauri.app/develop/sidecar/)支持通过 `bundle.externalBin` 携带外部可执行文件，并以目标三元组区分平台二进制。Rust 侧通过 Shell 插件启动 Sidecar、传递参数、读取 stdout / stderr，并写入 stdin。

本项目将 Node.js 本身作为 Sidecar，业务运行时作为只读资源随应用分发。

### 2.2 桌面壳管理本地核心进程

[Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)采用 Tauri 桌面层管理本地核心进程的成熟分层方式。本项目只借鉴其进程管理、托盘和桌面职责分离，不引入其系统服务、代理或特权组件。

### 2.3 单实例、更新与 CI

- [Tauri Single Instance](https://v2.tauri.app/plugin/single-instance/)：阻止双开，第二次启动时聚焦或重建主窗口；
- [Tauri Autostart](https://v2.tauri.app/plugin/autostart/)：登录时启动桌面壳，而不是分别启动多个 Node.js 进程；
- [Tauri Updater](https://v2.tauri.app/plugin/updater/)：验证签名更新包、下载、安装和重启；
- [tauri-action](https://github.com/tauri-apps/tauri-action)：构建安装包、更新产物并上传 GitHub Release；
- [Tauri Logging](https://v2.tauri.app/plugin/logging/)：桌面和 Sidecar 日志落盘、限制大小与轮转。

### 2.4 WebView2 与安装包大小

[Tauri Windows Installer 官方文档](https://v2.tauri.app/distribute/windows-installer/)列出的 WebView2 安装方式：

| 方式 | 额外安装包体积 | 网络要求 |
| --- | ---: | --- |
| `downloadBootstrapper` | 约 0 MB | 仅系统缺少 WebView2 时需要联网 |
| `embedBootstrapper` | 约 1.8 MB | 仅系统缺少 WebView2 时需要联网 |
| `offlineInstaller` | 约 127 MB | 不需要 |
| `fixedVersion` | 约 180 MB | 不需要 |

首版选择 `downloadBootstrapper`，不为完全离线安装额外携带约 127 MB 的 WebView2。

### 2.5 为什么不采用 Node SEA

[Node.js Single Executable Applications](https://nodejs.org/api/single-executable-applications/)仍需复制 Node.js 二进制并向其中注入脚本 Blob。它不会去掉 V8、Node.js 标准库和 `node:sqlite` 运行时，不能显著降低体积，反而增加二进制修改、签名和跨平台构建步骤。

---

## 3. 当前项目基线与约束

### 3.1 当前代码形态

- 后端：CommonJS、原生 `http.createServer`，入口为 [`src/server.js`](../src/server.js)；
- 存储：[`src/store.js`](../src/store.js) 是 SQLite 唯一存储边界；
- 采集：[`src/collect.js`](../src/collect.js) 统一调度 [`src/tools/`](../src/tools/)；
- 前端：React 19 + Vite 6，源码位于 [`web/`](../web/)，构建到 `dist/`；
- 后台任务：[`src/cli.js`](../src/cli.js) 中的 daemon 负责状态、额度、扫描、同步和 CC Switch；
- 运行时生产依赖：仅 `fzstd` 和 `smol-toml`；
- 数据目录：`~/.doramonitor`，桌面安装和升级不得改变现有数据归属；
- 桌面现状：只有 [`web/src/lib/backend.js`](../web/src/lib/backend.js) 的 Tauri 预留，没有 `src-tauri/`；
- CI 现状：只有 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)，尚无桌面 Release 工作流。

### 3.2 当前 Git 交接状态

- 当前 HEAD：`aa60b73`（`fix: silent background refresh on live custom range & add desktop/deployment plan`）；
- 洞察页 `liveEnd` 后台静默刷新修复已经提交，不再属于待提交工作；
- `docs/code-review-2026-11-29.md` 是仓库所有者的本地未跟踪笔记，不得擅自加入提交；
- 后续每个阶段开始前重新执行 `git status`，不得依赖本节的历史状态。

### 3.3 原内存基线

原方案在本机记录：

- `doramonitor.js daemon`：约 393.5 MB；
- `server.js --port 3847`：约 309.2 MB；
- 双进程合计：约 702.7 MB；
- 冷扫描后大量短期解析对象尚未 GC，非分桶工具在入库后仍保留全量 records。

该数值只作为本机优化前基线。实施时必须使用同一数据、同一 Node.js 大版本和同一测量方式复测，不能用空环境结果替代。

---

## 4. 目标与非目标

### 4.1 Windows 首版目标

- Windows x64 每用户 NSIS `setup.exe`，默认不需要管理员权限；
- 系统托盘、开机自启、单实例、关窗释放 WebView、签名自动更新；
- 内置 Node.js 24 LTS、生产运行时和 React 前端；
- 默认仅监听 `127.0.0.1`；
- 桌面端可附着已有 CLI / Web 后台，也可启动自己的 Sidecar；
- 保留 npm、源码、CLI、浏览器、Linux / WSL 使用方式；
- 安装、升级和默认卸载均不删除 `~/.doramonitor`。

### 4.2 首版非目标

以下事项不阻塞 Windows 首版：

- macOS / Linux 桌面安装包；
- Windows ARM64；
- MSI、便携 ZIP 与 NSIS 同时维护；
- 通用 Headless Release 自更新器；
- Rust 重写业务核心；
- Node SEA 单文件封装；
- 内嵌离线 WebView2；
- worker_thread 或复杂多进程调度。

---

## 5. 总体架构

```text
DoraMonitor.exe — Rust / Tauri
├─ 主窗口、托盘、单实例、开机自启
├─ 桌面更新、日志、外部链接
└─ BackendManager
   ├─ 附着模式：连接已有 127.0.0.1:3847
   └─ 自有模式：启动 dora-node.exe
                  └─ runtime/src/server.js
                     --managed --with-daemon --no-open

React 前端
├─ 业务数据：HTTP /api/*
└─ 桌面能力：少量 Tauri command / plugin

浏览器 / CLI / 桌面端
└─ 共用同一个兼容的本机后台

数据
└─ ~/.doramonitor
   ├─ doramonitor.db
   ├─ config.json
   ├─ 同步、额度和状态数据
   └─ 日志与桌面运行状态
```

### 5.1 对现有分层架构的影响

方案只调整**进程组装方式**并新增**桌面适配层**，不推翻业务分层：

```text
桌面层（新增）
  Tauri：窗口、托盘、自启、更新、Sidecar 生命周期
                   │
前端层             ▼
  React + backend.js：HTTP origin 解析与少量桌面桥接
                   │ 同一套 /api/*
应用服务层         ▼
  server.js：HTTP 路由、参数、DTO、错误映射
  daemon-runner.js：扫描、同步、额度等周期调度（新增）
                   │
业务与数据层       ▼
  collect.js / tools/* / store.js
  aggregate.js / pricing.js / sync.js / quota-*.js
```

必须持续遵守：

1. `store.js` 仍是 SQLite 唯一入口，Rust 和其他模块不得绕过它直接写 SQL；
2. `collect.js` 仍是采集调度入口，桌面层不得直接调用工具采集器；
3. daemon 单进程合并不是把调度循环复制进 HTTP 路由；
4. 业务 API 不复制成几十套 Rust `invoke()`；
5. 前端不得绕过 API 直接查询 SQLite；
6. 计价、聚合、额度和同步规则继续由现有 Node.js 模块负责。

---

## 6. 桌面进程与生命周期设计

### 6.1 BackendManager 状态机

```text
Stopped
   │ probe
   ▼
Probing ───────────────► Attached
   │ no compatible server
   ▼
Starting ──────────────► RunningOwned
   │ spawn failure          │ exit / crash
   ▼                        ▼
BackingOff ◄────────── Restarting
   │ retry budget exhausted
   ▼
Failed

RunningOwned ── quit / update ──► Stopping ──► Stopped
Attached ───── quit / update ──► Stopped（不停止外部后台）
```

状态必须显式记录 `ownsSidecar`，不能通过“端口是否等于 3847”推断进程所有权。

### 6.2 附着优先与端口回退

启动顺序：

1. 尽早注册单实例；
2. 请求 `127.0.0.1:3847/api/health`；
3. 只有产品标识和 API 主版本兼容才附着；
4. 没有实例时启动自有 Node.js；
5. 3847 被其他程序占用或版本不兼容时，以 `--port 0` 获取系统空闲端口；
6. 收到 Node.js `ready` 消息并确认真实端口后创建主窗口。

健康检查升级为：

```json
{
  "ok": true,
  "product": "doramonitor",
  "version": "x.y.z",
  "apiVersion": 1
}
```

不返回工作区、账号、配置或其他敏感信息。

当前 [`src/server.js`](../src/server.js) 的 `Number(value) || 3847` 会使 `--port 0` 失效，必须单独修正，并从 `server.address().port` 返回真实端口。

### 6.3 stdio 托管协议

自有 Node.js 使用 `--managed`，通过 stdio 与 Rust 通信：

- stdout：版本化 `ready`、实际端口、状态和日志；
- stdin：接收 `shutdown` 等少量控制消息；
- Rust 请求退出后等待优雅关闭，超时后才强制结束；
- Rust 异常退出导致 stdin 关闭时，Node.js 自动退出，避免孤儿进程；
- 不新增无鉴权的 `/api/shutdown` HTTP 端点；
- Windows 不依赖 `SIGTERM` 完成桌面 Sidecar 的优雅退出。

Node.js 关闭顺序：停止接受新请求 → 停止调度器和采样器 → 等待进行中的同步收尾或超时 → 关闭 HTTP Server → 关闭 store → 退出。

### 6.4 崩溃恢复

- Sidecar 异常退出采用 1s、2s、5s、最长 30s 的退避；
- 连续失败达到预算后进入 `Failed`，暂停自动重启并展示诊断入口；
- 禁止无间隔重启风暴；
- 附着的外部后台消失时，只提示断线，由明确策略决定是否启动自有 Sidecar，不得反复争抢端口。

### 6.5 单实例、关窗与托盘

- 第二次启动：窗口存在则显示并聚焦，不存在则重建；
- 主窗口关闭：销毁窗口和 WebView，保留托盘与后台；
- 托盘打开：按需重建窗口；
- 托盘退出：只停止 `owned` Sidecar，附着的外部后台继续运行；
- 登录自启：启动 Tauri 并传 `--minimized`，只创建托盘和后台，不弹出主窗口；
- 不能把 `hide()` 当作销毁 WebView，必须验证应用所属 WebView2 子进程确实释放。

托盘菜单首版包括：打开仪表盘、立即扫描同步、开机自启、检查更新、退出。

---

## 7. 前端、HTTP 与安全边界

### 7.1 内置前端与 API origin

Tauri 加载打包的 `dist/`，不直接加载远程网页。启动时由少量原生命令提供：

```json
{
  "apiOrigin": "http://127.0.0.1:3847",
  "backendMode": "owned",
  "backendVersion": "x.y.z",
  "apiVersion": 1
}
```

[`web/src/lib/backend.js`](../web/src/lib/backend.js) 统一处理：

- 浏览器：使用相对 `/api/*`；
- Tauri：读取启动信息并拼接 `apiOrigin`；
- 业务请求：统一 HTTP；
- 桌面更新和外部链接：使用明确的桌面桥接。

### 7.2 安全要求

- Sidecar 和外部后台默认只绑定 `127.0.0.1`；
- CSP 仅允许 Tauri IPC 和必要的回环 HTTP 连接；
- 服务端仅显式允许 Windows / macOS 的 Tauri Origin；
- 不使用 `Access-Control-Allow-Origin: *`；
- 保留 Host 检查、DNS rebinding 防护和跨站写请求防护；
- Shell capability 只允许固定 Sidecar 名称和受限参数，不开放任意命令执行；
- 外部链接仅允许预期协议，不开放任意文件执行；
- 更新只接受 HTTPS 和有效 Tauri 签名；
- 桌面 runtime 禁用 npm / source 自更新入口，避免误执行不存在的 npm 或更新错误目录。

---

## 8. 内存与性能优化

### 8.1 建立可重复基线

新增 profiling 入口，至少记录：

- RSS、Windows 工作集和 Private Bytes；
- `heapUsed`、`heapTotal`、`external`；
- 冷扫描与增量扫描耗时；
- API 延迟和事件循环阻塞；
- records、日桶、peer 缓存、聚合缓存规模；
- 安装包、安装目录和主要组成文件大小。

测量数据：

1. 空环境；
2. 当前本机真实数据，只读、不提交；
3. 合成大数据与 90 天 peer 数据。

生产运行不使用 `--expose-gc`。GC 后活对象只作为诊断数据，不能代替自然常驻内存验收。

### 8.2 单进程与调度共享

抽取 [`src/daemon-runner.js`](../src/daemon-runner.js)，让 standalone daemon 和 `server.js --with-daemon` 共用：

- 状态缓存；
- 周期扫描；
- 额度采样；
- 多设备同步；
- CC Switch；
- PID 心跳；
- 启动、停止与异常处理。

同一轮调度尽量只取得一次 collect 快照，供状态、同步和额度使用。需要处理旧独立 daemon 与内嵌 daemon 的协调，避免升级后再次形成双进程。

### 8.3 有界缓存与对象生命周期

优先实施：

- 非 `BUCKET_TOOLS` 入库后也裁剪全量原始 records；
- 最近请求统一受 30 天窗口和硬上限约束；
- 紧凑日桶继续服务全历史和 SQLite 降级；
- `peerRecordsMemo` 增加空闲失效，失效时同步清理 timer；
- 确认调用方不修改后，减少 peer records 的重复 `.slice()`；
- 聚合缓存改为有界 LRU，避免多份大型四区间结果同时常驻；
- `store.bucketView()` 只在聚合缓存未命中或存储代际变化时重建。

裁剪前必须梳理 records 的全部消费者：

- `records`：最近请求和状态使用的有界窗口；
- store / 日桶：完整历史；
- 同步摘要：从正式数据视图构造；
- 额度采样：继续消费统一快照。

若同步需要完整历史，应先从 SQLite / 日桶构造同步摘要，不得直接少传历史，也不得让 `sync.js` 绕过 store 自己写 SQL。

### 8.4 UI 响应与扫描阻塞

合并进程后，周期扫描和 HTTP 服务共享事件循环。第一阶段通过增量扫描、快照共享和减少重复聚合降低阻塞，不立即引入 worker_thread。

只有实测事件循环阻塞仍超标时，才单独评估 worker；worker 会新增 V8 isolate 和内存，不能作为默认“优化”。

### 8.5 Node.js 堆参数

桌面 Sidecar 的正确参数顺序：

```bash
dora-node.exe --max-old-space-size=192 runtime/src/server.js \
  --managed --with-daemon --no-open --port 0
```

`--max-old-space-size` 必须位于脚本路径之前。192 MB 是待参考数据验证的初始预算，不是 RSS 保证。压力数据下若仍 OOM，必须修正对象生命周期或重新校准预算，不能靠反复重启掩盖。

---

## 9. 包体控制

### 9.1 安装包内容

仅包含：

- Rust / Tauri 主程序；
- 单独复制的 Node.js 可执行文件；
- `src/`、`dist/`、`package.json` 和必要 lock 信息；
- 仅 `fzstd`、`smol-toml` 两个生产依赖；
- 必要图标、许可证和离线模型目录。

不包含：

- Chromium；
- npm、Corepack、git 或 Rust 工具链；
- devDependencies；
- 测试、文档、覆盖率、日志和真实用户数据；
- 构建缓存与临时文件。

### 9.2 可复现运行时构建

新增脚本负责：

1. 构建前端；
2. 在独立暂存目录安装锁定生产依赖，不对仓库执行破坏性 `npm prune`；
3. 复制最小运行时；
4. 下载固定 Node.js 24 LTS 版本并校验官方 SHA256；
5. 按 Tauri target triple 命名 Sidecar；
6. 在隔离 HOME 中执行运行时 smoke；
7. 输出运行时、Node.js、主程序和安装包大小报告。

`src-tauri/binaries/` 中生成的 Node.js、构建出的 runtime 和安装包均不提交 Git。

### 9.3 明确排除的压缩方式

- Electron：增加 Chromium 包体和 UI 内存；
- Node SEA / pkg / nexe：仍带完整 Node.js，运行时体积收益有限；
- UPX：增加杀软误报、签名和稳定性风险；
- 内嵌离线 WebView2：额外增加约 127 MB；
- Rust 重写核心：投入与回归风险不成比例。

---

## 10. 验收预算

以下预算在本机同一份参考数据上比较。

| 指标 | 首版目标 |
| --- | --- |
| 后台内存 | 当前约 703 MB 双进程至少下降 50%；Rust + Node 常驻目标 100–220 MB |
| 扫描峰值 | 参考数据下目标不超过 350 MB，无 OOM，统计结果不变 |
| 关窗后 | 本应用 WebView2 进程释放；附着模式不新增 Node.js |
| 扫描性能 | 冷扫描和增量扫描相对优化前不回退超过 10% |
| UI 响应 | 热缓存 API P95 目标小于 250ms，无持续可感知周期卡顿 |
| 托盘重开 | 窗口重建并可用目标小于 1s，不含 Node.js 冷启动 |
| 安装包 | NSIS 目标 30–45 MB；超过 45 MB 必须分析组成 |
| 安装目录 | 目标小于 150 MB，不计系统共享 WebView2 |
| 正确性 | 全历史、最近请求、同步、额度、SQLite 降级结果保持一致 |

包体和内存数值是验收预算，不是未构建前的承诺。若官方 Node.js 版本或参考数据使预算不合理，应在实施记录中说明原因并显式调整。

---

## 11. 分阶段实施与 Commit 清单

每个 commit 必须保持可构建、测试通过。实施时按节点 commit，不自动 push、打 tag、发布 npm 或 GitHub Release。

### Phase 0：基线与单进程基础

#### C1 — `docs: define desktop architecture and performance budgets`

- 更新本方案、当前 Git 状态和量化预算；
- 明确 profiling 指标与参考数据口径；
- 不改业务逻辑。

验收：文档与当前代码一致。

#### C2 — `refactor: extract reusable daemon runner`

- 从 `cli.js` 抽取调度器；
- standalone daemon 改为调用 `daemon-runner`；
- 保留 PID、状态、额度、同步和 CC Switch 行为。

验收：原 daemon 行为与测试不变，所有 timer 可清理。

#### C3 — `feat: add managed single-process server mode`

- 增加 `--with-daemon`、`--managed`；
- 实现 stdio 启停、`--port 0`、真实 ready 端口和健康标识；
- 实现优雅关闭和 stdin 断开自动退出；
- 避免 Web 与内嵌 daemon 重复额度采样。

验收：单进程只有一个调度器；端口 0 可用；退出无孤儿。

### Phase 1：内存与性能

#### C4 — `perf: bound local and peer usage caches`

- 非分桶 records 入库后裁剪；
- peer 缓存空闲释放；
- 减少不必要的数组复制；
- 补充全历史、同步和 store 降级测试。

验收：结果不变，参考数据常驻内存明显下降。

#### C5 — `perf: share scan snapshots and aggregate views`

- 调度快照共享；
- 聚合 LRU；
- 减少重复 `bucketView()`、聚合和扫描；
- 增加事件循环与热缓存性能检查。

验收：热缓存延迟不劣化，增量扫描不回退超过 10%。

#### C6 — `feat: migrate managed launchers to single process`

- 更新 Windows / Linux 启动器；
- 更新 self-update 重启逻辑；
- 迁移旧 daemon 计划任务和 systemd 单元；
- 明确单进程模式下 `doramonitor stop` 的行为；
- 保留独立 `doramonitor daemon` 兼容入口。

验收：旧双服务升级后不会再次形成双进程，自定义端口保留。

### Phase 2：Windows 桌面 MVP

#### C7 — `build: add reproducible desktop runtime packaging`

- Node.js 24 下载与校验；
- 生产 runtime 构建；
- target triple 命名；
- 包体报告和生成物 `.gitignore`；
- 隔离 HOME smoke。

验收：无系统 Node.js 的隔离目录可启动 runtime，只含生产文件。

#### C8 — `feat: add minimal Tauri shell and node sidecar`

- 初始化 `src-tauri/`；
- 内置前端和 BackendManager；
- API origin 注入、CSP 和最小 capabilities；
- 自有 Sidecar 启动、日志、窗口和退出。

验收：干净 Windows 可启动，无系统 Node.js / npm / Rust 依赖，退出无孤儿。

#### C9 — `feat: support backend attach and single instance`

- 附着已有后台；
- 随机端口回退；
- 产品与 API 版本兼容检查；
- 单实例和崩溃退避。

验收：双开不新增进程；外部 3847 可附着；端口占用可回退。

#### C10 — `feat: add tray lifecycle and autostart`

- 托盘菜单；
- 关窗销毁 WebView、按需重建；
- 登录后台启动；
- 立即扫描同步。

验收：关窗后台继续，重开正常，退出只停止 owned Sidecar。

### Phase 3：自动更新与发布

#### C11 — `feat: integrate signed desktop updates`

- 接入 Tauri Updater；
- 更新前优雅停止 owned Sidecar；
- 桌面更新 UI 与进度；
- 禁止桌面 runtime 误走 npm / source 自更新；
- 附着模式下桌面更新不停止外部后台。

验收：旧版升级新版，数据、端口和配置保留。

#### C12 — `ci: build and verify windows desktop releases`

- GitHub Actions 构建 NSIS；
- Tauri 更新签名和 `latest.json`；
- SHA256 和构建产物；
- 完整桌面 E2E；
- 记录安装包与安装目录大小。

验收：干净 Windows VM 安装和升级全链路通过。

#### C13 — `docs: document desktop installation and operations`

- 更新 README、架构、部署、发布、隐私和故障排查；
- 记录 WebView2、签名和更新要求；
- 写入最终内存、性能和包体实测；
- 清理已过时的“预留 Tauri”描述。

验收：文档与最终实现一致。

### Phase 4：后续扩展，不阻塞 Windows 首版

#### C14 — `ci: add macos and linux desktop builds`

- macOS / Linux 构建矩阵；
- 按需求增加签名、公证、AppImage / deb；
- Windows ARM64 按实际用户需求决定；
- 通用 Headless Release 自更新器另立阶段，不混入桌面首版。

---

## 12. 测试与端到端验收

### 12.1 每个 Node.js commit

```bash
npm run lint
npm test
npm run build
```

### 12.2 每个 Rust / 桌面 commit

在上述门禁之外执行：

```bash
cargo fmt --check
cargo clippy -- -D warnings
cargo test
npm run desktop:prepare
npm run desktop:smoke
```

这些脚本和命令在对应阶段创建，不要求在桌面目录尚不存在时提前执行。

### 12.3 必须覆盖的单元与契约测试

- daemon-runner 启停、timer 清理、错误隔离；
- 单进程不会重复额度采样和调度；
- `--port 0` 和 ready 真实端口；
- stdio shutdown 与 stdin 断开；
- 健康检查产品 / API 版本；
- Tauri Origin 允许与恶意 Origin 拒绝；
- records 裁剪后的全历史、最近请求和同步；
- store 不可用、禁用桶时的降级；
- peer 缓存空闲释放；
- BackendManager 所有权和端口回退状态机；
- 桌面 runtime 禁止 npm / source 自更新。

### 12.4 Windows 桌面 E2E

1. 干净环境安装，无系统 Node.js；
2. 首次启动创建 owned Sidecar；
3. 先启动 CLI 3847，再启动桌面，附着且不新增 Node.js；
4. 3847 被非 DoraMonitor 程序占用，随机端口回退成功；
5. 双开只有一个桌面实例和一个后台；
6. 关窗后 WebView 释放、后台继续；
7. 托盘重开窗口；
8. 退出 owned 模式后 Node.js 消失；
9. 退出 attached 模式后外部后台仍在；
10. Sidecar 崩溃按退避恢复，无重启风暴；
11. 旧版升级新版，数据库、配置、自定义端口保持不变；
12. 旧双服务安装升级后，不残留独立 daemon；
13. 默认卸载不删除 `~/.doramonitor`；
14. 记录优化前后内存、扫描耗时、API 延迟和包体大小。

---

## 13. 主要文件影响地图

| 范围 | 路径 |
| --- | --- |
| 调度与进程组合 | `src/cli.js`、`src/server.js`、`src/doramonitor.js`、新增 `src/daemon-runner.js` |
| 内存与性能 | `src/collect.js`、`src/sync.js`、`src/summary-service.js`、`src/store.js` 的只读视图调用方 |
| 自更新兼容 | `src/self-update.js`、`src/update-check.js`、更新对话框 |
| 安装与服务迁移 | `scripts/install-windows.ps1`、`scripts/register-autostart.ps1`、`scripts/start-windows.bat`、`scripts/install-linux.sh` |
| 前端桥接 | `web/src/lib/backend.js`、新增桌面桥接模块、`web/src/components/insights/UpdateDialog.jsx` |
| 桌面壳 | 新增 `src-tauri/`、capabilities、Rust BackendManager、托盘与更新模块 |
| 运行时构建 | 新增 desktop prepare / Node.js 下载 / smoke / profile 脚本 |
| CI | `.github/workflows/ci.yml`、新增桌面 Release 工作流 |
| 测试 | 现有 server / daemon / collect / sync / self-update 测试及新增桌面契约测试 |
| 文档 | 本文档、`README.md`、`docs/architecture.md`、`docs/deployment.md`、`docs/release.md`、`docs/privacy.md` |

---

## 14. 实施纪律

1. 每个 commit 前运行对应质量门禁，失败时不提交“已完成”状态；
2. 每个 commit 后检查 `git status`，不提交测试日志、覆盖率、runtime、Node.js 或安装包；
3. 真实用户数据只在本机只读测量，不进入仓库；
4. 当前未跟踪的个人审查笔记不擅自提交；
5. 不为了通过内存指标改变 Token、费用、额度或同步口径；
6. 不为了包体牺牲签名验证、CSP、Origin 校验和优雅退出；
7. 不自动 push、打 tag、发布 npm 或 GitHub Release；对外发布需要维护者另行明确执行；
8. 阶段中如发现预算不切实际，记录实测数据和原因，再调整方案，不隐藏回退。


---

## 15. 实施记录与已知问题

本节记录实际开发中遇到的问题，供后续维护和跨平台开发参考。只有完成验证的项目才标记为“已解决”；仍处于验证中的问题不得写成成功结论。

### 15.1 已完成阶段的验证基线

- C1–C7 均已按独立 commit 保存；Node.js 完整测试从 409 项增至 426 项，后续桌面配置测试继续增加；
- 生产 runtime 实测约 4.02 MiB，Windows x64 Node.js Sidecar 实测约 87.45 MiB；
- 首个 NSIS 安装包约 24.7 MiB，但最终启动与安装验收仍以最新构建为准；
- Windows PowerShell 5.1 解析含中文脚本时，文件需要保留 UTF-8 BOM，避免无 BOM 编码被误读后产生引号/语法错误。

### 15.2 crates.io index 长时间停滞

**现象**：第一次 `cargo test` 长时间停留在 `Updating crates.io index`，依赖缓存有增长但十余分钟未进入编译。

**处理**：停止该次解析但保留 Cargo 缓存，随后使用：

```bash
CARGO_HTTP_MULTIPLEXING=false CARGO_NET_RETRY=2 cargo test
```

**结果**：依赖解析立即恢复，424 个包成功下载并完成编译。此问题与当前网络/proxy 对 HTTP multiplexing 的兼容性有关；只作为构建环境参数，不写入应用代码或强制所有用户修改全局 Cargo 配置。

### 15.3 Tauri JS 与 Rust 包版本不一致

**现象**：`tauri build` 拒绝继续，提示 `tauri (v2.13.0)` 与 `@tauri-apps/api (v2.11.1)`、`tauri-plugin-shell (v2.6.0)` 与 `@tauri-apps/plugin-shell (v2.3.5)` 的 minor 版本不一致。

**解决**：对齐 JS 依赖到 `2.13.0` 和 `2.6.0`，不跳过 Tauri 的版本检查。后续升级 Tauri 时必须同时检查 `package.json`、Cargo 依赖和 lockfile，不能只升级一侧。

### 15.4 打包资源目录被扁平化

**现象**：使用资源 glob 或省略目录末尾 `/` 时，构建目录中的 `src/`、`dist/` 和 `node_modules/` 内容被展开到 runtime 根目录，`runtime/src/server.js` 不存在。

**解决**：资源配置使用带末尾 `/` 的完整目录：

```json
"resources": ["resources/runtime/", "resources/licenses/"]
```

Tauri 保留原始相对结构，因此 Rust 中的脚本位置为：

```text
<resource_dir>/resources/runtime/src/server.js
```

每次修改资源映射后都要检查真实构建目录，不能只依据 `tauri.conf.json` 推断打包结果。

### 15.5 Windows Sidecar 脚本路径只剩盘符

**现象**：Node.js Sidecar 启动后立即退出，错误为 `EISDIR: illegal operation on a directory, lstat 'D:'`，说明脚本参数被截成了 `D:`。

**处理过程**：原生反斜杠路径和改成正斜杠的绝对路径均复现。随后改为由 Rust 设置 Sidecar `current_dir(resource_dir)`，脚本参数固定使用相对路径：

```text
resources/runtime/src/server.js
```

**结果（已解决）**：Sidecar 使用相对路径后存活正常，`/api/health` 返回正确产品/API 版本；调用 `CloseMainWindow()` 后桌面主进程和 Node.js Sidecar 均退出，无进程残留。绝对路径或仅改正斜杠不能替代此项验证。

### 15.6 下载 Sidecar 在 Windows 临时目录写文件被拒绝

**现象**：官方 Node.js Sidecar 在 `%TEMP%` 下创建 `.doramonitor` 或写 `daemon.pid` 时返回 `EPERM`，同一个二进制在 `D:\DoraMonitor\.tmp` 可以正常写入，系统 Node.js 则不受此限制。

**排查**：下载文件没有 `Zone.Identifier` 标记；将 Sidecar 重命名为 `node.exe` 也不改变结果，因此不是简单的 MOTW 或文件名问题，更可能是本机安全软件/目录策略。

**处理**：隔离 smoke 的 HOME 放到项目 `.tmp` 下，不降低系统安全策略，也不把 EPERM 当作业务代码错误吞掉。安装版还需在真实用户 HOME 下再次验证数据写入。

### 15.7 Windows 构建命令兼容性

- Node.js 24 在 Windows 直接 `spawn` `npm.cmd` 可能返回 `EINVAL`；生产 runtime 构建经 `cmd.exe /d /c npm ...` 调用，不使用 `shell: true`；
- Node.js 的 V8 参数必须位于脚本路径前，例如 `dora-node.exe --max-old-space-size=192 .../server.js`，放错位置不会限制堆；
- `Dirent` 没有 `size` 字段，包体统计必须 `fs.statSync(full).size`；
- 含中文 PowerShell 脚本需要同时用 Windows PowerShell 5.1 和 PowerShell 7 检查，不能只验证其中一个。

### 15.8 内存优化不能截断同步历史

裁剪驻留 records 时，近期快照与全历史同步必须分开：`collect().records` 只保留近期窗口，`recordsForSync()` 从 store 分页读取完整记录。store 不可用时才回退到原有扫描/桶路径。对应回归测试覆盖 40 天前记录、工作区和缓存创建拆分，避免为降低内存而改变同步口径。


### 15.9 C9 依赖与生命周期验证记录

- `reqwest` 只为 loopback 健康检查和托盘同步调用服务，不需要 TLS。启用 `rustls-tls` 会额外引入 `ring`，并曾在本机 MSVC C 编译阶段失败；最终使用 `default-features = false, features = ["json"]`，减少依赖和包体。Tauri Updater 的 HTTPS 能力由更新器自身负责，不依赖这里的 HTTP 客户端。
- 当前 Tauri `async_runtime` 没有直接提供本项目需要的 `sleep`，退避定时改用直接的 `tokio::time::sleep`，Cargo 中仅启用 `time` feature。
- 附着端口默认是 3847，可用 `DORAMONITOR_DESKTOP_PORT` 覆盖，便于已自定义端口的部署和无干扰 E2E。只返回旧版 `{ "ok": true }` 的服务不具备产品/API 标识，桌面会拒绝附着并启动自有 Sidecar。
- 真实 attached 验证：外部后台监听 43847，桌面没有创建 owned Sidecar；第二次启动桌面后仍只有一个桌面进程；关闭桌面后外部健康 API 继续可用。
- 真实 owned 崩溃验证：杀掉 PID 87664 后按退避策略出现新 PID 42676，并重新监听回环端口；调用 `CloseMainWindow()` 后桌面与 Sidecar 均退出。


### 15.10 C10 托盘、日志与窗口生命周期

- `tauri-plugin-log` 默认同时初始化 stdout 和系统 LogDir。本机隔离环境触发系统 `known_folder_roaming_app_data` 的 `unknown path`，仅把目标改成 Folder 不够，因为默认 LogDir 仍存在。最终先 `clear_targets()`，再只写 `~/.doramonitor/logs/desktop*.log`，并设置 1 MB 文件上限。
- 关窗使用 `CloseRequested` 的 `prevent_close()` 后销毁窗口，不是 `hide()`；最后一个窗口销毁时仍阻止应用退出，由托盘持有后台。
- 真实验证：关窗后主窗口消失，Rust 和 Node 都保留；第二次启动通过单实例回调重建窗口，进程数量不变；`--minimized` 只出现单实例辅助窗口和后台，不创建主窗口。
- 托盘菜单直接持有 `CheckMenuItem` 句柄更新自启复选状态，不使用应用主菜单查找托盘项。


### 15.11 统一设置中心与桌面双布局

- 新增 `/settings`，集中常规、工具、价目表、同步和关于；旧 `/tools`、`/prices`、`/sync` 继续映射到对应设置分组，服务端 SPA 回退必须显式加入 `/settings`。
- 常规包含语言、主题、显示货币、汇率和扫描间隔；关于包含 owned/attached/Web 连接、API origin、版本、项目链接、隐私与 MIT/NOTICE。
- Web 保留顶部导航；桌面采用 48px 紧凑顶部菜单栏，不使用低效侧栏，不重复窗口 Logo，也不重复摆放语言、主题、GitHub 和更新按钮。顶栏与内容区统一使用背景色。
- 桌面壳使用 `h-screen flex-col overflow-hidden`，主内容区独立 `overflow-auto`。图表或宽表只能在主内容区内部滚动，不能影响顶部菜单。
- 首页多选控件和 Tabs 统一为 36px 高度；洞察页热力图固定为近 90 天，窗口不足时降为 30/7 天并始终左对齐，趋势图与热力图上下排列。
- 桌面端禁用 Web 背景渐变，标题栏与内容区使用同一纯色背景，避免原生窗口外轮廓与内容区域产生色差。
- 设置内容使用 `w-full min-w-0`，常规/关于表单均限制最大宽度但允许收缩，避免双栏设置页在原生窗口右侧溢出。
- 已用真实浏览器验证常规、关于和 `/sync` 深链；桌面用真实窗口截图验证固定侧栏、设置二级导航和双列表单。自动化点击受多窗口遮挡和 DPI 坐标影响，UI Automation 必须限定 DoraMonitor 主窗口句柄，不能按“设置”名称全局查找，否则会误操作其他客户端。
- ESLint 必须忽略 `src-tauri/target`、`gen`、`binaries` 和生成 `resources`，否则 Tauri 构建缓存中的二进制会被误当作 JS 解析。
