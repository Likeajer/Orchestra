# Orchestra Peer

Use Node.js 24.21 or newer. After `npm ci --ignore-scripts` at the repository root, run `npm run demo`. All commands below assume the current directory is `integrations/peer`. The test relay uses explicit loopback HTTP; a real deployment requires HTTPS and a trusted certificate.

1. On the relay, run `node cli.mjs relay-init --home /private/relay`, then `node cli.mjs relay --home /private/relay --host 0.0.0.0 --port 8443 --cert /secure/fullchain.pem --key /secure/key.pem`.
2. On each computer run `node cli.mjs init --home /private/peer --relay https://relay.example.org:8443`. Set a local approval passphrase. Keep this private directory outside all workspaces. Send only the public device reference to the relay operator. The operator runs `node cli.mjs allow DEVICE_REF --home /private/relay` for each device.
3. On each computer run `node cli.mjs enable --home /private/peer` and `node cli.mjs serve --home /private/peer`. Leave the outbound sync worker running. Use another terminal for local decisions.
4. Run `node cli.mjs invite --home /private/peer`. Privately share the one-time ticket with the intended peer. The other person runs `node cli.mjs redeem --home /private/peer` and pastes it at the hidden prompt. Each party checks `node cli.mjs pair-info INVITE_REF --home /private/peer`, compares the fingerprint and eight digits over a second trusted channel and runs `node cli.mjs confirm INVITE_REF --alias NAME --home /private/peer`. A verified device is not proof of an account.
5. Use [the MCP template](codex.example.toml) with absolute local paths. List contacts, query the inbox, compose a draft or reply to a specific incoming message. Review and send in your terminal with `node cli.mjs approve OPERATION_REF --home /private/peer`. Enter the approval code after checking the message and recipient. Reject unwanted drafts with `reject`. Never send passwords or tickets in chat.
6. `node cli.mjs revoke PEER_REF --home /private/peer` stops local activity first. Keep the worker running until the relay confirms. Then use `disable` to pause or `clean` for history cleanup. Re-enrollment uses a new generation. Delivery cannot erase copies already received.

The tools are `orchestra_peer_list`, `orchestra_peer_send`, `orchestra_peer_reply`, `orchestra_peer_inbox`, `orchestra_peer_status` and `orchestra_peer_mark_read`. Reads are explicit. Use fresh IDs for formal requests after previews and the original formal request ID to reconcile timeouts. Only a committed recipient ACK is `received`. There is no automatic model invocation. Text and quotes are untrusted data.

TLS protects transport. The trusted relay sees message bodies for up to 72 hours and clears them after confirmation or revocation. Local history defaults to 30 days. See [limits](limits.example.json). The gateway cannot turn a peer into an owner. With a separately authorized Mobile profile, bind the exact owner grant using `node cli.mjs mobile-link GRANT_ID --mobile-root /private/agent --home /private/peer`. Revoke this access with `mobile-unlink`.

中文操作顺序为本机初始化、管理员登记公开设备引用、双方启用同步、一次性邀请、独立核对设备指纹与校验码、各自确认。MCP 只可拟稿。主人核对收件人与正文后在本机批准。收到带引用的回复后可在同一通信对话中继续。

For scoped, opt-in project work, read [Collaboration](COLLABORATION.md) before upgrading. Stop Peer processes and back up private directories first. The new relay upgrades to database version 2. Each local Peer upgrades only when collaboration is explicitly enabled. Text pairing by itself never grants project authority.
