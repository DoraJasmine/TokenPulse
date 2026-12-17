# 会话列表、正文预览与 Kimi 文件操作

会话页把三种数据放在一起展示，但读取路径和更新时机不同：**列表查索引，预览按需读源文件，Kimi 操作直接改本机文件**。列表里有标题、Token 数，不代表正文仍在；文件操作成功，也不代表索引已经刷新。通用请求约定见 [HTTP API](./api.md)。

## 1. 从列表定位一条会话

| 环节 | 入口 | 必须保留的信息 |
| --- | --- | --- |
| 本机列表（含可见的 WSL 来源） | `GET /api/sessions` | `tool`、`sessionId`、`sessionScope`；`device`、`deviceLabel`、`isLocal` 描述来源 |
| 配对设备列表 | `GET /api/remote-node/peer/{device}/sessions` | 另存请求所用的对端名。响应中的 `local` 是相对于**对端**而言，不能据此开放本机写操作 |
| 详情页 | `/sessions/{tool}/{id}?scope=…&peerDevice=…` | 路径段分别进行 URL 编码；`scope` 对应接口的 `sessionScope`，本机不传 `peerDevice` |
| 预览 | 在相应列表路径后加 `/preview` | 同一来源、同一工具、同一 ID、原样回传十六进制 `sessionScope`；不要把工作区名当作作用域 |
| 本机用量下钻 | `GET /api/usage/records` | 此处用 `session` 而非 `sessionId`，并带上 `tool`、`sessionScope` 与本机或 WSL 的 `device`。对端摘要逐笔筛选不检查会话 ID 和作用域，不能把返回行直接归给某个对端会话 |

以下示例使用当前服务地址（动态端口取 `server.json` 的 `url`），需要 `curl` 和 `jq`。只输出元数据，不将正文写入文件。首条记录没有正文时，先看 `reason`，不要盲目增大 `limit`。

```sh
base=http://127.0.0.1:3847
list="$base/api/sessions"
row=$(curl -fsS "$list?limit=1" | jq -ce '.items[0] // empty') || exit 1
preview() {
  curl -fsSG "$list/preview" \
    --data-urlencode "tool=$(printf '%s' "$row" | jq -r .tool)" \
    --data-urlencode "sessionId=$(printf '%s' "$row" | jq -r .sessionId)" \
    --data-urlencode "sessionScope=$(printf '%s' "$row" | jq -r .sessionScope)" \
    --data-urlencode 'limit=20' "$@" |
    jq '{available,reason,sourceKind,messageCount,totalMessages,startIndex,hasMoreBefore,truncated}'
}
page=$(preview)
printf '%s\n' "$page"
if printf '%s' "$page" | jq -e '.hasMoreBefore' >/dev/null; then
  preview --data-urlencode "before=$(printf '%s' "$page" | jq -r .startIndex)"
fi
```

### 查询、计数与展示

- 列表默认 `limit=50&offset=0`，`limit` 限制在 1–2000。`tool` 可逗号分隔、去重；省略或单独传 `all` 表示不限，混用时跳过 `all`，未知 ID 返回 `400 invalid_tool`。`archived=true` 只看归档，`false` 只看活动，省略看全部。`workspace` 精确匹配 `workspaceKey`，不是展示别名。
- `q` 搜索元数据而非消息。原生查询对标题、ID、工作区名称和键使用 `LIKE`，有宿主关联时也匹配关联标题和项目路径；`%`、`_` 在 SQL 中具有通配含义。`sortBy=createdAt` 或 `tokens` 分别按创建时间或 Token 总量排序，其余按更新时间；时间缺失时用另一时间补齐。仅 `order=asc`（忽略大小写）升序，其余降序。
- `total` 是应用工具筛选后的总数；`toolCounts` 保留其他筛选条件，但不限制所选工具。`items` 只含当前页。按时间排序时先选页再为原生行计算用量；按 `tokens` 排序需要先汇总。`cacheHitRate` 是缓存读取量除以三项输入之和，分母为零时返回 0。列表不返回消息数组或 `lastPrompt`，但标题、项目路径仍可能敏感。
- [SessionsPage.tsx](../frontend/src/pages/SessionsPage.tsx) 分别请求本机和启用且可见的对端，再合并排序；`device` 不是本机列表的筛选参数。首次冷加载允许渐进合并，已有快照的热刷新或筛选切换则缓冲全部设备结果待齐后原子替换（慢端 1.8 秒兜底），防止列表闪烁。对端多工具查询失败时，页面可改为每页取 200 条并在客户端筛选。项目视图按工作区键和设备标签分组；只有当前集合中能按来源和 `parentSessionId` 找到父行时才挂到父行下；筛选「已归档」或搜索时自动展开匹配分组与父会话。翻页或筛选后子会话单列不等于关系丢失。

### 索引中的合并与补充

[列表查询](../crates/dm-store/src/sessions.rs) 使用可用的 `visible_sessions` 视图或 `session_index`。两类机制不能混为一谈：

1. **摘要镜像去重**：[aliases.rs](../crates/dm-store/src/sessions/aliases.rs) 只把同一 Antigravity 会话 ID 下、同一父路径的 `antigravity` 与 `antigravity-cli` 配成候选。已知工作区集合须有交集，任一侧未知也可匹配。非状态观测或用量记录表明该侧有实体。两侧都有实体则保留两行；只一侧有实体则以该侧为准；都没有则以 `antigravity` 为准。`session_aliases.reason=summary_mirror` 供视图排除镜像行，不是按标题去重。
2. **桌面宿主关联**：[host_links.rs](../crates/dm-store/src/sessions/host_links.rs) 用 `session_links` 补充本机原生行的标题、项目、关系和归档状态（`V14` 起同步宿主 `archived` / `archivedAt` 并按 `native.archived OR link.archived` 参与列表筛选与展示），不把宿主正文或计量写进链接表。没有绑定原生作用域且找不到同工具、同 ACP ID 的本机原生行时，可产生 `hostOnly=true` 的行；作用域由 `desktop-host:` 加宿主实例标识构成，沿用宿主归档态，请求、Token 和费用为零。这表示暂无可关联用量，不证明会话没有消息。`hostLinked`、`hostSessionId`、`takeoverLinked` 描述关联，不是正文来源标记。同时，[antigravity.rs](../crates/dm-collect/src/antigravity.rs) 摘要解析会跳过无标题且无有效时间戳的桌面宿主内部报告空壳目录，避免干扰正常项目工作区。

## 2. 预览的选择、分页与脱敏

[usage_query.rs](../crates/dm-server/src/usage_query.rs) 的 `session_preview` 校验 `tool`、去除首尾空白后的 `sessionId` 和可选的十六进制 `sessionScope`，查询候选文件并按设备可见性过滤。客户端不能用 `sourcePath` 指定读取任意文件。随后由 [session_preview.rs](../crates/dm-server/src/session_preview.rs) 选择来源：

| 来源 | 查找与解析 | 读取边界 |
| --- | --- | --- |
| 原生日志 | 选择首个可用的 `.jsonl`、`.zst` 或 `.zstd` 文件，不拼接所有候选。Antigravity 优先用现成日志，否则从候选路径向上最多检查三级目录下的 `brain/{sessionId}/.system_generated/logs/transcript.jsonl` | 自文件开头读取，压缩文件按解压后的字节计，最多 8 MiB、4000 条预览消息；无效 JSON 行跳过 |
| ZCode | 优先只读打开 `.sqlite`、`.sqlite3` 或 `.db`；按 `message` 的时间和序号读取，再按 `part.sequence` 拼接文本，跳过 `ignored`、`synthetic` 片段 | 最多 4000 条预览消息，不使用 JSONL 的 8 MiB 读流限制 |
| 桌面宿主 | 仅原生结果 `available=false`、本机可见且作用域允许时尝试。按工具和 ACP ID 或宿主 ID 查链接，优先匹配作用域，否则取最近的候选；查不到时还可扫描宿主状态目录。拒绝 WSL UNC 作用域 | [desktop_host.rs](../crates/dm-store/src/desktop_host.rs) 只读打开支持 WAL 的 `threads.db`，按 `entries.pos` 读取并按非空条目 ID 去重，累计 JSON 最多 8 MiB、4000 条消息。没有可读消息则保留原生空态 |

**先判断 `available`，再看 `messageCount`。** 成功选择原生来源后即使提取到零条消息，仍可返回 `available=true, sourceKind="native"`，不会因此改读宿主。宿主回退成功为 `sourceKind="desktop_host"`；不可用时可省略 `sourceKind`。读取或数据库查询抛错与正常空态不同，本机可能返回 `500 usage_unavailable`。

- `limit` 默认 80，限制在 1–300。令 `N=totalMessages`，`end=min(before 或 N, N)`，`startIndex=max(0,end-limit)`；按原顺序返回 `[startIndex,end)`，每条含 `index`、`role`、`time`、`text`。`before=0` 得到空页。`N` 是本次提取到的消息数，并非源文件的完整行数。
- 只有 `hasMoreBefore=true` 才用当前 `startIndex` 作为下一次 `before` 并将结果前插。`truncated` 表示读取受限或前面仍有消息，**不是**下一页游标，也不单独表示某段文本被截短。每次请求重读来源；文件变化时重新从末页加载，不能把索引当作永久消息 ID。
- Codex 可从 `response_item` 的消息或 `event_msg` 提取文本；Kimi 读取 `TurnBegin.payload.user_input` 和 `ContentPart.payload.text`。通用内容数组跳过 `tool_result`、`thinking`，有名称的 `tool_use`、`function_call` 可显示 `[工具调用: 名称]`。相邻助手片段在时间缺失或相差不足 2 秒、合并前文本字节数之和小于 6000 时可合并。
- `truncate_text` 先按规则遮盖 PEM 私钥、凭据赋值或特定前缀的令牌，再保留前 6000 个字符，超长时追加截断提示。替换标记为 `[redacted: possible secret content]`。这是启发式处理，不保证覆盖短值、未知格式或分段密钥。正文只在请求时重建，不写入用量库；不要记录完整预览、标题或路径。
- [SessionDetailView.tsx](../frontend/src/components/SessionDetailView.tsx) 切换目标时取消旧请求；搜索、定位和用户提问目录只处理已加载的消息，可切换 `SafeMarkdown` 与纯文本显示。`resumeCommand` 仅在工具受支持且 ID 符合字符和长度限制时生成，不能代替读取权限或证明源文件存在。

## 3. 跨设备读取与缓存

[目录同步](./sync.md) 的用量摘要不是会话列表或正文接口。先从 `GET /api/remote-node` 的 `peers` 选取已启用且可见的设备，将 `device` 原值编码为单个路径段，**不带**用量筛选用的 `peer:` 前缀。客户端访问本机代理，无需持有远端令牌。

- [remote_node.rs](../crates/dm-server/src/remote_node.rs) 先检查配对、可见性、启用状态。列表缓存键由设备名和去掉 `refresh` 的查询串组成；`remote-sessions-cache.json` 最多保留 16 个条目，陈旧阈值为 20 秒。命中陈旧数据时可先返回再后台更新。`refresh=1` 跳过首次缓存读取，不会要求对端重扫源文件；主动拉取失败时仍可能返回旧缓存。
- 预览直通对端 `/api/remote/sessions/preview`，不读列表缓存。对端将 `sourcePath` 置为 `null`，但仍会返回处理后的正文和可能存在的 `resumeCommand`。不要将对端命令当成本机恢复指令。两条会话接口均只读，没有归档或删除代理。
- 代理设置 `X-Dora-Session-Token`，禁用重定向；普通代理单次请求超时 12 秒、响应上限 8 MiB。列表仍可见而预览失败时，先检查连接与令牌，不要据此删除本机索引。独立端口的校验顺序见 [HTTP API](./api.md)。

## 4. 本机 Kimi Code 文件操作

[写处理器](../crates/dm-server/src/kimi_sessions.rs) 从 `source_roots` 中选取首个不以 `\\wsl.localhost\` 或 `\\wsl$\` 开头的 Kimi 根目录，不接受客户端指定根目录。以下以常见的 `~/.kimi-code/` 为例：

```text
workspaces.json
session_index.jsonl
sessions/{workspaceId}/{sessionId}/state.json
sessions/{workspaceId}/{sessionId}/agents/main/wire.jsonl
sessions/.kcd-archive/{workspaceId}/{sessionId}/
```

### 操作前检查

1. 仅对本机 `tool="kimi-code"`、非 WSL、非对端且非只读的行开放写入口。用列表的 `kimiWorkspaceId` 填 `workspaceId`，不是 `workspaceKey`、`workspaceName` 或 `sessionScope`。接口不接收设备选择；把对端 ID 提交给本机接口可能误操作本机同名目录。
2. 停止对目标的并发写入，检查活动与归档两处目录，备份重要文件。会话 ID 必须是 `session_` 后接 8–128 个十六进制字符或连字符。工作区 ID 总长不超过 160 字节，不得包含 `..`、斜杠或反斜杠；可为 `wd_` 后接非空 ASCII 字母、数字或 `._-` 的组合，也可为 `wm_` 后接 `8-4-4-4-12` 格式的十六进制串。
3. 四个 `POST` **都要求 `confirm:true`**。合法 JSON 经提取后，处理器先检查确认，再检查旧库只读模式和本机根目录，随后校验具体 ID 与文件路径。会话操作省略或传空 `workspaceId` 会搜索活动及归档树，取首个匹配项；同名会话务必显式传值。

| `POST /api/sessions/kimi/` 后缀 | 请求体与选择规则 | 成功结果与副作用 |
| --- | --- | --- |
| `archive` | `{workspaceId?, sessionId, confirm:true}`；只从活动目录移出 | `{ok, workspaceId, sessionId, status:"archived"}`；尝试从 `session_index.jsonl` 清除匹配行 |
| `unarchive` | 同上；只从 `.kcd-archive` 移出 | `status:"active"`；尝试追加 `sessionId`、`sessionDir` 和从 `state.json` 读取的 `workDir` |
| `delete` | 同上，可另传 `status`。仅 `"archived"` 优先归档；否则优先活动。**首选不存在时可删除另一侧**，不是状态前置条件 | `{ok, workspaceId, sessionId, deleted:true}`；递归删除选中的目录，尝试清理索引 |
| `delete-workspace` | `{workspaceId, force?, confirm:true}`；先检查两侧是否仍有符合会话 ID 规则的子目录，有则即使 `force:true` 也拒绝 | `{ok, workspaceId, deleted:true}`；移除两侧工作区目录，尝试从 `workspaces.json` 的 `workspaces` 移除键并更新 `deleted_workspace_ids` |

**`force` 的保护范围有限。** 活动目录有其他残留项时默认拒绝，`force:true` 可跳过该检查；归档目录没有对等的残留检查，未识别为会话的内容也可能被递归删除。页面清理传 `force:false`。不能把“当前筛选下没有行”当作空工作区证明。

移动先尝试 `rename`，失败后统计文件数、递归复制、核对数量，再删除源目录；数量相符不是内容校验。代码在指定路径节点检查符号链接，对已存在的目标或其直接父目录做规范化范围检查，复制时拒绝树内符号链接。不要依赖它逐层检查所有祖先。目录变更、索引文件更新和用量库刷新不构成事务：索引更新可能失败而接口仍成功；成功后仅尝试发送 `WorkerCommand::Refresh`。

## 5. 故障定位与开发检查

| 症状 | 检查点 | 处置 |
| --- | --- | --- |
| 列表重复、预览串到同名会话 | 比较 `peerDevice`、`tool`、`sessionId`、`sessionScope`；检查镜像两侧是否都有实体 | 从原列表重建详情链接并带回作用域；不要只按 ID 去重 |
| `400 invalid_tool`、`missing_session_id`、`invalid_session_scope` | 是否误传工具标签、空 ID、页面参数 `scope` 或经过二次编码的值 | 直接复用列表字段；对端处理器失败时可能只返回 `400 remote_sessions_failed` 或 `remote_preview_failed`，在对端本机用相同参数定位 |
| `available=false` | `source_file_not_found` 表示无可见候选；`summary_only_no_transcript` 表示候选全为 `conversation_summaries.db`；其余未选中可读来源为 `binary_or_unsupported_format` | 核对来源设备、作用域、日志是否迁移、摘要旁是否存在 transcript；恢复来源后刷新采集，再取列表 |
| `available=true` 但页空或搜索不到内容 | 看 `before`、`totalMessages`、`hasMoreBefore`、`truncated` 和原始记录类型 | 去掉 `before` 重取末页；有前页则继续前插，读取上限之外的内容不能靠增大 `limit` 恢复 |
| 对端列表可见，详情报错 | 查 `peers[].enabled/visible/tunnel`、`401 invalid_remote_token`、`502 peer_timeout` 或 `peer_response_too_large` | 恢复可见性和连接，必要时重新配对；超限先减小预览 `limit`。不要用旧列表证明对端在线 |
| `400 confirmation_required`、`403 read_only`、`400 invalid_workspace` 或 `invalid_session` | 按确认、只读状态、根目录、ID 的顺序检查 | 重新选择本机行并由用户明确确认；只读实例不执行文件维护 |
| `404 not_found`、`409 exists` 或 `409 not_empty` | 核实根目录、两侧实际文件和工作区 ID | 重取列表并核对目录；有冲突先备份比对，不自动覆盖、重试删除或加 `force` |
| `400 path_escape`、`symlink_rejected`、`500 io_error` 或成功后仍显示旧状态 | 查链接、目录权限、占用、两侧副本、索引文件与 `/api/usage/meta` 的 `revision` | 停止写入，先核实实际文件再修复索引或权限；必要时 `POST /api/usage/refresh`，重取列表，不重复提交文件操作 |

新增适配时，先在 [列表与作用域解析](../crates/dm-server/src/usage_query.rs) 核对同名会话的隔离，再在预览解析器处理实际源格式。用无敏感信息的样本分别检查“只有索引”“有文件但无可提取消息”“跨页”“只在宿主有正文”四种结果；最后从 [前端请求封装](../frontend/src/lib/api.ts) 核对本机与对端的参数、取消请求和空态显示。不要通过向列表、摘要或日志添加正文来排查预览。
