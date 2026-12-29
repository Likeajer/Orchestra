# Orchestra Collaboration · 项目授权与四端协作

This extension adds five opt-in MCP tools to Peer. The receiver controls project access, budget, execution and release. Start with `npm run demo:collab` from the source tree, or `node integrations/peer/collab-demo.mjs` in the offline bundle. The four clients and relay use synthetic identities and temporary loopback ports. No account, paid inference or running Orchestra installation is required.

## 一次完整演示

在公开源码根目录执行下列命令。若使用已解压的离线包，跳过安装步骤。

```sh
npm ci --ignore-scripts
node integrations/peer/collab-demo.mjs
node integrations/peer/codex-demo.mjs /absolute/path/to/codex --collab
```

第三条是可选的原生验收，要求本地 Codex 支持 `mcpServer/tool/call`。它使用四个独立临时 Codex 主目录和拒绝推理请求的回环服务。演示用脚本在各端模拟人核对批准，模型请求必须为零。测试只在自己的临时目录工作。最后会输出各角色的任务、版本、校验值、确认事件数以及离线重连、取消和退出结果。任何断言失败都返回非零退出码。

甲分别与乙、丙、丁建立联系人和协作通道。三方只对甲分享各自批准的内容。甲先发三份提议。乙分享接口版本与字段名，丙据此生成并序列化一个最小请求，丁独立核对客户端字段和接口版本。丙和丁的任务需要上游验收和明确允许的转交范围。随后甲提议更新版本，丁离线时保留等待，重连后旧证据失效。第一个版本的哈希与验收状态仍可查。演示另走一次本机 Agent 摘要的两阶段审核。

## 双方部署

1. 中继和参与者都使用同一版 Orchestra。先按 [Peer 手册](README.md) 启动可信 HTTPS 中继、各自的 `serve` 与本地 MCP 服务，核对指纹并完成普通联系人配对。每名参与者仅需出站连接。四端使用甲为中心的三条已确认关系，无需互换个人登录、凭据、文件路径或桌面会话。
2. 下面的命令在 `integrations/peer` 目录运行。`/private/peer` 表示当前操作者自己的受保护目录。所有示例中的大写引用都应替换为实际响应值。双方在终端分别执行 `node cli.mjs info --home /private/peer` 找到对方的本地引用，再各自执行以下命令。每次管理操作都从不回显的标准输入验证本人批准口令。
3. 通道在双方都开启后变为 `active`。若 MCP 客户端缓存过工具清单，重新连接这个 MCP 服务。普通消息继续使用六个 Peer 工具。直接发送 JSON 文本不会产生任何协作操作。

```sh
node cli.mjs collab-open PEER_REF --home /private/peer
node cli.mjs collab-info --home /private/peer
```

### 接入 Codex 或自托管 Mobile

Codex 仍使用 [同一个 stdio 入口](codex.example.toml)。将 `args` 中脚本路径改为本地 `integrations/peer/cli.mjs` 的绝对路径。操作者可以让自己的 Codex “列出协作申请，按联系人和项目区分”“拟一份只查询 course 状态的申请”“查这个任务的验收版本和引用”。模型只读和拟稿。不要把口令、配置文件内容或本地批准码发到聊天中。

自托管 Mobile 需要两处明确开启。管理员在新的 `gateway-init` 配置中加 `--peer --collab`。设备主人在已配对的 Mobile 设备上把同一个授权代次单独绑定到 Peer。只开 `--peer` 的旧绑定仅含普通消息，升级需先 `mobile-unlink`，再重新绑定。公开版不改变已安装的托管插件或私人站点。

```sh
node cli.mjs mobile-link GRANT_ID --mobile-root /private/agent --home /private/peer --collab
```

| MCP 工具 | 用途 |
| --- | --- |
| `orchestra_collab_list` | 查询 `channels` 和自己可见的 `scope / team / task / revision`。可选 `peer_ref / type / cursor / limit`，第一页后按 `next_cursor` 翻页。更新旧任务时重新查询 |
| `orchestra_collab_draft` | `peer_ref / request_id / command / dry_run`。预检不占额度、不提交。正式操作换新请求号，超时沿原正式请求号对账 |
| `orchestra_collab_status` | `request_id` 与 `operation_ref` 二选一。`received` 表示对端已记录该事件。真实业务进展通过任务和交付物核对 |
| `orchestra_collab_events` | 按 `cursor` 查看脱敏进度、方向、传输阶段、拒绝原因、任务版本和事件序号。处理者以 `event_id` 去重，传输回执可更新，后续用状态接口核对 |
| `orchestra_collab_artifact` | 按 `peer_ref / task_id / version / artifact_ref` 在线核对后读取批准过的 JSON。引用只对这条有效关系、授权与版本成立 |

### 本机批准流程

模型拟稿返回 `pending_approval`。终端用 `collab-show` 核对设备指纹、角色、申请、版本、预算和即将外发的 `event`，再执行 `collab-approve` 并在提示处输入本地显示的 `approval_ref`。草稿不是授权。如果内容或关联任务变化，拒绝旧稿并使用新请求号。只有终端能授权、接单、运行和分享结果。

```sh
node cli.mjs collab-show OPERATION_REF --home /private/peer
node cli.mjs collab-approve OPERATION_REF --home /private/peer
node cli.mjs collab-reject OTHER_OPERATION_REF --home /private/peer
```

也可以完全用 CLI。把每一步的请求保存为受保护的 UTF-8 JSON 文件。`collab-plan` 与 MCP 草稿共用验证和持久化，额外支持本人操作。以下为甲请求查询项目状态的完整输入。

```json
{
  "peer_ref": "PEER_REF",
  "request_id": "scope-course-01",
  "command": {"type":"scope_request","project":"course","actions":["public_status"],"fields":["status"]}
}
```

```sh
node cli.mjs collab-plan --file /private/request.json --home /private/peer
node cli.mjs collab-approve OPERATION_REF --home /private/peer
```

以下简写只列 `command` 对象。每次均由**当前操作者**填外层 `peer_ref` 和新 `request_id`，再计划、核对和批准。时间使用 UTC Unix 毫秒。可用 `node -p "Date.now()+3600000"` 生成一小时后的数值，替换示例中 until 和 deadline 的占位值 0。使用 `collab-info` 或 `orchestra_collab_list` 找到刚创建的 ID。

1. **乙授予最小范围**。`grant` 只能缩小甲申请的操作和字段。`snapshot` 是乙明确提供的本地输入，授权时不会发送。拒绝用 `deny_scope`。授权最长 30 天。新项目输入或新增权限需要新申请。
2. **甲提议任务**。明确产物、验收条件和截止时间。`deadline` 不晚于授权和团队成员资格的有效期。
3. **乙审阅并选择** `accept / reject / clarify`。接受时原子预留定额。`clarify` 后甲用同一个 `task_id` 和原 `base_version` 递交完整新提议。所有修改均需重新审核。

```json
{"type":"grant","scope_id":"SCOPE_ID","actions":["public_status"],"fields":["status"],"until":0,"per_task":1,"total":3,"snapshot":{"status":"ready"}}
```
```json
{"type":"propose","scope_id":"SCOPE_ID","action":"public_status","units":1,"goal":"查询联调状态","deliverable":"当前阶段","acceptance":"返回获准的状态值","deadline":0}
```
```json
{"type":"decision","task_id":"TASK_ID","version":1,"decision":"accept"}
```

4. **乙本机运行**。把 `{"peer_ref":"PEER_REF","task_id":"TASK_ID","version":1}` 放入工作文件。只有授权已预留、同步状态明确且依赖有效的任务可运行。固定 Worker 在临时空目录启动，接收结构化数据，不接收远端目标文字、脚本、路径、项目树或模型账户。
5. **乙审阅输出再分享**。`review_pending` 结果仍在本机。计划 `deliver` 时核对即将共享的数据，`until` 不晚于任务截止和任何上游引用。甲用确切引用读取，验收或提出修改。`changes` 会废止当前交付引用。

```sh
node cli.mjs collab-run --file /private/work.json --home /private/peer
```
```json
{"type":"deliver","task_id":"TASK_ID","version":1,"until":0,"share_with":[]}
```
```json
{"type":"review","task_id":"TASK_ID","version":1,"verdict":"accepted"}
```

若要保存获准的 JSON，在工作文件副本中加 `artifact_ref`。下列导出只创建新文件。监督报告的过滤文件可为 `{"peer_ref":"PEER_REF","cursor":0,"limit":50}`。只把获准的脱敏报告交给本机 Secretary，不需要提供本机身份目录。报告不会更改 Goal、启动回合、审批或唤醒。

```sh
node cli.mjs collab-export --file /private/reference.json --out /private/data.json --home /private/peer
node cli.mjs collab-report --file /private/filter.json --out /private/progress.json --home /private/peer
```

## 操作与预算

| 操作 | 单位 | 可共享字段和边界 |
| --- | --- | --- |
| `public_status` | 1 | `status` 限 `planned / in_progress / ready / blocked / done` |
| `publish_contract` | 2 | 本机审核提供的 `api_version / user_field` |
| `implement_client` | 3 | 根据已验收契约构造和序列化最小请求，输出 `api_version / client_field` |
| `verify_contract` | 2 | 根据同一版本的两份证据验收，输出 `api_version / verified` |
| `agent_summary` | 1 | 由乙自己的 Codex 在本机拟 `agent_result`，正文仅 `summary`。本机批准保存草稿后再独立批准 `deliver`。不运行固定 Worker |

额度衡量受限操作次数及权重。它不能计量或代扣任何模型厂商的 token 费用。未配置模型调度，跨用户消息不会自动启动模型。固定 Worker 演示只处理结构化接口样本，没有获取任何人的本机项目源码。`agent_summary` 由接收方已授权的本地客户端拟写。任务文字和摘要始终是不可信文本，不可直接执行。

自动回复默认关闭。仅在乙批准的 `public_status` 范围内可附加 `"auto_status":{"max_replies":2,"min_interval_ms":60000,"timeout_ms":30000}`。每条符合条件的非团队提议最多触发一次仅含预先核准状态值的答复，消耗 1 单位，以原始事件 ID 绑定，超出规则则保留手动审阅。回执、普通消息、系统通知、自动回复和其他任务均不能触发此规则。

## 团队、修订与故障恢复

- 甲分别对每名已配对成员发送 `team_invite`，指定 `project / role / until`。首次省略 `team_id`，后续复用返回值。角色为 `backend / client / reviewer / contributor`。各成员单独 `team_response` 并明确 `join:true`，各自仍需项目授权。
- `propose` 加 `team_id` 和 `depends_on:[{"task_id":"…","version":1}]`。只允许引用协调方已有的同团队任务。依赖未获验收时显示 `blocked`。本地不能接单。提供者的 `deliver.share_with` 必须明确列出允许下游角色，例如 `["client","reviewer"]`。仅结构化后端和客户端字段可以这样分享。甲对目标任务发 `dependencies` 并批准实际转交内容，程序按版本和摘要生成证据。
- 进度可用 `progress` 申请 `working` 或 `needs_help`。`cancel` 携带 `reason` 发出请求。接收端以 `cancel_response` 的 `agree` 明确答复。未确认时保留 `cancel_requested`。已经交付的结果与迟到取消分别保留。协作端无权关闭其他人的会话或撤销其权限。
- 中途异常显示 `running` 或 `needs_review`。先核对原任务和账目。禁止自动重放、盲目改派和重复扣费。确认停止后由乙执行 `abandon`，甲再审核新版提议。上游改版时废止旧引用，保留历史任务和校验值，受影响成员重连后处理失效事件。
- 项目撤销用 `revoke_scope` 和 `scope_id`，退出用 `team_leave` 和 `team_id`。关闭一条协作关系执行 `node cli.mjs collab-close PEER_REF --home /private/peer`。本端先停用，保留 `serve` 同步，直至 `closed`。普通文本仍可用。普通联系人撤销会同时终止协作。任何一端重新加入都需要双方确认新一代协作关系。
- 中继是可信存储转发者，可读结构化内容。非回环必须使用验证证书的 HTTPS。已确认的正文清空，离线最多 72 小时。失效或撤回的待交付内容在中继处理撤销后不再下发。项目撤销与已出队的在途内容存在竞争。已导出的副本无法远程抹除。受限引用必须在线复核且在有效期内。历史清理默认 30 天，活跃记录按期限保留。确认和撤销的最小标识用于防止旧许可复活。
- 升级前停掉各自的 Peer 进程并备份受保护目录。先升级中继，再升级客户端。中继首次打开时把版本 1 升为 2，旧消息保留在普通通道。客户端首次 `collab-open` 才增加协作表并升级。旧版本会拒绝混合存储。回滚功能优先使用 `collab-close`。必须降级程序时先关闭、同步、停机，保留新库，并在隔离目录恢复升级前的一致备份。切勿用旧库覆盖新消息或恢复已撤销授权。正常运行无需改动生产 Host。
