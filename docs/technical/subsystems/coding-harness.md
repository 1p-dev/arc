# Coding harness

This page explains the coding-agent half of [Build with it](https://docs.1p.dev/can-do/build-with-it/).

Player One runs code work in one of two places. An ordinary agent turn runs in process on the embedded Pi runtime. A specialised external coding CLI runs as its own operating-system process, spoken to over the Agent Client Protocol (ACP). The word harness covers the second: a coding agent Player One drives rather than one it is.

## The default runner is embedded

Every agent turn, coding or not, executes inside the runtime through `runEmbeddedPiAgent` in `runtime/src/agents/pi-embedded-runner/`. The runner is built on the `@earendil-works` Pi packages, pinned at 0.82.0 in `runtime/package.json` and held to an exact patch through `pnpm.patchedDependencies`. Pi is a coding agent used as the general agent runtime, in a reduced and modified form: Player One keeps Pi's agent loop and tools and supplies its own model routing, failover, retry budget, compaction, tool policy and session storage, with the overlapping parts of Pi patched out. That is why an inline coding request needs no harness: the runner already has file tools, shell access, session history, compaction and the sandbox.

That runner is the baseline a harness has to beat. The `coding-router` skill draws the line at bounded against open-ended: a single file, a failing test or a compile break stays inline, while multi-file features and large refactors are put to the user as a choice with a named harness offered. The `claudeish`, `codexish` and `geminish` skills map each harness's working method onto Player One's own tools, so the inline runner can borrow the discipline without the process.

## The ACP abstraction

An external harness is reached through one interface, `AcpRuntime` in `runtime/src/acp/runtime/types.ts`: `ensureSession`, `runTurn` (an async iterable of text, tool, status, done and error events), `cancel` and `close`, plus optional `getCapabilities`, `getStatus`, `setMode`, `setConfigOption` and `doctor`. Backends register by id in `runtime/src/acp/runtime/registry.ts`, and `acp.backend` names the one to use.

One backend ships: the `acpx` plugin under `runtime/extensions/acpx/`, which drives the `acpx` CLI. The runtime owns a plugin-local copy pinned to an exact version (`ACPX_PINNED_VERSION`, 0.12.1 at this commit) rather than trusting whatever `acpx` is on the path. A session is created with `acpx sessions ensure` and a turn becomes `acpx prompt --session <key> --file -` with JSON output.

## Which harnesses are supported

The built-in list is `ACPX_BUILTIN_HARNESSES` in `runtime/extensions/acpx/src/runtime-internals/harness-auth.ts`, and the same file carries each one's authentication mode. `sessions_spawn` takes the harness as `agentId`, using those ids.

| Harness | Authentication mode | What it means in practice |
|---|---|---|
| Claude Code | `canonical-oauth` | The connected provider account's login is projected into the harness's own credential file |
| Codex | `canonical-oauth` | The same, from the `openai-codex:default` account, into `~/.codex/auth.json` |
| Gemini CLI | `vault-binding` | An approved vault binding for the `google` API key, injected into the harness process only |
| Kimi Code CLI | `native-login` | The gateway writes a proxy config into `~/.kimi-code/config.toml`; otherwise the harness's own native login |
| OpenCode | `native-login` | The harness's own native login, for whichever provider the user gives it |
| Pi | `native-login` | The same, and it has no managed setup entry |

Five of these have a managed setup profile in `runtime/src/agents/tools/acpx-setup.ts`, which names the npm package to install and the account to connect. A credential is never copied between harnesses, and for an isolated-home login `oc_acp_test` is the only authoritative check of its state.

## Setting one up

Setup is on demand and agent-first: nothing is installed or enabled until someone asks the assistant, which loads the matching setup skill (the Claude Code one, `codex-setup`, `gemini-setup`, `kimi-setup`, `opencode-setup`) and runs the same tools an operator would.

1. The assistant installs the CLI with a sudo-free global npm install into the configured tools directory, which survives restarts and image rolls.
2. `oc_acpx_setup({ agent })` writes `plugins.allow`, `plugins.entries.acpx` and the `acp` block (`enabled`, `backend`, `dispatch.enabled`) through the sanctioned config writer: schema validation, lock, dated backup, atomic write. Hand-editing the config file is never the path.
3. The first enable is a restart-required change, which the runtime schedules itself and defers while runs are in flight, up to five minutes. `backendRegistered` in the result says whether a spawn can be served right now; until it is true, spawns fail with "ACP runtime backend is not configured". A manual restart is on Admin > Runtime (`/admin/gateway`).
4. `oc_acp_test({ agent })` runs one bounded, read-only turn with the same principal, credential and model resolution as a real session.

Two steps stay with the person: connecting the account on Admin > Accounts (`/admin/accounts`) or adding the API key a vault binding points at, and completing a native login for an isolated-home harness. The setup skills ask permission before wiring any account into a coding harness, even one already connected for models.

## A session, from spawn to close

1. A call to `sessions_spawn` with `runtime: "acp"` and an `agentId`. The tool sits in the `coding-harness` toolset and is loaded on demand, not carried by every agent. A manager starts a harness as its worker with `teammate` start, naming `harness` and `cwd`, which is the same spawn as a persistent chat under it, never bound to its channel ([Arc](arc.md#positions-and-the-hand-over)).
2. Policy is checked first (`runtime/src/acp/policy.ts`): `acp.enabled`, `acp.dispatch.enabled` and the `acp.allowedAgents` allow list.
3. The working directory is validated and created before any session state exists. Without an explicit `cwd`, the acpx plugin's own `cwd` applies, falling back to the agent's workspace directory.
4. A child session key `agent:<agentId>:acp:<uuid>` is minted, recorded against the spawner with `spawnedBy`, and given the parent's project so it appears beside it across project-scoped surfaces.
5. With `thread: true` the session is bound to a conversation: on web chat a linked child chat, on a channel that supports threads a real bound thread. `mode: "session"` keeps the harness alive for follow-up; `mode: "run"` is one-shot.
6. acpx ensures the named session, or replays an existing harness session when `resumeSessionId` is given, the model control is injected, and the turn streams back. On a fresh session (not a resume), the host's rules lead the first prompt sent to the harness: a fixed line, then `nano-guard` (an operator package's replacement where one is installed) and each package's `forceLoad.add` skills, read from the packages and the bundle only; it is not shown in the chat, and later turns are not sent it again (a oneshot session's turns each start a fresh harness session, so each carries it). A harness session acpx replaces by itself without an error, one that existed before a package was installed, and a resumed session started elsewhere run without it (open question 2 of [the install-extensions plan](https://github.com/example-org/private-repo/blob/main/1p/plans/install-extensions/PLAN.md)). `acp.stream.*` governs coalescing, chunk size, output caps, per-tag visibility and whether delivery is `live` or `final_only`.
7. The final assistant message is relayed to the parent chat through the durable session-input route, so a spawn reports back even when progress streaming is off. While it works, a Claude Code or Codex session can also report, or ask its starter something, with `manager_respond` on Player One's own MCP, which it is connected to automatically with a credential bound to that session ([Player One MCP](player-one-mcp.md#a-harness-session-player-one-started)). A session with a starter is told on its first prompt that the starter is its manager, and every message from that session reaches the harness tagged `[From your manager "<label>", who started you and directs this work. Not the operator.]`: its first task, which the spawn sends with the starter's `inter_session` provenance (so the chat draws it as the starter's card, not the operator's bubble), its team-chat sends, and anything else whose provenance names the starter. A message from any other session keeps the teammate tag (`runtime/src/acp/harness-manager.ts`). It journals and takes locks itself, with `journal` and `lock` on the same MCP, and waits for a busy lock like any worker: a lock's grant or time-out, a timer, and any other typed system entry reach it as its prompt, tagged as Player One's notice ([System notices](player-one-mcp.md#a-harness-session-player-one-started)).
8. A session above it stops it with `oc_subagents` kill, as it stops any session below: the running turn is cut (`AcpSessionManager.cancelTurnForStop`), the harness keeps its session, and a halt marks it halted until its manager's next message.
9. `/acp` in chat covers the rest of the lifecycle: `spawn`, `steer`, `cancel`, `close`, `status`, `model`, `permissions`, `cwd`, `timeout`, `doctor`, `sessions`. The mutating actions require the `operator.admin` scope.

## What the chat shows, and how a harness is spoken to

**Live steps and thinking.** A harness turn streams into the chat as it runs (`runtime/src/commands/acp-turn-transcript.ts`, used by the `agent` RPC's ACP branch). The user message is written when the turn takes the session. The harness's thinking streams on the `thinking` agent-event stream and is written as the assistant message's thinking part, which the chat's thinking panel reads. Each tool call ends the message so far and streams on the `tool` stream; a finished call is written as a tool call row with its result beside it. A harness reports a tool by title and kind, so the row is named `harness_<kind>` with the title and kind as its arguments. Before this, the whole turn was written at once when it ended, with no tool calls or thinking. The `chat.send` path (`dispatch-acp.ts`) has no transcript writer; the web UI sends through `agent`.

**Cancel and send.** A new prompt to a session whose turn is running cancels that turn and runs next in the same harness session (`AcpSessionManager.cancelTurnForNewPrompt`, `runtime/src/acp/control-plane/manager.core.ts`). Every path into a harness turn reaches `runTurn`, so the operator, a teammate and a manager all get it, for every harness. Not cancelled: a steer, a caller already aborted, and a one-shot session's task, since a one-shot session does not resume and a cancel would lose its context. A turn cut short this way sends its sender nothing, because the message that replaced it gets its own reply.

**Chats in the list.** A harness chat the operator can type into is a chat: an ACP key whose row records `harnessMode` `persistent` derives the kind `chat` at any depth (`deriveChatKind` in `runtime/src/sessions/session-kind.ts`), so the default Lead view lists it under the agent that started it, with a small badge naming the harness ("Claude Code", "Codex"). A one-shot spawn (`mode: "run"`) takes no typing and stays a helper, listed in the Helpers view. Its lineage is unchanged: it is still a depth-1 helper in its starter's team, so the team strip also holds it. The mode is the `session_index.harnessMode` column, written by the ACP manager when the session's meta first changes; a closed harness chat keeps its mode and stays in the list, read-only.

**Replies are team-chat messages.** A harness cannot call `teammate` send, so when a teammate's team-chat message reaches it, its answer is delivered for it (`deliverHarnessTeamChatReply`, `runtime/src/agents/team-chat/harness-reply.ts`): a user-role message from the harness session into the sender's chat, in the same thread, with `replyTo` the incoming message and the chain one hop on. It counts toward the team chat's loop limit as any teammate message does; past the limit the sender is told by an `acp-progress` entry that the answer stays in the harness's own chat. A failed turn, a turn that wrote no answer and a reply that could not be delivered stay `acp-progress` entries, because there the runtime is speaking. The reply carries the origin of the message that started the turn, and none when there was none, which reads as outside.

## Permissions, isolation and models

The harness process is not sandboxed: it runs as the gateway user (the node user on a tenant) in the working directory it was asked to work in, and reads that user's own on-disk logins (`~/.claude`, `~/.codex`, durable through the state-dir links). Every ACP entry point projects the canonical account into that login before a spawn (`provisionCliFromCanonical`), so the bounded diagnostic and a real session see the same credential. Codex defaults to its no-inner-sandbox adapter mode on Linux, because bubblewrap cannot acquire namespaces inside a tenant container. The per-harness, per-directory Linux principals and per-session Codex homes were removed under the single-user model (operator ruling 2026-09-07).

The harness is allowed to work. The acpx permission mode defaults to `approve-all`, mapped to acpx's own flags by `buildPermissionArgs`, with `approve-reads` and `deny-all` as the alternatives and a separate `nonInteractivePermissions` policy of `deny` or `fail`. A denial in a work session points at an explicitly configured `permissionMode`, not at authentication. An ACP process that calls back into the runtime gets a loopback-only capability limited to seven methods and five minutes, bound to the gateway's own uid.

A harness runs on its own provider's models and bypasses Player One's dispatch for its own turns, so the model is resolved beforehand and injected as an acpx config option. `resolveHarnessModel` in `runtime/src/agents/harness-model.ts` takes an operator routing rule on the scope `harness:<name>` first (set on Admin > Agent Models: Advanced Routing, `/admin/models/routing`), then, for subscription-billed harnesses only, the catalogue's recommended coding model for that harness's own provider. A per-token harness gets no silent default. `harnessModelIdFor` maps the result into the CLI's own namespace, and a rejected id falls back to the harness default rather than killing the turn. `taskType` is deliberately not honoured for `runtime="acp"`.

## Running a CLI directly

Outside ACP, an agent can run any CLI in its workspace through the `cli_mirror` tool, which streams the output into the chat as it is produced; the Claude Code and Codex setup skills use it for a one-off `claude --print` or `codex exec` run. That boundary runs the command under the agent's isolated identity, points `OPENAI_BASE_URL` at the loopback endpoint, hands it a short-lived capability token as `OPENAI_API_KEY` scoped to chat completions alone, and strips the runtime's own token from the child environment, so an OpenAI-compatible CLI can use the installation's own providers and its calls appear in the installation's usage. The model `openai/proxy` is the pass-through model of the LLM endpoint: it forwards the caller's tool definitions to the model and returns the tool calls unexecuted, for a CLI that runs its own tool loop.

## The other direction, and the limits

Player One can also be the ACP agent. The `acp` CLI subcommand (`runtime/src/cli/acp-cli.ts`) bridges stdio to a running installation so an IDE can drive a session, mapping each ACP session to a session key and defaulting to an isolated `acp-bridge:<uuid>` one, kept out of the `agent:<agentId>:acp:<uuid>` key space of harness child chats. Its compatibility matrix is in `runtime/docs.acp.md`: `loadSession` replays user and assistant text but not tool or system history, per-session `mcpServers` requests are rejected rather than ignored, client filesystem and terminal methods are not called, plan and thought updates are not emitted, and usage is approximate and carries no cost.

Three limits matter on the outbound path. Attachments are not supported for `runtime="acp"`. The per-session control surface is exactly three calls, `session/set_mode`, `session/set_config_option` and `session/status`, so a harness's own tools cannot be changed from Player One mid-session; the one injection point is the session's MCP list, which the MCP proxy fills at bootstrap with the servers named in the acpx plugin config and, for Claude Code and Codex, Player One's own server, a stdio bridge that holds the session's credential where the harness never sees it. Retry is narrow by design: acpx installation retries at boot on a ladder of 10, 30, 60, 120 and 300 seconds, whereas a failed turn is surfaced with acpx's own `retryable` flag rather than repeated, so an authentication error is account state to fix rather than a call to make again. The one exception is a Claude Code usage limit (`runtime/src/agents/harness-login/`): one switch per login confirms the limit on the account's usage meter, rests the account with chat failover's usage cooldown, and projects the next connected Anthropic account in the routing order, pinned so the login does not switch back mid-run; each failed turn is then sent again, about 1 to 2 seconds apart, or stops naming the accounts that are out when none is left. The meter decides: a window that is maxed rests the account until its reset, room shown means no switch and the turn's own error stands, and with no readable meter the limit's own wording stands alone. Only the session, weekly and usage limits are read; a limit on one model (Opus, say) is not, since the account still serves other models. The operator gets one quiet bell notice per switch ("Claude Code reached the usage limit on D3 and moved to D2."), and each chat that started a harness session gets that line once as a passive system note. The choice is held in memory only, so a restart projects by the routing order again.

## Related

- [Workspaces and cloud sync](workspaces.md)
- [Sandboxed agents](sandbox.md)
- [Models, providers and routing](models.md)
- [Vault](vault.md)
- [Tools and tool policy](../runtime/tools.md)
- [Skills mechanism](../runtime/skills.md)
- [Plugin SDK and extensions](../runtime/plugins-and-extensions.md)
- [Sessions and chat history](../runtime/sessions.md)
- [The LLM endpoint](../reference/llm-endpoint.md)
- Customer page: [Build with it](https://docs.1p.dev/can-do/build-with-it/)
