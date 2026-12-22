---
created: 2026-09-30
updated: 2026-09-30
---

# Player One MCP: coding-harness identity, memory and inbox

Player One's MCP server is a stateless POST-only translator at `/mcp`, built for coding harnesses in v0.3.257. It calls existing gateway services rather than creating a second business-logic store. API keys carry scopes and a durable contact identity; tools are registered per request from those scopes. An out-of-scope tool is unavailable, not an invitation to elevate.

## Identity and authority

A harness speaks as itself: `remote_peer`, `sourceChannel: "mcp"`, peer id `mcp:<keyId>`. The A2A door cannot claim this namespace. Its chat must exist under the canonical agent key; hosted/imported-agent chats are refused rather than falling back to main. Ordinary messages defer; `mcp.owner` can interrupt as delegated authority, rechecked against the live key at dispatch so revocation covers queued work. It never stamps the operator as speaker. Slash commands and inline model directives in peer text are inert.

Internal queue dispatch must not inherit the narrowed ambient API-key client's method allowlist. Participant `channelId` is the contact's channel row id, not the literal channel name. Shared `message-speaker.ts` labels distinguish operator, MCP, remote party, other agent and typed system entries across history, digest and memory readers.

## Inbox and memory

A Player One agent sends through `message` on channel `mcp` to the harness key id. The ordinary delivery mirror stores the row in a sender-owned chat; no separate inbox queue is created. `inbox.read` includes the key's MCP chats and chats it started, excludes its own messages and chats it merely posted into, and uses timestamp/chat-digest/sequence ordering with a two-second settle window. Poll at a bounded rate; a single timestamp or `latestSeq` can skip a partial page. History pagination advances by `throughSeq`.

`memory_search` searches each bound Memory Space separately and reports searched, skipped and failed/unsearched spaces. No answer from Fold is not no match. Hits-only output avoids absolute root paths. `memory_read` uses contained real-path reads; absolute, traversal, escaping symlink and missing/non-file refusals are indistinguishable. References are `<space>:<path>#L<start>-<end>`; a single line number is a closed one-line range, unlike the older sandbox tool's from-line syntax. See an internal note.

## Keys and UI

`/admin/mcp` follows Key → Harness → Watch. The key picker is shared with API-key creation. Stored secrets are hashes; reuse requires pasting a secret or reissuing. `apikeys.reissue` rotates the secret/hash/prefix while retaining id, scopes, contact and other metadata, refuses revoked/expired/unknown/service keys and returns plaintext once. The UI holds plaintext only in memory, not browser storage. The runtime-generated setup instructions own each harness's connection syntax.

The setup-less channel must be allowed on existing bare-metal configs as well as container bootstraps, but explicit deny/disable still wins. It declares unconfigured status so it neither enters default-channel selection nor starts an endless health-restart cycle. See an internal note.

## Failure modes and remaining boundaries

The SDK advertises tools only after registering one; a zero-tool scoped server can answer tools/list with method-not-found. Declared oversized bodies receive 413 before reading, whereas streamed overflow can destroy the request socket. The route owns its auth/call limiter; successful local calls are not exempt.

A request that starts a new chat cannot preseed a session-keyed harness scenario: use the configured fake model and a bounded default script. The default echo's old choice of a platform time/system tail was corrected centrally; do not preserve the early speculation that the reply was lost. Scoped request timeouts and the inbox settle delay matter independently.

A push/SSE feed was designed but explicitly parked. Harnesses remain passive: Player One does not start them or push notifications. Cross-provider message policy still applies. The delivery-mirror sidebar gap, target live-key validation and a real VS Code setup trial were recorded follow-ups; a working SDK test is not proof of the operator's harness configuration.

Sources: an internal note.
