# agent-session-overrides

- **Source**: `src/gateway/protocol/schema/agent.ts`, `src/gateway/server-methods/agent.ts`
- **Status**: Active -- source-level patch in an earlier fork
- **Issue/areas**: new-chat "start in this mode" (model / effort / fast) without a `/model` command turn

## What

Adds an optional `sessionOverrides` key/value bag to the `agent` RPC. When the
call resolves/creates its session entry, recognised keys in the bag are applied
to that entry through the **same** validated applier `sessions.patch` uses
(`applySessionsPatchToStore`). So a brand-new chat is born already in the chosen
mode and the first turn -- and every later turn -- runs that way.

Recognised keys (validated, mirror the sessions-patch override set):
`model`, `thinkingLevel`, `fastMode`, `verboseLevel`, `reasoningLevel`,
`responseUsage`, `elevatedLevel`. The bag is open by design -- `fastMode` is
model-specific (a model that doesn't use it just ignores it), and adding a future
option is a one-key change here plus teaching `applySessionsPatchToStore` about it.

## Why

The chat composer's model picker, on a **new** chat (no session yet), used to fire
`/model` / `/think` / `/fast` as standalone chat commands the moment the user hit
Save -- before they had typed anything. That committed the session early, dropped a
`/model` command bubble into a not-yet-started chat, and (for `/model`) routed
through the directive handler.

The clean shape is: **a new chat is one `agent` call that carries the message plus
the picked options.** No second send, no inline `/model` text injection (which the
directive parser's `\s+`-collapse would flatten across a multi-line first message),
no command turns. The UI defers the picker selections and attaches them as
`sessionOverrides` on the first message; the gateway bakes them into the session
before the turn.

This reuses the one piece of code that already *is* "apply validated meta to a
session entry", at session-creation time, inside the existing chat-start path.

## What it patches

1. **`protocol/schema/agent.ts`** -- new `SessionOverridesSchema`
   (`additionalProperties: false`, so unknown keys are rejected at the protocol
   layer) referenced as `sessionOverrides: Type.Optional(...)` on
   `AgentParamsSchema`. `validateAgentParams` is `ajv.compile(AgentParamsSchema)`
   at runtime, so no codegen step is needed.

2. **`server-methods/agent.ts`** -- the `agent` handler:
   - parses `request.sessionOverrides` into a patch, **dropping `model`** when the
     caller lacks model-override authority (same `allowModelOverride` gate as the
     `model`/`provider` params -- owner/admin only; the operator control UI has
     `operator.admin`, the embedded webchat does not);
   - inside the existing `updateSessionStore` callback (now `async`), after merging
     `nextEntryPatch`, runs the bag through `applySessionsPatchToStore` against the
     same store/key, so model/effort/fast land on the (possibly brand-new) entry;
   - captures the applier's settings delta and announces it before dispatch, so a
     first text or recorded-audio turn receives the same keyed system events as
     `sessions.patch`;
   - on an invalid value, surfaces the applier's error and rejects the request
     before dispatch (nothing has been acked yet).

## Auth

`model` is owner/admin-gated (identical to the existing `model`/`provider` param
gate). All other keys apply for any caller. So the operator control UI sets model +
effort + fast; the embedded webchat sets effort + fast and its `model` key is
silently dropped -- consistent with how model overrides are gated today.

## UI counterpart

- `ui/src/contexts/ChatModelContext.tsx` -- `selectModel`/`selectEffort`/`selectFast`
  switch live on an existing session (still via `/model` etc., which keeps the
  context-window guard) but **defer** into a `SessionOverridesDraft` on a not-yet-
  started chat; `consumePendingSessionSettings()` drains it.
- `ui/src/components/assistant-ui/AgentRuntimeProvider.tsx` -- on the first message
  of a new chat (no `sessionKey` prop), drains the draft and passes it as
  `sessionOverrides`; marks the chat "started" so later picks switch live.
- `ui/src/hooks/useChatSync.ts` -- `SendMessageOptions.sessionOverrides` threaded
  into the `agent` RPC request.
- `ui/src/components/chat/ModelMenuPopover.tsx` -- Save calls the context selectors
  instead of firing slash commands through the send ref.

## Idempotent

N/A (source-level fork change, not a runtime patcher). Optional + additive: a call
without `sessionOverrides` behaves exactly as before.

## Build + deploy

Gateway change -- needs a fork build + deploy (see this README's "Building and
deploying"). Ship together with the UI change: until the gateway accepts the field,
`validateAgentParams` (`additionalProperties: false`) would reject a call carrying
`sessionOverrides`.

## Remove when

Upstream `agent` RPC gains a first-class "start session with overrides" path. If
upstream adds an `extensions`/`extras` bag to `AgentParamsSchema`, migrate the
field under it. On rebase: re-add `SessionOverridesSchema` + the field, and re-apply
the parse/gate/apply block in the handler's session-resolution branch (the
`updateSessionStore` callback must stay `async`).

## Account pool (2026-12-08, T-1208)

The bag also takes `poolId` (a pool id, or `null` for none) and `poolCoversChildren`, for the composer's pool chip on a chat that has not started. They are stored through `sessions.patch`'s own pool rules as `poolAssignedBy: "operator"`, and take an owner/admin connection, not `allowModelOverride`. `chat.appendMessage`'s own list of override keys does not include them. See an internal note.
