# 隐私与安全

TokenPulse 的核心原则：**本地优先、只读用量元数据、不上传提示词或正文、不泄露明文密钥**。本文列出可验证的安全边界与 Rust 代码审计入口。

## 1. 读什么、绝不读什么

### 采集并统计的数据

- 模型名、路由码与模型显示别名
- 请求时间戳与耗时元数据
- Token 四分项（新增输入 / 模型输出 / 缓存读取 / 缓存创建）及 credits
- 官方额度窗口快照（Kimi / Codex / Antigravity / DeepSeek / ZCode / omp）
- 设备名、随机设备 ID 与工作区键（仅用于多设备同步的去重与归属）
- 会话元数据（标题、工作区路径、创建/更新时间）——仅用于会话列表；正文仅在用户显式点击预览时按需读取并脱敏

### 绝不入库、绝不上传的数据

- 原始提示词、助手回复正文、代码文件内容、工具调用参数全文与二进制附件
- 任何 API Key、OAuth Token、SSH 私钥、SSH 临时密码、WebDAV 密码或 RemoteNode Token

## 2. 凭据与写操作防护

1. **HTTP GET 零明文密钥**：`/api/settings`、`/api/sync`、`/api/remote-node`、`/api/kimi-config` 等全部 GET 端点一律将密码、Token、API Key 脱敏为 `hasPassword` / `hasToken` / `hasApiKey` 布尔位或掩码；编辑表单留空保存即保留原密钥。
2. **禁止出站重定向泄露密钥**：所有携带凭据的出站 HTTP 客户端（RemoteNode 代理、MCP HTTP 探活、WebDAV、Kimi/Codex 额度请求）均显式配置 `reqwest::redirect::Policy::none()`，防止经 301/302 重定向将 Authorization/Token 头泄漏给第三方域名，并设置严格超时与响应体积上限。
3. **会话预览脱敏与防 XSS**：后端重建预览时自动剔除工具调用 dump 并将命中 `api_key` / `sk-...` / `PRIVATE KEY` 等模式的内容替换为 `[redacted: possible secret content]`；RemoteNode 跨端预览额外清空宿主机 `sourcePath`；前端通过 `SafeMarkdown` 纯 React 节点渲染（零 `dangerouslySetInnerHTML`）。
4. **安全目录导入与原子写入**：
   - 本地导入 Skill 目录强制拒绝符号链接、禁止源/目标自递归复制（`dst.starts_with(src_canon)`），并限制最大递归深度（8 层）、文件数（256）与总字节数（16 MiB）；
   - 所有配置与 Kimi `config.toml` 修改均先备份到 `~/.tokenpulse/backups/` 并以临时文件 + `rename` 原子落盘；
   - 写端点遇到只读模式（`DORAMONITOR_REWRITE_LEGACY_DB`）统一拒绝并返回 `403 read_only`。

## 3. 网络边界、SSH 远程部署与出站请求清单

- **仅回环监听**：主服务固定绑定 `127.0.0.1`（默认端口 `3847`），`loopback_only` 中间件拒绝非回环 `Host` 头（防御 DNS 重绑定）。
- **无 CORS 头 + 写请求 `Origin` 强校验**：浏览器跨站页面无法读取本地 API，也无法伪造跨站 `POST`/`PUT`/`DELETE` 写请求。
- **RemoteNode 与 SSH 一键部署安全边界**：
  - 跨端监听默认绑定 `127.0.0.1`，仅当设置中同时启用 `enabled` 与 `allowRemoteRead` 且令牌非空时才启动，默认端口为 `0`（随机可用端口，SSH 一键部署默认配置为 `3849`）；
  - 所有 `/api/remote/*` 端点均要求 `X-Dora-Session-Token` 经恒定时间 HMAC 校验；默认仅允许 `GET`，唯一受限写例外为 `POST /api/remote/quota/config`（仅接收额度配置字段，且旧库只读模式拒绝启动监听器）；
  - 内置 SSH 隧道模式下远端仅监听 `127.0.0.1`，不向公网或局域网暴露任何端口；
  - SSH 一键部署与自动配置免密密钥使用的临时密码仅在当次经 `SSH_ASKPASS` 传递，**绝不落盘、不写入日志**；远端随机令牌经 `stdin` 管道写入配置，不出现在远端进程命令行中；全程免 `sudo`。
- **可预期的出站网络请求**（除第 5 条明确列出的内容外，均不携带本机用量数据）：
  1. **官方额度刷新**：Kimi（`api.kimi.com/coding/v1/usages`）、Codex（`chatgpt.com/backend-api/wham/usage`）、DeepSeek（`api.deepseek.com/user/balance`，使用 dsh 保存的密钥）与本机 Antigravity RPC。omp 与 ZCode 记录的额度只读取本机文件（omp 数据库、ZCode 日志），不发起网络请求；
  2. **模型目录查询**：按需拉取 `models.dev` 价目/模型目录（支持本地缓存与内置离线快照回退）；
  3. **版本检查（默认开启）**：更新弹窗默认启用「启动时自动检查更新」，启动时至多每 6 小时访问一次 `https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest`（限流时回退为 `https://github.com/DoraJasmine/TokenPulse/releases/latest` 重定向），请求仅携带 `TokenPulse/<版本>` User-Agent，不包含任何本机用量或凭据；
  4. **软件内更新下载（按需触发）**：仅在用户点击「立即下载并更新」时访问 `https://github.com/DoraJasmine/TokenPulse/releases/download/...`；下载地址限定于该仓库前缀，下载大小上限 128 MiB，所有更新包**强制校验 SHA-256 摘要**（GitHub 资产摘要或 `SHA256SUMS.txt`）后才允许执行安装。发布流程不包含签名步骤，也未配置签名公钥，完整性仅由上述摘要保证；
  5. **显式启用的多设备同步 / RemoteNode / SSH 部署**：仅在用户手动配置或触发后发生。WebDAV 同步会把聚合用量、额度样本与脱敏扩展清单写入用户指定的共享目录；RemoteNode 经内置 SSH 隧道或直连向对端提供只读接口；MCP HTTP 探活只向已配置的 MCP 服务地址发起健康请求。
  6. **SSH 一键部署**：本机下载或复用缓存的 Linux 安装包并经 SSH 推送到远端 `~/.local/bin`，属于用户显式触发的操作。

## 4. 审计入口速查

如需自行审查上述安全声明，可按以下顺序阅读核心源码：

1. `crates/dm-server/src/routes.rs` — 全部路由清单、`loopback_only` 与 `Origin` 校验中间件；
2. `crates/dm-server/src/app_settings.rs` — 设置结构、脱敏视图（`redacted_json`）与隐私预设强制约束；
3. `crates/dm-server/src/remote_node.rs` — HMAC 令牌鉴权、只读路由白名单、代理防重定向与 `sourcePath` 剥离；
4. `crates/dm-server/src/remote_provision.rs` — 免 `sudo` 远程部署、临时 `SSH_ASKPASS`、stdin 令牌写入与 `TunnelManager`；
5. `crates/dm-server/src/updater.rs` & `http_download.rs` — 仓库前缀校验、SHA-256 强制校验与安全更新脚本；
6. `crates/dm-server/src/extensions/skills.rs` & `health.rs` — Skill 安全导入校验与 MCP 探活防重定向；
7. `crates/dm-server/src/kimi_config.rs` & `ccswitch.rs` — 掩码视图、原子写备份与静态错误码；
8. `crates/dm-collect/src/` — 各工具只读解析器与会话预览脱敏。

## 5. 相关文档

- [部署与运行](./deployment.md)、[已知限制](./limitations.md)、[构建与发布指南](./release.md)。
