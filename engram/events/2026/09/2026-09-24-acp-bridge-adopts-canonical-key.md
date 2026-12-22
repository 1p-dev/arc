> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# ACP bridge: a first prompt without `--session` was never answered (#771 follow-up)

Lane `{acp}` for `{a80}`, 2026-09-24. Branch `lane/acp-bridge-0924`.

## Symptom

After `fd909e273` moved the bridge's fallback key to `acp-bridge:<uuid>`, `chat.send` accepted a first prompt from `1p acp` with no `--session`, the agent replied, but the ACP client never received the reply or a stop reason (still pending after 240 s on dev-host). A full `--session agent:<id>:<key>` worked.

## Cause (confirmed by a failing test against the real test gateway)

- `chat.send` canonicalises the key it is given (`loadSessionEntry(raw).canonicalKey`, `runtime/src/gateway/session-utils.lookup.ts resolveSessionStoreKey`): `acp-bridge:<uuid>` becomes `agent:<default>:acp-bridge:<uuid>`, `main` becomes `agent:<default>:main`. The reply pipeline gets the canonical key as `ctx.SessionKey`, the runner registers the run context with it, and every `chat` delta/final and `agent` tool frame of an agent run carries it (`runtime/src/gateway/server-chat.ts`).
- The frames `chat.send` sends itself carry the key it was GIVEN: the final of a reply with no agent run (commands, `/btw`), `broadcastChatError`, steer states. And `chat.abort` compares its key with the one `chat.send` stored, raw to raw ("runId does not match sessionKey").
- The bridge filed its pending prompt under the bare key and `findPendingBySessionKey` (`runtime/src/acp/translator.ts`) compared exactly, so an agent run's frames never matched. A command's final did match, which is why the earlier #771 test, whose mocked reply had no agent run, never saw the hang.
- Test harness trap: `server.chat.gateway-server-chat-b.test.ts` booted the MINIMAL test gateway, which skips the agent event listener, so a run's `emitAgentEvent` frames never became chat events at all. The bridge cases need `installGatewayTestHooks({ minimalGateway: false })`.

## Fix

- The `chat.send` started answer names the canonical key (`sessionKey`), as the remote-agent branch and the harness door already did.
- The bridge adopts it onto the session and the pending prompt. A pending prompt matches frames on the adopted key and on the key its `chat.send` named (chat.send's own frames echo that one), and `cancel` addresses `chat.abort` with the key the run was started with.
- Ordering: `ws` 8.21 emits every frame of one read synchronously and `GatewayClient` delivers events at once but settles an answer on the next microtask, so a run's first frames can be handled before the answer. A frame that names this bridge's own run id but a key the prompt does not know yet waits for that answer, then is matched again (`findPendingOnceAnswered`).

## Rejected

- Canonicalising in the bridge from the hello snapshot's `sessionDefaults`: a bridge spawned by `1p acp client` connects with a local runtime capability, whose hello snapshot deliberately carries no `sessionDefaults` (`buildLocalRuntimeSnapshot`, pinned in `server.local-runtime-capability.test.ts`), so the built-in client's default path would still hang.
- `sessions.resolve`: answers only for a row that exists; a first prompt's row does not.
- Making `chat.send`'s own frames carry the canonical key: many gateway tests send `main` and read frames by it; a wider change than this defect needs.

## `1p acp --no-prefix-cwd`

Commander 14 files `--no-prefix-cwd` as `prefixCwd` (never `noPrefixCwd`), and a default passed to a `--no-` option becomes the positive option's default. `acp-cli.ts` read `!opts.noPrefixCwd` (always true) and passed `false` as the default. Fixed to read `opts.prefixCwd` with no default; a CLI test builds the real bridge from the options the command line produces and checks the `chat.send` message.

## Current retrieval

- an internal note
