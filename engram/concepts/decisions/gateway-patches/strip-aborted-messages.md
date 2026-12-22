# strip-aborted-messages

- **Source**: `src/agents/pi-embedded-runner/google.ts`
- **Was**: `gateway-strip-aborted-messages.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Strips the gateway's `openclawAbort` duplicate messages from the LLM context. These are safety-net copies of partial responses that the abort handler persists; the runner's own flush (without `openclawAbort`) is the primary copy.

Works together with the abort-notice patch in `chat.ts`, which injects a separate `[Response interrupted by user]` message into the transcript after every abort. That notice survives this filter and tells the LLM (and the UI) what happened.

## Why

When the user stops a running agent, two things happen:

1. The Pi runner flushes its partial text as a normal assistant message (no `openclawAbort`)
2. The gateway's abort handler writes a duplicate with `openclawAbort` metadata as a safety net

Without this patch, the LLM sees both copies and may try to resume the aborted work. The filter removes the duplicate; the abort notice provides context.

## What it patches

`src/agents/pi-embedded-runner/google.ts` -- the `sanitizeSessionHistory` function. Filters out messages with `openclawAbort` set before passing to the LLM.

## Related: abort-notice injection

`src/gateway/server-methods/chat.ts` -- both abort paths (`performChatAbort` and the `chat.abort` RPC handler) now call `persistAbortNotice()` after `persistAbortedPartials()`. This writes `[Response interrupted by user]` with idempotency key `${runId}:abort-notice`. The UI renders this as an orange "Response interrupted" badge.

## Remove when

Upstream openclaw filters `openclawAbort` messages in `sanitizeSessionHistory` and injects abort notices natively. Check: `grep openclawAbort runtime/src/agents/pi-embedded-runner/google.ts`.
