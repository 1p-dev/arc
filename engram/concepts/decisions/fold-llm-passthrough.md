---
created: 2026-03-07
updated: 2026-07-16
tags: [fold, gateway, llm, passthrough]
---

# Fold LLM via gateway passthrough

Fold uses the Player One gateway as its LLM backend via the `openai_compat` provider type. This avoids duplicating API keys across services.

## How it works

1. Fold sends requests to `http://gateway:18789/v1/chat/completions`
2. Model field `agent:passthrough` triggers gateway routing to the passthrough agent
3. Passthrough agent strips system prompt (sets to `"."`) and denies all tools
4. Gateway uses its configured default provider (no hardcoded fallback)
5. Gateway executes a single-turn LLM call and returns the response

Passthrough is infrastructure, not a teammate. It can answer a raw OpenAI-compatible prompt, but it has no ordinary system prompt, force-loaded skills, active tool floor, `task_complete`, teammate reply path or memory writer. Team-session authority rejects it. Agent rosters and coordinator selection blocks must therefore classify its reserved role honestly and must not advertise it as a dispatchable worker unless a distinct toolless spawn contract is implemented and accepted end to end. See an internal note.

## Configuration

Docker Compose env vars on the Fold service:
```
LLM_PROVIDER_PLAYER_ONE_TYPE=openai_compat
LLM_PROVIDER_PLAYER_ONE_BASE_URL=http://gateway:18789/v1
LLM_PROVIDER_PLAYER_ONE_MODEL=agent:passthrough
LLM_PROVIDER_PLAYER_ONE_API_KEY=${PLAYER_ONE_GATEWAY_TOKEN}
LLM_PROVIDER_PLAYER_ONE_PRIORITY=1
```

Gateway config requires:
```json
{ "gateway": { "http": { "endpoints": { "chatCompletions": { "enabled": true } } } } }
```

## Provider resolution

The passthrough agent uses the gateway's configured default provider. The `before_model_resolve` hook only overrides the provider when an explicit test session key is used (`agent:passthrough:test:<provider>/<model>`).

## Missing-model alert on implicit passthrough

Generic passthrough is infrastructure, not an ordinary model test. Fold indexing and other background services call the OpenAI-compatible chat endpoint without specifying a model. The operator decision is that if that implicit passthrough route exhausts its fallback chain because no model resolves, the operator must receive a critical in-app notification. Silence here would leave Fold indexing dead with no visible cause.

Alerting is deliberately narrow:

- Failures stay silent when the caller explicitly supplies a `model`, including an explicit `agent:passthrough` model. Only the omitted-or-blank implicit route alerts.
- Provider test sessions (`agent:passthrough:test:<provider>/<model>`) also stay silent.
- Only one copy of the alert may be pending at a time. Opening or dismissing it releases the pending key, so a later terminal failure raises a fresh alert if routing was not repaired in the meantime.

### Implementation

- The OpenAI-compatible ingress preserves whether `model` was omitted or blank. After `agentCommandFromIngress` rejects, it emits an aggregate `agent_end` event only when the request resolved to the passthrough agent and the terminal failure classifies as `model_not_found`.
- Attempt-level fallback events are unchanged. The aggregate event carries `terminal`, `failureReason`, and `implicitModel`, which prevents an early failed candidate from alerting when a later candidate in the fallback chain succeeds.
- The passthrough plugin hook turns that aggregate event into a critical Site Assist notification. The action opens Player One Support and sends a model-routing repair prompt immediately.
- `operator_requests` gains an optional `dedupeKey` and a partial unique index covering pending rows. `INSERT OR IGNORE` plus a lookup makes concurrent repeated failures share one pending request without sending duplicate channel notifications.
- Cancelling the request, including the automatic cancellation after its Site Assist action opens, releases the key. Site Assist has a narrowly scoped `forceSend` option so a returned alert can resend the same repair prompt without weakening ordinary prompt idempotence.

### Verification

- Gateway unit and OpenAI-compatible integration tests cover omitted versus explicit models and terminal event emission.
- Plugin tests cover alert filtering, pending-row deduplication, and re-arming after cancellation.
- UI tests cover opening Player One Support with the repair prompt, clearing the notification, and forced resend after a returned alert.
- Focused tests, gateway/plugin/UI type checks, the plugin SDK API baseline check, and targeted lint passed locally. The UI retains one pre-existing hook-dependency warning in `OperatorInbox`.

Routing changes must go through the routing RPC rather than direct database edits, and live checks must use the dedicated development test project.

### Live verification on dev-host

- Deployed commit `333131f6` to dev-host as `0.3.72-dev.202607132126.333131f6` and confirmed the gateway was healthy.
- The existing local test-device identity had been revoked. It was archived under `.local/`, replaced with a fresh identity and paired through the normal gateway approval path before using operator-scoped routing RPCs.
- Added a temporary first-match routing rule scoped to `agent=passthrough` and `surface=fold`, pointing only to unavailable model `xai/grok-4.5`.
- Sent an OpenAI-compatible request with no `model`. It exhausted the route and returned `model_not_found`, matching the real Fold failure path.
- An immediate read of the pending-alert row returned no result, so that first automated check was inconclusive. No notification row was inserted manually and the real path was left intact for operator testing.
- The operator confirmed that the critical notification appeared and that **Fix with Player One** opened Site Assistant with the prepared routing-repair prompt.
- Removed the temporary routing rule through `routing.set` after confirmation. The normal `smart-fold` route is active again. The provider catalogue still records `xai/grok-4.5` as unavailable with reason `model_not_found`, which is accurate for dev-host and does not affect an active rule.

Full verbatim detail is in the dated event log an internal note under "passthrough missing model alert".

## Related

- an internal note covers the OpenAI-compatible ingress that this alert path hooks into.
- [[passthrough-session-reaper]] covers passthrough agent session lifecycle.
- [[site-assist]] is the notification surface the alert opens.
- [[operator-inbox]] backs the `operator_requests` table and its dedupe behaviour.
- an internal note owns the routing RPC (`routing.set`) used during live verification.

## History

- 2026-07-16: Folded in the implicit-passthrough missing-model alert (operator decision, `agent_end`/`model_not_found` terminal event, `operator_requests.dedupeKey` pending dedupe, Site Assist `forceSend`, alert-scoping rules) plus its dev-host live verification with the temporary `xai/grok-4.5` routing rule. Cross-linked related concepts.
