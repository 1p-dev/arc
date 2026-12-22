# Arc's own ACP client replaces acpx (21 November 2026)

Lane B of the harness agents round (plan `harness-agents` in an internal plan; Frank: replace acpx in one go). Every coding harness session now runs on a long-lived ACP client in core, `runtime/src/acp/harness-client/`, registered at boot as the ACP backend `arc` (`backend.ts`, called in `gateway/server.impl.ts` before the restart recovery). The acpx extension, the acpx CLI, its queue owner, the MCP proxy and `oc_acpx_setup` are deleted; `harness_setup` replaces the setup tool and `oc_acp_test` runs one turn on the client.

## What it does

- Process model, from lane F's probes on dev.example.com: Claude Code's adapter (`claude-agent-acp` 0.109.0, pinned in `canon/harnesses/claude.ts`) serves many sessions from one process per pool key (harness, route, settings home, machine, reach); each session's environment travels in `_meta.claudeCode.options.env`, its hand-over in the spec `systemPrompt` field (mode append), read-only as `_meta.claudeCode.options.disallowedTools`. Codex, Kimi Code, OpenCode and Pi read their key and instructions once per process, so each session gets an adapter process of its own; Codex's hand-over is `developer_instructions` in that process's `CODEX_CONFIG` (`delivery.ts`).
- Sessions stay open between turns. Before each turn the session reopens when its adapter went or its facts changed (a key file written, an endpoint key made again): on a shared adapter by `session/resume` with the new parameters (claude-agent-acp rebuilds only that session's Query when its fingerprint changes), otherwise on a new process. Mode and options are set again after any reopen, since Codex loads back on its defaults.
- A stop sends `session/cancel` for that session, then ends what that session runs once the turn answers or after 5 s: its own process, or `session/close` plus the processes that carry its tag (`PLAYER_ONE_HARNESS_SESSION`, a hash of the session key, found under the adapter through `/proc/<pid>/environ`, `session-processes.ts`). A sibling session in the same adapter is never touched; acpx ended the whole tree.
- Approval prompts are answered with the allow-once option only (`permissions.ts`): Codex's always-allow is an exec-policy amendment written into its home's `rules/default.rules`, shared by every later session. A read-only session refuses `edit`, `delete`, `move`, `execute` and `switch_mode`, because neither Claude Code's `plan` nor Codex's `read-only` holds a write back under approve-all.
- Arc's MCP is the stdio bridge (`harness-mcp-bridge.mjs`, copied into `dist/` by `scripts/copy-harness-client-launch-files.ts`) reading the session's `eh_` credential from a Unix socket the gateway serves per session (`mcp-credential-socket.ts`, a 0700 `p1mcp-` temp dir, removed without recursion). On a 401 the bridge asks the socket again, since a long-lived session outlives one credential.
- Handles: `arc:v1:`; an `acpx:v1:` handle decodes the same, and the registry reads the backend id `acpx` as `arc` (`acp/runtime/registry.ts`), so old chats resume by their stored ACP session id and old configs need no change. `acpx` is in `LEGACY_REMOVED_PLUGIN_IDS`, so a stale `plugins.entries.acpx` only warns.
- The hand-over (lane C's `buildHarnessHandOver`) is read by the manager at every start (`manager.hand-over.ts`) and given at the first start: in the system prompt where the backend delivers one (`AcpRuntime.deliversSystemPrompt`), else at the head of the first prompt. Claude Code and Codex keep the first start's prompt through a resume (lane F), so the meta keeps `handOverHash`, and a resume whose hand-over changed leads its next turn with it (`handOverPending`). A session whose agent is no harness agent keeps the older first-prompt brief.
- A login-switch resend closes and reopens the session, so the harness's new process reads the new login (a process used to start per prompt).

## Gotchas found on the way

- `@agentclientprotocol/sdk`'s client app (1.9.0) parses every `session/update` with its schema in a built-in router (`SessionUpdateRouter.handleMessage`) before any handler, and an update it refuses is only printed with `console.error`. Claude Code's adapter is on SDK 2.8.0, so a moved field would silently drop a turn's text. The client uses its own JSON-RPC peer (`rpc-peer.ts`) over the SDK's `ndJsonStream` and reads fields leniently (`events.ts`).
- SDK 1.9.0 is the last 1.x; 2.x removes `AgentSideConnection`, which `src/acp/server.ts` (the `player-one acp` bridge) uses.
- Claude Code's initial mode `auto` refuses tools behind a custom endpoint address (lane F), so the definition's `acp.defaultMode` (`default`) is set on every new session.
- A stand-in adapter's behaviour words must not be ordinary words: "changed" contains "hang". The fake adapter (`test-fixtures/fake-acp-agent.mjs`) takes `#hang`, `#crash` and the like.

## Verification

Runner checks are in the round's LOG (lane B). The live test `src/acp/harness-client/claude-adapter.live.test.ts` runs the real claude-agent-acp through npx against a local Anthropic stand-in: `PLAYER_ONE_LIVE_TEST=1 pnpm vitest run --config vitest.live.config.ts src/acp/harness-client/claude-adapter.live.test.ts` (about 22 s once the adapter is in the npx cache).

## Left

- MCP over ACP (`{ type: "acp" }`, relayed as `mcp/message`) for a harness on another machine (lane E's transport): not built; Claude's adapter takes it, the others refuse it.
- Lane D's per-agent MCP servers join through `LiveSessionDeps.arcMcpServers`; `HARNESS_TURN_ENDS_BRIEF` (D's file) still says the process ends with each turn.
- The manager's acpx-exit tolerance (`isRecoverableAcpxExitMessage` and the code around it) matches only acpx's wording and is inert now; it goes with its tests.
- A Vault-binding harness (Gemini CLI) is refused by `harness_setup` until Arc's endpoint serves its wire; acpx's `player-one-vault use` launcher path is gone.
