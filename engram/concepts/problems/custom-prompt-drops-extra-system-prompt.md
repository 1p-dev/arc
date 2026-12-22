---
created: 2026-04-18
updated: 2026-04-18
---

# Custom prompt mode drops client extraSystemPrompt

When `promptConfig.basePrompt.mode === "custom"`, the plugin's
`before_prompt_build` hook returns `{ systemPrompt: buildSystemPrompt(...) }`.
That return owns the full system prompt for the LLM call. Client-sent
`extraSystemPrompt` on the `agent` RPC payload is not available to the hook and
is dropped by Player One's prompt composition path.

## Symptom

UI pane riders looked correct client-side but never reached the model. Forge
state such as "the operator is looking at Corin" was present in the outbound
RPC payload but absent from Anthropic payload logs. The same pattern means
Flowdown pane context injected through `transformUserMessage` stopped reaching
the LLM after custom mode became the default.

## Verification

Logging showed the hook receives only:

- `eventKeys = prompt,messages`
- `ctxKeys = agentId,sessionKey,sessionId,workspaceDir,messageProvider,trigger,channelId`

No `extraSystemPrompt` exists on `event` or `ctx`.

## Fix pattern

For any UI pane that needs live state in the LLM prompt:

1. UI publishes state via a dedicated gateway RPC when state changes.
2. Plugin stores state in a module-level `Map<sessionKey, State>`.
3. The system prompt builder reads that map and embeds the rider itself.

Forge uses this with `forge.session.state` and `forgeSessionStates`. The same
pattern should replace any remaining Flowdown or artifact context injection
that relies on client `extraSystemPrompt` while custom mode is active.

## Diagnostic recipe

1. Confirm the client sends `extraSystemPrompt` in the `agent` RPC payload.
2. Inspect the actual provider payload log for unique rider text.
3. If missing and custom mode is active, move the state to a server-side store
   read by `buildSystemPrompt`.

## History

- 2026-04-18: Root cause found during Forge rider debugging; server-side live
  state store implemented for Forge.
