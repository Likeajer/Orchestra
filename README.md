# Orchestra

**MCP tools for your own Codex device and for independent peers.** Run the server as a standalone program. Your MCP client is the interface. No model is called for enrollment, delivery, receipt checks or the included demos.

**用现有 MCP 客户端访问自己的 Codex，或给另一台已核对设备发消息。** 设备控制与联系人通信独立授权。公开版不含私人站点配置、账户、凭据、模型或桌面程序。MIT 授权。

| Package | Authority | Entry |
| --- | --- | --- |
| Orchestra Mobile | Your own paired device, outbound-only companion, HTTPS MCP endpoint | `integrations/orchestra/main.mjs gateway`, `agent`, `client` |
| Dot Control | Local stdio, separate pairing, project policy, approval and receipt ledger | `integrations/orchestra/main.mjs dot` |
| Orchestra Peer | Confirmed two-device text, quotes and durable ACKs | `integrations/peer/cli.mjs mcp` |
| [Collaboration](integrations/peer/COLLABORATION.md) | Opt-in project permissions, local Workers, reviewed evidence and versioned teams | Same Peer MCP after bilateral `collab-open` |

## Quick start

Node.js 24.21 or newer is required. In a fresh checkout run these commands.

```sh
npm ci --ignore-scripts
npm run demo:mobile
npm run demo
npm run demo:collab
npm test
```

The first demo runs an isolated HTTP MCP gateway and a real stdio client. It uses a synthetic model port to exercise authorization, local approval, completion, restart and revocation. The second starts independent peer Bridges and a private relay on loopback. For real Codex registry and tool calls without paid inference, run `node integrations/peer/codex-demo.mjs /absolute/path/to/codex`. It requires the app-server method `mcpServer/tool/call`. See [Peer instructions](integrations/peer/README.md).

The third demo uses four isolated owners, the same authenticated relay, real MCP calls and three fixed local Workers. Version changes invalidate dependent work, including an offline reviewer. To verify the MCP registry with four real Codex app-servers and no paid inference, use `node integrations/peer/codex-demo.mjs /absolute/path/to/codex --collab`. [The collaboration guide](integrations/peer/COLLABORATION.md) covers operator review, quotas, data scope and rollback.

To build a portable offline folder from the source checkout, run `npm run build:offline`. The generated folder includes its library notices and needs only Node for the core demos. When using a prebuilt folder, skip `npm ci`. No Git checkout, npm account, cloud identity, web page or phone application is needed to run the tools.

## Mobile MCP

Deploy the gateway on an operator-controlled host. Each profile represents one device and one owner. Set paths outside all projects. Use valid certificates with the configured origin. The device makes only outbound requests. The server can see relayed text. Serve it only to trusted clients, disable request body logging, and protect its storage.

```sh
node integrations/orchestra/main.mjs gateway-init --home /private/hub --device studio --origin https://hub.example.org:8443
node integrations/orchestra/main.mjs gateway --home /private/hub --host 0.0.0.0 --port 8443 --cert /secure/fullchain.pem --key /secure/key.pem
```

Keep the gateway files private. Provision only `device.json` to the registered computer and `client.json` to the owner client, over a trusted channel. Keep each in its own protected directory with owner-only access (0700 directory, 0600 file on Unix). Never paste credentials into chat. The gateway can also be exercised on `http://127.0.0.1:8443` with explicit `--test-loopback` at initialization and the default loopback listener.

On the computer, copy [policy.example.json](integrations/orchestra/policy.example.json) to a local configuration. Set the executable and actual project directory. The default policy requires local approval. Use a new private state directory.

```sh
node integrations/orchestra/main.mjs init --home /private/agent --channel /secure/device.json --policy /secure/policy.json
node integrations/orchestra/main.mjs enable --home /private/agent
node integrations/orchestra/main.mjs agent --home /private/agent
```

Connect an MCP client to `https://hub.example.org:8443/mcp` using its secure Bearer configuration and the owner credential. The endpoint is stateless Streamable HTTP. An MCP client that only supports stdio can use the following configuration. The client reads the protected owner file directly.

```toml
[mcp_servers.orchestra_mobile]
command = "/absolute/path/to/node"
args = ["/path/to/Orchestra/integrations/orchestra/main.mjs", "client", "--config", "/secure/client.json"]
```

For **local Dot Control**, use `dot --home /private/agent` instead of the client arguments and run it with its own profile. Only one process can own a device ledger. Dot and the phone are distinct principals. The desktop application needs its own Codex installation and local authentication. Independent read-only turns run under the dedicated `codex-home` created inside the operator profile. Never copy personal credentials to the gateway. A caller with access to that operating-system account is trusted.

### Pair, approve and revoke

1. Ask for `orchestra_overview`. The first call returns a short-lived `pairing_ref`. Verify it on the owner device using `requests`.
2. Run the local grant command below. Choose the exact project and actions. Add only the explicitly wanted controls, such as `result`. Never expose the CLI as a general command tool.
3. Submit a preflight with `dry_run:true`. For a real operation use a fresh `request_id`, review it locally and approve or deny. A model operation may use your configured account. Use `orchestra_task_brief` to check the **original** ID after a timeout. No automatic replay of uncertain effects.

```sh
node integrations/orchestra/main.mjs requests --home /private/agent
node integrations/orchestra/main.mjs grant PAIRING_REF --project course --actions dispatch,message --controls result --home /private/agent
node integrations/orchestra/main.mjs show OPERATION_REF --home /private/agent
node integrations/orchestra/main.mjs approve OPERATION_REF --home /private/agent
node integrations/orchestra/main.mjs deny OTHER_OPERATION_REF --home /private/agent
node integrations/orchestra/main.mjs revoke GRANT_ID --home /private/agent
node integrations/orchestra/main.mjs stop --home /private/agent
```

`orchestra_list_workspaces`, `orchestra_search_threads`, `orchestra_thread_info`, `orchestra_diagnose`, `orchestra_read_progress`, `orchestra_read_result` and `orchestra_task_brief` return scoped facts. `orchestra_dispatch_task` requests a dedicated read-only turn. `orchestra_send_message` requires the exact thread and current revision. Interrupt, cancel and steer are restricted to the exact owned operation and require separate capabilities. An ambiguous queue reply remains unconfirmed. A queue receipt is not proof of execution.

### Optional integrations

- Desktop discovery requires a locally registered `desktopHome`, a genuine Orchestra Bridge state root in `ORCHESTRA_BRIDGE_ROOT` and a grant with `--external --desktop-thread LOCAL_ROOT_UUID`. It authorizes discovery only in that physical project for the corresponding account for 24 hours. It excludes child, managed, archived and Goal-protected targets. Restart the companion after granting. Desktop input goes through `thread/queue/add` and has no fallback to a new session. Do not point the guard at an empty directory to bypass the role check.
- `--wake` at gateway initialization also requires a local `wake-token`, a compatible running Bridge, project permission and an explicit external grant. The existing Manager must already be eligible. The public package never creates a Manager wait or changes a Goal.
- `--workshop` enables the isolated ZIP entry `orchestra_develop`. Grant the dedicated `workshop` project. Use the owner CLI `upload --config /secure/client.json --file source.zip` and `download OPERATION_REF --config /secure/client.json --out result.zip`. Inputs and artifacts expire after one hour. The fixed test path requires a reviewed Windows MXC environment, Python 3.13, and a local toolchain file selected by `ORCHESTRA_TOOLCHAIN` containing absolute `python`, `node`, `codex` paths and verified `nodeSha256`, `codexSha256` values. Code Mode also needs `codeModeHostSha256` and the local `enable-code-host` marker. Missing prerequisites fail closed. No executable or binary approval is distributed.
- `--peer` adds the six P0 tools to the owner catalog. The Peer owner must separately run `mobile-link GRANT_ID --mobile-root /private/agent --home /private/peer`. Each request carries the correct `device_ref`. Approval remains local. Revoking either grant blocks access.

- `--peer --collab` additionally advertises five collaboration tools. Separately bind the grant with `mobile-link GRANT_ID --mobile-root /private/agent --home /private/peer --collab`. A prior text-only binding remains text-only. Local opt-in and owner approvals remain mandatory.

### Operating boundaries

The self-hosted gateway uses separate high-entropy owner and device credentials. It does not claim OAuth discovery or installation into a specific hosted plugin directory. MCP hosts requiring OAuth must integrate their own trusted identity provider. Pending jobs expire in three minutes. Responses are removed when collected. Store access and desktop credentials belong to the device operator. The gateway is a trusted intermediary, without end-to-end encryption. Never expose the loopback test mode. The implementation includes neither personal runtime snapshots nor third-party applications.

## 中文使用提示

先执行 `npm ci --ignore-scripts` 和 `npm run demo:mobile`。手机通过现有 MCP 客户端连接网关，电脑侧主动拉取任务。只给本人客户端配置用户凭据，只给本机伴随进程配置设备凭据。首次调用概览后，在本机核对配对申请、项目和操作范围。默认逐次批准。可用 `requests`、`grant`、`show`、`approve`、`deny`、`revoke`、`stop` 进行本地管理。聊天中无需提供任何凭据。同学间通信走 [Peer](integrations/peer/README.md)，不会获得你的设备控制权。
