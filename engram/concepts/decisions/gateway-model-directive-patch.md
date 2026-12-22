---
created: 2026-03-06
updated: 2026-03-16
---

# Gateway Patch: /model Directive on Agent RPC Path

Runtime patch that enables `/model provider/model-id` directives sent via the gateway WebSocket (agent RPC path) to persist as session model overrides, matching the behaviour already present on the auto-reply path.

## Problem

Player One has two inbound message paths:

| Path | Entry point | /model support |
|------|-------------|----------------|
| **Auto-reply** (WhatsApp, Telegram) | `parseInlineDirectives()` > `extractModelDirective()` | Yes |
| **Agent RPC** (gateway WebSocket, UI) | `agentCommandFromIngress` > `agentCommandInternal` | No -- literal text passed through |

The UI model selector sends `/model anthropic/claude-sonnet-4-20250514` via the agent RPC path. Without this patch, the directive arrives as literal text and the session's `providerOverride`/`modelOverride` are never set.

## Solution

**Runtime dist patch** (`engram/concepts/decisions/gateway-patches/gateway-agent-model-directive.mjs`):

- **Patch 1 (message extraction):** Calls `extractModelDirective()` on raw message in `agentCommandInternal`, strips the `/model` prefix from the text sent to the LLM
- **Patch 2 (model override persistence):** Calls `resolveModelRefFromString()` + `applyModelOverrideToSessionEntry()` after `applyVerboseOverride`

**Source-level reference:** `engram/concepts/decisions/gateway-patches/openclaw-agent-model-directive.patch` for upstream.

## Key technical details

- In v2026.3.8: `extractModelDirective` and `resolveModelRefFromString` are compiled into the bundle
- In v2026.3.13: `agentCommandInternal` moved from `reply-*.js` to `agent-*.js`; `extractModelDirective` and `resolveModelRefFromString` no longer available in the agent chunk. Patch now inlines `_extractModelDirective` and uses `normalizeModelRef` instead
- `resolveModelRefFromString` returns `{ ref: { provider, model } }` for `provider/model` format strings
- Session entries stored at `~/.openclaw/agents/<agentId>/sessions/sessions.json`
- Gateway restart: must `openclaw gateway stop` or kill the old PID first -- `systemctl --user restart` can fail silently if old process holds the port

## E2E tests

`tests/smoke/model-directive.test.ts` -- two tests:
1. Persist: sends `/model` via WebSocket, reads session entry via SSH, asserts overrides set
2. Strip: sends `/model` + follow-up, verifies LLM sees clean text

## When to remove

Check on each Player One version bump:
```
grep extractModelDirective runtime/src/commands/agent.ts
```
If `extractModelDirective` is called in `agentCommandInternal`, the patch is no longer needed.

## Post-upgrade bugs (v2026.3.13, fixed 2026-03-16)

Three bugs found and fixed in commit d8e3f95:

### Bug 1: Wrong patch target (Patch 1b)

The `returnOld` pattern `\t\t\tbody,\n` (3 tabs) matched `body,` inside `persistAcpTurnTranscript` (deeply nested) instead of the intended `prepareAgentCommandExecution` return object (2 tabs). **Fix:** anchored the pattern on `\treturn {\n\t\tbody,\n` to match the correct site.

**Lesson:** when matching dist code patterns, always check for multiple potential matches at different nesting levels. Use surrounding context (like `return {`) to anchor patterns.

### Bug 2: Wrong `normalizeModelRef` arity

The exported `normalizeModelRef` in the agent chunk takes TWO args `(provider, model)`. The patch was calling it with a single combined `provider/model` string, causing `model: undefined` and a `Cannot read properties of undefined (reading 'trim')` crash.

**Lesson:** there are THREE `normalizeModelRef` variants in the bundle:
- `normalizeModelRef$2(rawModel, fallbackProvider, parseEmbedded)` -- full version
- `normalizeModelRef$1(raw)` -- single-arg parse
- `normalizeModelRef(provider, model)` -- the one exported to agent chunks, TWO args

**Fix:** split the `provider/model` string into parts before calling.

### Bug 3: Timestamp-only cleaned text

The UI prepends a timestamp bracket `[Mon 2026-03-16 11:27 GMT+1]` to
`opts.message` before it reaches the gateway. After extracting `/model`, the
cleaned text was just the timestamp, which the LLM treated as a heartbeat ping
and responded with the heartbeat ack literal.

**Fix:** strip trailing timestamp-only brackets from cleaned text, falling back to a "Confirm the model change" prompt.

**Lesson:** the UI prepends `[Day YYYY-MM-DD HH:MM TZ]` timestamps to messages before they hit the gateway agent RPC. Any directive extraction must account for this.

## History

- 2026-03-06: Initial implementation -- runtime dist patch + E2E tests
- 2026-03-15: Updated for v2026.3.13 dist layout changes (agent-*.js target, inlined extractModelDirective, normalizeModelRef)
- 2026-03-16: Fixed three post-upgrade bugs (wrong patch target, normalizeModelRef arity, timestamp-only cleaned text) -- commit d8e3f95
