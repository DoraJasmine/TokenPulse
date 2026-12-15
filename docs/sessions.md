# 会话管理

会话中心（`/sessions` 与 `/sessions/:tool/:id`）支持按工作区与时间统一浏览本机及已配对 RemoteNode 对端的多工具历史对话，提供全宽对话阅读器与安全脱敏预览；其中仅本机 **Kimi Code** 会话开放写操作（归档、恢复、永久删除与清理空工作区），其余工具与所有对端会话一律只读。

## 1. 界面流程与核心体验

- **列表页（`/sessions`）**：
  - 顶部支持统一风格的自定义下拉菜单（`SingleSelect`）按 **设备**（本机 / 已配对 RemoteNode 对端）、**工具**、**状态**（活动 / 已归档 / 全部）、**排序字段** 与关键词实时筛选，支持「按时间 / 按项目」视图切换；
  - 自动归并 Antigravity 镜像会话别名（`session_aliases`）并按父子层级缩进/折叠 Codex 子代理会话，同时只读关联本机桌面宿主元数据（`session_links`）以补齐友好标题与接管记录（无原生用量记录的宿主会话标注为「暂无可关联用量」）；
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

所有写路径均校验工作区/会话 ID 合法性并经规范化路径前缀断言防穿越；写操作成功后自动触发账本/会话刷新并通过 SSE 广播更新。

## 3. 安全脱敏预览机制

对话预览在 Rust 后端（`crates/dm-collect`）重建可读对话并施加多层安全限制：

- **过滤内部噪音**：工具调用完整参数、二进制附件 blob 与内部思考/系统 dump 默认不进入正文预览。
- **敏感内容自动脱敏**：命中疑似密钥/私钥模式（如 `api_key`、`sk-...`、`BEGIN ... PRIVATE KEY`）的片段自动替换为 `[redacted: possible secret content]`。
- **文本净化与上限控制**：剔除异常控制字符并实施消息条数与单条字符上限，大对话通过分段加载避免阻塞界面。

## 4. 跨设备会话浏览（RemoteNode）

由于多设备同步协议严格遵循隐私边界（只同步聚合 Token/额度摘要，绝不把会话正文上传至 SSH/WebDAV/共享目录），如需在本机（如 Windows）直接查看另一台设备（如 WSL2 或局域网 Linux 主机）的会话详情，可使用内置的 **RemoteNode** 直连通道：

1. **推荐（SSH 一键部署）**：在本机的「设置 → 多设备与远程 → 添加远程设备 → SSH 一键部署」中填写目标 Linux 主机（支持直连或内置 SSH 隧道），自动免 `sudo` 安装、启动并完成配对。
2. **手动配对**：也可在目标设备的「设置 → 多设备与远程 → 共享本机给其他设备」中开启只读节点并复制一键配对码，在本机粘贴导入。
3. 回到「会话」页顶部切换设备为该对端，即可经本地代理（`/api/remote-node/peer/{device}/sessions` 与 `.../preview`）实时浏览对端工作区列表与完整脱敏对话。
4. 安全约束：RemoteNode 代理仅允许只读操作、使用恒定时间 HMAC Token 校验、禁用 HTTP 重定向并限制响应大小，且对端返回始终剥离宿主机 `sourcePath`。
