# 多设备同步与远程节点（RemoteNode & Sync）

TokenPulse 提供两条互补、缓存完全隔离的多设备协同通道：

1. **远程设备直连 / 内置 SSH 隧道（RemoteNode，推荐）**：
   - 在「设置 → 多设备与远程」中直接通过 **SSH 一键部署**（免 `sudo`，远端主机无需访问 GitHub）将 TokenPulse 服务端安装并启动到远程 Linux 主机或 WSL2，支持**局域网直连**与**内置 SSH 加密隧道（无需开放防火墙端口）**两种模式；
   - 连接后，本机自动定时拉取远端只读用量摘要（`/api/remote/summary`），**无需开启任何共享目录或网盘同步**即可将远端设备汇入统一的 `/usage` 用量页与额度视图，同时实时浏览其**官方额度、只读会话与 MCP / Skills**；
   - 本机客户端升级后，自动检测远端服务版本号并提供单台 / 批量 **「一键更新远端服务」**。
2. **用量摘要目录同步（Sync，可选）**：
   - 适合离线或单向共享存储环境，通过本地共享目录、SSH/SCP 或 WebDAV 交换聚合用量摘要（`<device>.json`）与脱敏扩展清单（`<device>.mcp-skills.json`），**不包含任何提示词、会话正文或明文密钥**。

---

## 1. SSH 一键远程部署与内置加密隧道（推荐）

### 1.1 一键自动部署流程

进入「设置 → 多设备与远程 → 远程设备直连 → 添加远程设备 → **SSH 一键部署**」：

1. **填写目标主机**：输入 SSH 主机地址（IP、域名或 `~/.ssh/config` 别名）、用户名与端口（默认 `22`）。
2. **认证方式**：
   - **SSH 密钥免密（默认）**：自动使用 `~/.ssh/id_ed25519`、`~/.ssh/tokenpulse_ed25519` 或 `ssh-agent`；
   - **临时密码登录**：密码仅在本次经 `SSH_ASKPASS` 传递，**绝不落盘**；开启「自动配置免密密钥」后，软件会安全检测本地公钥（若原私钥带口令则自动生成专用无口令密钥 `~/.ssh/tokenpulse_ed25519`，不覆盖个人原有密钥）并写入远端 `~/.ssh/authorized_keys`，以后永久免密。
3. **连接网络模式**：
   - **直连模式**：适合局域网、WSL2 或 Tailscale，远端监听 `0.0.0.0:3849`，本机直连；
   - **内置 SSH 隧道**：适合仅开放 `22` 端口的云服务器或防火墙受限主机，远端仅监听 `127.0.0.1:3849`，本机由 `TunnelManager` 自动维护 `ssh -N -L` 加密转发并断线重连。
4. **全自动 5 步部署（免 `sudo`、兼容 `bash`/`zsh`/`fish`）**：
   - 探测远端操作系统、CPU 架构与 `systemd --user`；
   - 本机优先下载/缓存全 Linux 通用的 **`.tar.gz`**（兼容 Arch / CachyOS / Fedora / RHEL / openSUSE / Debian / Ubuntu，自动回退 `.deb`），强制校验官方 `SHA256SUMS.txt` 并严格按实际目标版本号 `target_ver` 命名缓存文件，经 SSH stdin 管道推送并原子替换安装到远端 `~/.local/bin/tokenpulse`（若本机无外网或下载受限，自动切换由远端直接拉取并校验，也支持高级选项指定离线本地包）；
   - 通过 stdin 安全写入远端只读节点配置与 256-bit 随机令牌（令牌不出现在命令行参数与进程列表中）；
   - 自动配置并重启 `systemd --user`（`tokenpulse-web.service`）或后台守护进程；
   - 保存本机对端配置（含 `sshTarget` 供后续一键升级）、拉起 SSH 隧道、验证连通并立即拉取首份用量摘要。

### 1.2 自动汇入用量页与请求日志

- 本机 `RemoteNodeService` 在启动后及按 `sync.remotePollIntervalSec` 配置的拉取间隔（默认 **15 秒**，范围 `5..=3600` 秒；新增/修改设备、手动刷新、点击「测试连接」时立即拉取）经共享 `OnceLock` HTTP 连接池以受控并发（`buffer_unordered(3)`）拉取所有 `enabled` 对端的 `GET /api/remote/summary` 与 `GET /api/remote/health`。
- **远端摘要不受目录同步隐私分级限制**：构建 `/api/remote/summary` 时远端强制 `shareUsage`、`shareRequestDetails`、`shareQuotas` 为真；`workspaceMode` 为空或 `none` 时按 `auto` 处理。
- **工作区路径自动端到端加密**：`RemoteNode` 在直连/配对时自动复用双方共享的节点配对 Token 作为 `scrypt(N=16384, r=8, p=1)` + `AES-256-GCM` 的工作区路径密钥（零手动配置），在 `/api/remote/summary` 中以 HMAC 槽位键为索引，将加密后的完整工作区路径写入 `wsKeys`、加密后的目录名写入 `wsEncNames`，本机拉取后自动解密还原路径用于用量页与请求详情展示。
- 摘要经校验并按确定性内容哈希去重（`Summary::content_hash()` 仅哈希确定性 HMAC 槽位键而不哈希每次随机化的 AES-GCM 密文，避免未变更摘要每 15 秒重复重写磁盘），持久化至 `~/.tokenpulse/remote-cache/remote-peers-v7.json`（与目录同步缓存 `peers-v7.json` 相互隔离、查询时按时间自动合并去重），移除设备时自动清理；远端扩展、默认会话列表与远端额度快照同步持久化至 `~/.tokenpulse/extensions-cache.json`、`remote-sessions-cache.json` 与 `peer-quotas-cache.json`，重启后毫秒级秒开并后台预热刷新。
- 对端只读端点以 `GET` 为白名单，采用 `X-Dora-Session-Token` 恒定时间 HMAC 校验，本地代理禁用了 HTTP 重定向（`Policy::none()`）并强制体积上限，且始终剥离对端宿主机 `sourcePath`：
  - `/api/remote/health`
  - `/api/remote/summary`（用量摘要、逐笔请求明细、加密工作区路径、额度快照、近 35 天按工具/模型聚合的用量分箱 `quotaUsage` 与额度样本 `quotaSamples`；支持 `?refresh=1` 先触发一次采集）
  - `/api/remote/sessions`、`/api/remote/sessions/preview`
  - `/api/remote/extensions`（支持 `?refresh=1` 强制重扫）
  - `/api/remote/quota`、`/api/remote/quota/samples`
  - `/api/remote/quota/config`：唯一的非 `GET` 例外，允许 `POST` 修改远端的额度凭证设置；其余写请求返回 `405 remote_read_only`

### 1.3 远端版本检测与一键同步升级

- 每次拉取远端健康接口时，本机会将远端版本号与本机当前版本进行语义比对，远端版本低于本机即计入待更新；健康检查已完成但未返回版本号的旧版远端同样计入。
- 当本机升级到新版本后，「多设备与远程」与设备列表顶部会自动提示待更新设备数量；点击单台设备的 **「更新远端」** 或顶部的 **「一键更新全部远端」**，通过模块级持久化任务队列依次免密推送新版服务端、采用 `.tokenpulse.new.$$` + `mv -f` 原子替换二进制（避免 Linux `Text file busy`）并无缝重启远端服务（支持切换页面不丢进度与单台失败继续队列）。

---

## 2. 目录摘要同步（Local / SSH / WebDAV，可选）

```text
设备 A (win-desktop) ──上传 A.json──▶  共享目录 .../ai-usage-monitor/
设备 B (wsl)         ──上传 B.json──▶        ├─ A.json / A.mcp-skills.json
                                             └─ B.json / B.mcp-skills.json
任一设备仪表盘 ──列举 + 下载 peers──▶ ~/.tokenpulse/remote-cache/peers-v7.json
```

- **配置入口**：「设置 → 多设备与远程 → 用量摘要同步」（`/settings?section=sync`），持久化于 `~/.tokenpulse/app-settings.json`。
- **三种后端**：
  - `local`：本地/挂载共享目录（如 Windows `D:\TokenPulseSync` 与 WSL2 `/mnt/d/TokenPulseSync`）。
  - `ssh`：SSH/SCP 远端目录（`BatchMode=yes` 非交互免密，自动解析远端 `$HOME`，内置密码一键配置免密密钥助手）。
  - `webdav`：WebDAV 网盘或自建服务（Basic Auth，密码永不通过 GET 明文回传）。
- **实时进度与非阻塞查询**：手动同步通过 SSE 推送 `sync-progress` 并支持 `POST /api/sync/cancel` 取消；普通看板查询仅读取 `~/.tokenpulse/remote-cache/` 本地缓存，共享存储离线不影响界面响应。

### 2.1 同步隐私分级（`sync.privacy`）

支持 **标准同步（`standard`）/ 严格隐私（`strict`）/ 自定义（`custom`）**：

- `shareUsage`：上传按日汇总的各工具/模型 Token 与统计元数据。
- `shareRequestDetails`：上传最近 7 天逐笔请求明细（不含正文）。
- `workspaceMode`：`auto`（设置工作区口令 `workspaceSecret` 时，使用 `scrypt(N=16384, r=8, p=1)` 派生密钥 + `AES-256-GCM` 输出 `v1.<base64url>` 加密路径；未设口令时仅共享目录basename）/ `hashed`（不可逆 HMAC 哈希）/ `none`（不上传工作区信息）。
- `shareToolPaths`：是否上传本机各工具数据目录路径。
- `shareQuotas`：是否上传官方额度快照与额度变化样本。
- `shareConfigManifest`：是否同步脱敏后的 MCP / Skills 清单（`env`/`headers` 值全部替换为 `***`）。
- `advertiseSessionNode`：是否在清单中广播本机 RemoteNode 地址（永不含 Token）。

> 选择 **`strict`** 时，后端强制关闭 `shareRequestDetails`、`shareToolPaths`、`shareQuotas`、`shareConfigManifest` 与 `advertiseSessionNode`，并把非 `none` 的 `workspaceMode` 改为 `hashed`。

### 2.2 交换协议与缓存合并

- **文件命名与归属校验**：每台设备以 `deviceName` 经安全化处理（非字母数字、`_`、`-` 的字符替换为 `_`）后的名称上传 `<device>.json`；若共享目录中已有同名文件但其 `deviceId` 不是本机，同步报 `duplicate_device_name` 并拒绝覆盖。下载时忽略自身 `deviceId` 的文件，单文件上限 32 MiB、目录内文件数上限 128、对端总载荷上限 128 MiB。
- **后端差异**：`local` 后端在共享目录内持锁文件后交换；`ssh` 后端以 `BatchMode=yes` 非交互调用 SSH/SCP；`webdav` 后端使用 `PROPFIND` 列目录并借助 `ETag` / `If-Match` 条件写入。
- **检查点**：`~/.tokenpulse/sync.state` 记录最近一次尝试/成功时间与错误，目录同步按 `syncIntervalSec` 周期调度。
- **摘要结构**（`<device>.json`，`version = 7`）：`device`、`deviceId`、`generatedAt`、按日/模型汇总、逐笔请求 `requests`、工作区日汇总 `wsDaily`、工作区名称 `wsNames`、HMAC 槽位键 `wsKeys`、加密名称 `wsEncNames`、工具元数据 `tools`，以及 `quotas` / `quotaUsage` / `quotaSamples` 三组额度字段。

---

## 3. MCP / Skills 脱敏清单同步

启用 `shareConfigManifest` 后，同步会并列写入 `<device>.mcp-skills.json`（`kind = doramonitor-mcp-skills`，失败不阻断用量同步），下载的对端清单与解析错误缓存于 `~/.tokenpulse/peer-manifests.json`：
- MCP 的 `env` 与 `headers` 敏感值统一替换为 `***`，不包含会话正文或 RemoteNode Token；
- 在「扩展中心」可切换查看对端清单，并勾选确认安全应用到本机（写前自动备份至 `~/.tokenpulse/backups/`，密钥需在本机单独补全）。

---

## 4. 跨设备额度合并语义

两条通道传递额度数据的方式不同，合并规则如下：

- **RemoteNode 直连**：额度快照经 `GET /api/remote/quota` 拉取后缓存于 `~/.tokenpulse/peer-quotas-cache.json`（冷启动时一次加载，后台按需刷新；部分或全部对端临时失败时均保留上次缓存）；拉取结果通过 `transportSource = "remote-node"` 保留对端原始采集来源 `source`。额度样本经 `GET /api/remote/quota/samples` 拉取并按 `(设备, 查询)` 缓存在内存中。
- **目录同步**：对端 `<device>.json` 的 `quotaSamples` 与 `quotaUsage` 在计算额度消耗时按设备并入本地样本索引；额度快照可选透传 `observedSource`、`reason`、`freshness`、`accountState`，并保留命名账号（按设备作用域隔离）同步。
- **合并规则**：同一设备只保留一份摘要。目录同步缓存与 RemoteNode 缓存合并时，以 `device` 或 `deviceId` 判定重复，保留 `generatedAt` 较新者；仅出现在一侧的设备直接并入；仅保留仍处于 `sessionPeers` 中的直连对端。合并结果按缓存代数缓存，内容相同的摘要即使时间戳更新也不推进代数。
- **隔离原则**：`remote-cache/remote-peers-v7.json` 与 `remote-cache/peers-v7.json` 分别落盘、互不覆盖；移除 RemoteNode 对端时仅清理直连缓存。隐藏设备（`hiddenDevices`）只影响查询过滤，缓存始终保留全部设备。
- **账号合并与隔离口径**：后端由 `crates/dm-server/src/quota/identity.rs` 与 `index.rs` 按身份类型分桶处理：
  - **跨设备全局账号（`SampleBucket::Global`）**：已验证的稳定账号身份（`openai:<hash>`、`antigravity:<hash>`、`google:<hash>`、带真实哈希的 `kimi:default:<hash>` 与 `deepseek:default:<hash>`）支持跨设备合并。在 `/quota` 页面，同 `(provider, accountKey)` 的多设备快照合并为单张代表卡（优先级：`live > cached > expired` → `fetchedAt` 较新 → 本机，绝不将陈旧设备的单窗口拼接到较新快照中），其余设备折叠进 `DeviceChipList`；在 `/api/quota/consumption` 中，同一全局账号的跨设备采样汇入同一时间线并汇总设备标签（如 `本机` / `wsl`）。omp 记录的额度使用相同的账号标识，因此与官方额度落在同一个账号下。
  - **设备级隔离账号（`SampleBucket::Credential`）**：匿名 CLI 身份（如 `antigravity:cli:<hash>`）、无哈希 `kimi:default`、本机的 ZCode 账号 `zhipu:default` 与 Kimi 命名账号严格按 `(设备, accountKey)` 隔离，禁止跨设备混并。
  - **共享的窗口类型**：摘要只携带固定标签的窗口类型（`session`、`weekly`、`monthly` 及 Antigravity 的 `bucket:3p-*`），以及一次性额度 `one_time` 和带名称后缀的 `one_time:<名称>`。一次性额度的标签只保留字母、数字和有限的符号，其余字符被替换为 `One-time`。窗口的 `amounts` 在数值与单位合法时一并共享，旧版本的对端会忽略它。只带余额、不带窗口的卡片（`balances`）在币种与金额合法时一并共享。
  - **用量归因**：Token 与估算费用归因按 `dm-store/src/quota_usage.rs` 流式按设备、工具与模型维度分别聚合，清晰区分本机与各远端对端贡献。摘要金额可选携带 `up`（未定价请求数），旧版本对端会忽略该字段；本机未定价时不采用对端传回的估算费用。

---

## 5. CC Switch 桥接（多设备用量写入 `cc-switch.db`）

在「设置 → CC Switch 桥接」（`/settings?section=integrations`）或通过 CLI `tokenpulse ccswitch` 可将多设备用量幂等写入 CC Switch 的 `proxy_request_logs` 表：

- **逐笔明细与净输入语义**：近 7 天远程设备请求按单笔原始时间戳、延迟、TTFT 与模型逐条写入（更早历史按日汇总补齐），统一写入非缓存净输入语义（`input_token_semantics = 2`）与十进制文本格式费用，避免与 CC Switch 原生记录统计口径冲突。
- **独立命名空间与确定性幂等**：所有桥接行使用 `data_source = 'dora_bridge'` 与基于内容指纹 + 同键序号的确定性 `request_id`（前缀查询使用精确 `GLOB 'dora_bridge:*'` 避免 `_` 通配符误匹配），手动与定时同步经串行锁互斥执行，与 `ccs-ssh-sync` 的 `remote_sync` 互不干扰。
- **时间水位线共存与严格账本**：按工具维度维护单调递增的时间水位线（持久化于 `~/.tokenpulse/cc-switch-bridge-state.db`，失败严格透传不静默吞错），默认开启按水位线共存（仅在检测到 `remote_sync` 10 分钟内活跃写入且手动关闭共存时才自动暂停），历史归档行安全跳过且不复活 30 天归档清理前的旧记录。
- **安全重置与周期**：默认同步周期 `300` 秒（支持 `30..=86400` 秒）；设置页维护与重置操作配备二次确认弹窗，CLI 需显式传入 `--confirm`。
