# agent-model-directive

- **Source**: `src/commands/agent.ts`
- **Was**: `gateway-agent-model-directive.mjs`
- **Status**: Active -- source-level patch in an earlier fork

## What

Adds `/model` directive parsing to the agent RPC path (`agentCommandInternal`).

## Why

Player One has two inbound message paths: the auto-reply path (channel messages) and the agent RPC path (gateway WebSocket, used by the UI). The auto-reply path parses `/model` directives via `parseInlineDirectives()`, but the agent RPC path does not. When the UI model selector sends `/model openai-codex/gpt-5.3-codex`, it arrives as literal text -- the session's `providerOverride`/`modelOverride` are never set.

## What it patches

`src/commands/agent.ts` (the file containing `agentCommandInternal`):

1. Message extraction -- calls `extractModelDirective()` on the incoming message and strips the directive
2. Model override persistence -- calls `resolveModelRefFromString()` + `applyModelOverrideToSessionEntry()` after `applyVerboseOverride`
3. Directive-only short-circuit -- when the cleaned message is empty (user sent just `/model x/y` with no other text), persist the override and return immediately with an empty payload instead of running an LLM turn. Without this, the freshly-switched model receives the raw `/model ...` string as a user prompt on a cold cache, costing a full bootstrap + reply for no user value. Why this matters: the UI's model picker sends `/model provider/id` as a standalone message via `ChatModelContext.selectModel()`, so every model switch hit the LLM before this guard.

## Idempotent

Yes. Checks for sentinel comment.

## Source-level patch

`openclaw-agent-model-directive.patch` (for upstream reference).

## Remove when

Upstream openclaw adds `extractModelDirective` to `src/commands/agent.ts` AND implements the directive-only short-circuit. Check: `grep -n isDirectiveOnly runtime/src/commands/agent.ts`.
