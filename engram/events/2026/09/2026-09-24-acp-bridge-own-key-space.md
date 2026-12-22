> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The ACP bridge mints its own session keys (#771)

Date: 2026-09-24. Lane `{smallfix}` of coordinator `{a80}`.

## What was wrong

`openclaw acp` (the bridge that lets an IDE drive Player One over ACP, `runtime/src/acp/translator.ts`) gave a new session with no `_meta.sessionKey`, no `--session` and no label the key `acp:<uuid>`. The gateway files a bare key under the default agent, so it became `agent:<default>:acp:<uuid>`: exactly the shape of Player One's own coding-harness child chats (`agents/acp-spawn.ts`, `auto-reply/reply/commands-acp/lifecycle.ts`). `isAuthorizedSessionAgent` hands every `acp:` key to `isAuthorizedAcpSession`, which accepts only an existing entry whose `acp` metadata the ACP runtime wrote. A bridge session never has that, so its first prompt was refused with `chat.send unavailable ACP session`, and `sessions.patch` (mode changes) and `sessions.reset` would have been refused the same way. The UI also reads any `:acp:` key as a harness child (`ui/src/lib/agent-detail-policy.ts`, `ui/src/monitors/hooks.ts`).

## The fix

The bridge's fallback is `acp-bridge:<uuid>` (stored as `agent:<default>:acp-bridge:<uuid>`). The ACP authority gate is unchanged: a harness-shaped key with no ACP runtime behind it is still refused, and a test pins that side too.

## Deliberately not changed

`loadSession` still falls back to the raw ACP session id. `unstable_listSessions` returns the gateway key as each session's id, so list then load round-trips by design; resuming a new session by its bare uuid after a bridge restart never worked and is not what the protocol flow does.

## Verification recipe

From `runtime/`: `npx vitest run --config vitest.gateway.config.ts src/gateway/server.chat.gateway-server-chat-b.test.ts -t "#771"`. The first case runs the real `AcpGatewayAgent` against the real test gateway over its socket; with the old literal it fails with `"error": "chat.send unavailable ACP session"`.

## Current retrieval

- an internal note
