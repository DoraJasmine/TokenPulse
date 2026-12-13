# 隐私与安全

TokenPulse 的核心原则：**本地优先、只读用量元数据、不上传提示词或正文、不泄露明文密钥**（唯一云端用量取数例外为 Grok Build / Cursor 桌面账号每日汇总接口，见 §3）。本文列出可验证的安全边界与 Rust 代码审计入口。

## 1. 读什么、绝不读什么

### 采集并统计的数据

- 模型名、路由码与模型显示别名
- 请求时间戳与耗时元数据
- Token 四分项（新增输入 / 模型输出 / 缓存读取 / 缓存创建）及 credits
- 官方额度窗口快照（Kimi / Codex / Antigravity）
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
  - 跨端只读端口默认关闭，所有 `/api/remote/*` 端点（含 `/api/remote/summary`）严格限定为 `GET` 并要求 `X-Dora-Session-Token` 经恒定时间 HMAC 校验；
  - 内置 SSH 隧道模式下远端仅监听 `127.0.0.1`，不向公网或局域网暴露任何端口；
  - SSH 一键部署与自动配置免密密钥使用的临时密码仅在当次经 `SSH_ASKPASS` 传递，**绝不落盘、不写入日志**；远端随机令牌经 `stdin` 管道写入配置，不出现在远端进程命令行中；全程免 `sudo`。
- **可预期的出站网络请求**：
  1. **官方额度刷新**：Kimi（`api.kimi.com/coding/v1/usages`）、Codex（`chatgpt.com/backend-api/wham/usage`）与本机 Antigravity RPC；
  2. **模型目录查询**：按需拉取 `models.dev` 价目/模型目录（支持本地缓存与内置离线快照回退）；
  3. **Grok Build / Cursor 账号每日用量**：桌面端不落盘本地 Token 时，使用本机登录态内存请求 `cursor.com` 每日用量汇总接口（令牌不落盘、不写日志、不出后端）；
  4. **版本检查与软件内更新（按需触发）**：仅在用户点击「检查更新 / 立即更新」（或开启检查更新偏好）时访问 `https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest` 与 `https://github.com/DoraJasmine/TokenPulse/releases/download/...`；下载地址严格校验仓库前缀，所有更新包**强制校验 SHA-256 摘要**后才允许执行安装；
  5. **显式启用的多设备同步 / RemoteNode / SSH 部署**：仅在用户手动配置或触发后发生。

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
