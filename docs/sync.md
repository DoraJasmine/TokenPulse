# 多设备同步与跨端互访（Sync & RemoteNode）

TokenPulse 提供两条互补的多设备协同通道：

1. **多设备摘要同步（Sync）**：通过本地共享目录、SSH/SCP 或 WebDAV 交换聚合用量摘要（`<device>.json`）与脱敏扩展清单（`<device>.mcp-skills.json`），用于多设备合并统计与额度跨端覆盖。**不包含任何提示词、会话正文或明文密钥。**
2. **跨端实时互访（RemoteNode）**：通过点对点 HTTP 只读代理 + 256-bit HMAC 令牌，直接浏览已配对设备（如 Windows 直连 WSL2）的实时会话列表、脱敏对话预览与实时 MCP/Skills 状态。

---

## 1. 摘要同步总览

```text
设备 A (win-desktop) ──上传 A.json──▶  共享目录 .../ai-usage-monitor/
设备 B (wsl)         ──上传 B.json──▶        ├─ A.json / A.mcp-skills.json
                                             └─ B.json / B.mcp-skills.json
任一设备仪表盘 ──列举 + 下载 peers──▶ ~/.doramonitor-rewrite/remote-cache/
```

- **配置入口**：「设置 → 同步与跨端互访」（`/settings?section=sync`），持久化于 `~/.doramonitor-rewrite/app-settings.json`。
- **三种后端**：
  - `local`：本地/挂载共享目录（同机 Windows 与 WSL2 最推荐，零网络依赖）。
  - `ssh`：SSH/SCP 远端目录（强制 `BatchMode=yes` 非交互免密，自动解析远端 `$HOME`）。
  - `webdav`：支持 WebDAV 的网盘或自建服务（Basic Auth，密码永不通过 GET 明文回传，留空保存保留原密码）。
- **实时进度与取消**：手动同步期间后端经 `/api/events` 推送 `sync-progress` 阶段进度，结束回到 `idle`；随时可点击中止按钮调用 `POST /api/sync/cancel`。
- **非阻塞看板**：普通看板页面查询永不访问共享存储，仅读取 `~/.doramonitor-rewrite/remote-cache/` 本地缓存，共享目录临时离线不会清空已有视图。

### 1.1 同步隐私分级（`sync.privacy`）

可在设置页选择 **标准同步（`standard`）/ 严格隐私（`strict`）/ 自定义（`custom`）**：

- `shareUsage`：上传按日汇总的各工具/模型 Token 与统计元数据。
- `shareRequestDetails`：上传最近 7 天逐笔请求明细（不含正文）。
- `workspaceMode`：`auto`（设置口令时 AES 加密工作区路径）/ `hashed`（不可逆哈希）/ `none`（不上传工作区信息）。
- `shareToolPaths`：是否上传本机各工具数据目录路径。
- `shareQuotas`：是否上传官方额度快照与测算样本。
- `shareConfigManifest`：是否同步脱敏后的 MCP / Skills 清单（`env`/`headers` 值全部打码为 `***`）。
- `advertiseSessionNode`：是否在清单中广播本机 RemoteNode 端口信息（永不含 Token）。

> 选择 **`strict`（严格隐私）** 时，后端会自动强制关闭 `shareRequestDetails`、`shareToolPaths`、`shareConfigManifest` 与 `advertiseSessionNode`；选择 **`custom`（自定义）** 时完全按各项独立开关生效。

### 1.2 摘要版本与对端合并

当前同步摘要兼容历史 v1–v7 格式：
- 包含 `device`、`deviceId`（防同名安装覆盖，冲突时返回 `duplicate_device_name` 拒绝覆盖）、日粒度 `days`、工作区汇总 `wsDaily`/`wsNames`、近 7 日 `requests[]`（含工作区哈希槽 `w`）、`quotaUsage` 一分钟测算桶、`usageWaterMark` 水位与 `quotaSamples`；
- 对端数据合入本地查询时保留完整 `(device, tool)` 归属，供工作区设备徽标与 `hiddenTools` 按设备显隐使用。

---

## 2. 同机 Windows + WSL2 同步与直连配置

### 2.1 用量汇总同步（Local 后端）

确保 Windows 与 WSL 使用**不同 `deviceName`**，指向同一个共享目录（切勿复制 `device-id`）：

- **Windows 端**：`deviceName = "win-desktop"`，`local.path = "D:\\TokenPulseSync"`
- **WSL2 端**：`deviceName = "wsl"`，`local.path = "/mnt/d/TokenPulseSync"`

### 2.2 跨端会话实时浏览（RemoteNode）

由于 WSL2 与 Windows 共享本机回环网络，只需 3 步即可在 Windows `TokenPulse.exe` 中直接阅读 WSL 的全部会话：

1. **WSL 端开启节点**：进入 WSL Web 页面（如 `http://127.0.0.1:3848/settings?section=sync`），启用 RemoteNode，设置监听地址 `127.0.0.1`、端口 `3849`、开启「允许对端只读访问」，点击生成/轮换 256-bit 令牌并复制一键配对码。
2. **Windows 端导入配对**：进入 Windows 客户端 `/settings?section=sync`，在「已配对设备」中粘贴配对码（或手动填写设备名 `wsl`、地址 `http://127.0.0.1:3849` 与令牌）并保存。
3. **跨端浏览**：前往「会话」或「扩展」页，在顶部设备下拉选择 `wsl` 即可实时加载对端列表与完整脱敏预览。

安全特性：
- 节点仅开放只读端点（`/api/remote/health`、`/api/remote/sessions`、`/api/remote/sessions/preview`、`/api/remote/extensions`、`/api/remote/quota`、`/api/remote/quota/samples`）；
- 请求头 `X-Dora-Session-Token` 采用恒定时间 HMAC 校验；
- 本地代理客户端禁用了 HTTP 重定向（`Policy::none()`）并设置响应大小硬上限，且始终清除对端 `sourcePath`。

---

## 3. MCP / Skills 脱敏清单同步

启用 `shareConfigManifest` 后，同步会并列写入 `<device>.mcp-skills.json`（失败不阻断用量同步）：
- MCP 的 `env` 与 `headers` 敏感值统一替换为 `***`，不包含会话正文或 RemoteNode Token；
- 在「扩展中心」可切换查看对端清单，并勾选确认安全应用到本机（写前自动备份至 `~/.doramonitor-rewrite/backups/`，密钥需在本机单独补全）。

---

## 4. CC Switch 桥接（多设备用量写入 `cc-switch.db`）

在「设置 → Kimi 与桥接」（`/settings?section=integrations`）或通过 CLI `tokenpulse ccswitch` 可将同步拉取的多设备用量幂等写入 Windows 版 [CC Switch](https://github.com/farion1231/cc-switch) 的 `proxy_request_logs` 表：

- **独立命名空间与幂等性**：所有桥接行使用 `data_source = 'dora_bridge'` 与确定性 `request_id`，与 `ccs-ssh-sync` 的 `remote_sync` 互不干扰。
- **时间水位线共存**：按工具维度维护单调递增的时间水位线（持久化于侧车账本），自动跳过已由 `ccs-ssh-sync` 写入的区间；若检测到对方进程活跃则自动避让。
- **安全重置**：设置页中的「重置桥接数据」与「重置水位线」均配备二次确认弹窗；CLI 需显式携带 `--confirm` 参数。
- **周期设置**：支持 `30..=86400` 秒自定义周期，且每轮多设备同步成功后也会立即增量写入。
