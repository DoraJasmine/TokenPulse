# 会话管理

会话中心（`/sessions` 与 `/sessions/:tool/:id`）支持按工作区与时间统一浏览本机及已配对 RemoteNode 对端的多工具历史对话，提供全宽对话阅读器与安全脱敏预览；其中仅本机 **Kimi Code** 会话开放写操作（归档、恢复、永久删除与清理空工作区），其余工具与所有对端会话一律只读。

## 1. 界面流程与核心体验

- **列表页（`/sessions`）**：
  - 顶部支持统一风格的自定义下拉菜单（`SingleSelect`）按 **设备**（本机 / 已配对 RemoteNode 对端）、**工具**、**状态**（活动 / 已归档 / 全部）、**排序字段** 与关键词实时筛选，支持「按时间 / 按项目」视图切换；
  - 自动归并 Antigravity 镜像会话别名（`session_aliases` 表，`reason = summary_mirror`；仅在同一设备的同一父目录下合并，不同设备或不同隔离目录的根作用域不合并），并以 `visible_sessions` 视图过滤被别名吸收的行；Codex 子代理会话按 `parentSessionId` 缩进折叠；
  - 只读关联本机桌面宿主元数据（`session_links` 表）：采集时批量比对已存链接与最新扫描结果，仅写入差异；列表查询用链接补齐友好标题、工作区与父子关系，对有链接但无本机原生记录的宿主会话单独加载（`host_only`，标注为「暂无可关联用量」）。链接表只保存元数据，从不保存消息正文与计量数字；
  - 每个工作区与会话行均清晰展示**设备来源徽标**与 SQLite 行存关联的 Token 统计；
  - 列表接口**绝不返回**原始消息正文或 `lastPrompt`。
- **独立对话详情页（`/sessions/:tool/:id`）**：
  - 点击任意会话进入独立详情页，自动拉取脱敏后的对话消息，并支持点击「加载更早消息」（切换会话时自动中止旧请求，防止竞态串页）；
  - 当原生会话缺少可读正文且存在本机桌面宿主关联时，按需只读回退桌面宿主 WAL 记录（界面标注「正文来源：桌面宿主」，**绝不向 `usage.sqlite3` 落盘正文或写入计量**）；无可读消息时隐藏检索工具栏与目录大纲，明确区分仅摘要、无消息、不支持格式与文件缺失等空态原因；
  - 内置站内关键词搜索高亮定位、用户提问目录大纲侧栏与「渲染 Markdown / 纯文本源码」一键切换；
  - 所有 Markdown 内容经由纯 React AST 组件 `SafeMarkdown` 渲染，**零 `dangerouslySetInnerHTML`**，杜绝 XSS 风险。

## 2. Kimi Code 会话目录模型与写操作

```text
~/.kimi-code/
├─ workspaces.json                     # 工作区注册表
├─ session_index.jsonl                 # 全局会话索引
└─ sessions/
   ├─ wd_<name>_<hash>/                # 活动工作区目录
   │  └─ session_<uuid>/
   │     ├─ state.json                 # 会话元数据
   │     └─ agents/main/wire.jsonl     # wire 事件流
   └─ .kcd-archive/                    # 归档目录（归档操作自动创建）
      └─ wd_<name>_<hash>/session_<uuid>/
```

| 操作 | 端点 | 行为与安全保护 |
| --- | --- | --- |
| 归档 | `POST /api/sessions/kimi/archive` | 移动会话目录至 `.kcd-archive/` 并清理 `session_index.jsonl`；跨卷失败自动回退 copy + delete；目标已存在返回 `409` |
| 恢复 | `POST /api/sessions/kimi/unarchive` | 反向移回活动目录并补写最小索引条目 |
| 永久删除 | `POST /api/sessions/kimi/delete` | **必须携带 `confirm: true`**；整目录移除并清理索引行 |
| 删除空工作区 | `POST /api/sessions/kimi/delete-workspace` | 三道闸门：校验无活动/归档会话 → 校验无残留非会话文件（除非显式 `force`）→ 移除目录并在 `workspaces.json` 记录 `deleted_workspace_ids` |

所有写路径均校验工作区/会话 ID 合法性（工作区 ID 须为 `wd_` 加 36 位十六进制哈希）、经规范化路径前缀断言防穿越（`path_escape`），并拒绝路径上任一符号链接（`symlink_rejected`）；目标已存在返回 `409 exists`，删除空工作区时残留文件返回 `409 not_empty`，以只读模式启动时返回 `403 read_only`。写操作成功后自动触发账本/会话刷新。

## 3. 安全脱敏预览机制

对话预览由 Rust 后端 `crates/dm-server/src/session_preview.rs` 按需重建，结果只返回给 HTTP 调用方，**从不写入 `usage.sqlite3`**：

- **按需读取**：`GET /api/sessions/preview` 以 `(tool, sessionId, scope)` 定位源文件，支持 `limit`（钳制到 `1..=300`）与 `before` 游标分段加载；响应包含 `sourcePath`、`resumeCommand`、`totalMessages`、`hasMoreBefore` 与 `truncated`。
- **空态原因**：源文件缺失返回 `source_file_not_found`，仅有摘要库返回 `summary_only_no_transcript`，无法解码返回 `binary_or_unsupported_format`。
- **过滤内部噪音**：仅保留 `user` / `assistant` 角色的文本片段；工具调用、工具结果、思考片段、标记为 `ignored` / `synthetic` 的片段不进入正文预览。
- **敏感内容自动脱敏**：命中 PEM 私钥块、`api_key` 等凭证赋值行及已知提供商 Token 前缀（`sk-`、`sk-ant-`、`sk-proj-`）的内容替换为 `[redacted: possible secret content]`。
- **读取上限**：单次最多读取 8 MiB 源数据、累计 4 000 条消息、单条 6 000 字符，超出部分标记 `truncated`。
- **桌面宿主回退**：原生会话无可读正文且存在本机 `session_links` 链接时，可经 `resolve_desktop_host_preview_target` 只读回退到宿主 `threads.db`；该路径拒绝 WSL UNC 作用域，避免绕过跨设备可见性边界。

## 4. 跨设备会话浏览（RemoteNode）

由于多设备同步协议严格遵循隐私边界（只同步聚合 Token/额度摘要，绝不把会话正文上传至 SSH/WebDAV/共享目录），如需在本机（如 Windows）直接查看另一台设备（如 WSL2 或局域网 Linux 主机）的会话详情，可使用内置的 **RemoteNode** 直连通道：

1. **推荐（SSH 一键部署）**：在本机的「设置 → 多设备与远程 → 添加远程设备 → SSH 一键部署」中填写目标 Linux 主机（支持直连或内置 SSH 隧道），自动免 `sudo` 安装、启动并完成配对。
2. **手动配对**：也可在目标设备的「设置 → 多设备与远程 → 共享本机给其他设备」中开启只读节点并复制一键配对码，在本机粘贴导入。
3. 回到「会话」页顶部切换设备为该对端，即可经本地代理（`/api/remote-node/peer/{device}/sessions` 与 `.../preview`）实时浏览对端工作区列表与完整脱敏对话。
4. 安全约束：会话相关代理仅允许 `GET`，以 `X-Dora-Session-Token` 请求头做恒定时间 HMAC 校验、禁用 HTTP 重定向并限制响应大小，且对端返回始终将 `sourcePath` 置为 `null`。对端只读节点对非 `GET` 请求返回 `405 remote_read_only`，唯一例外是 `POST /api/remote/quota/config`（远端额度凭证配置）。
5. 目录同步通道不携带会话列表或正文；对端会话仅可经 RemoteNode 浏览。
