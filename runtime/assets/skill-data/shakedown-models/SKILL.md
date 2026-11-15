---
name: shakedown-models
parent: shakedown
description: Deep-dive shakedown probes for the model catalogue, provider accounts, routing, failover and fallback gates. Load when the shakedown's Models lane came back red or unclear, or when recent change landed in the catalogue, routing or provider handling.
metadata:
  player-one:
    emoji: "🔀"
    always: false
disable-model-invocation: true
---

# Shakedown: models, providers and routing

Two things make this lane different. First, most of it is only observable **under stress** -- failover, backoff and fallback gates do nothing until a provider misbehaves, so half the probes here have to arrange the misbehaviour. Second, a fault here degrades rather than breaks: the turn still answers, just on the wrong model, without its tools, or after hammering a dead endpoint for a minute. So the observable is nearly always "which model and which account actually served this turn", not "did a reply arrive".

Use the probe brief and verdict contract from `shakedown`. Blast radius: change routing scopes and put them back, sign out a **spare** account only, and never revoke or rotate a credential the operator depends on.

## The catalogue is the authority

The recurring defect in this area is a capability decided in code rather than read from the catalogue: a hardcoded model id list, a config-only flag, a fallback that assumes. These probes look for exactly that.

| # | Probe | Observe |
|---|---|---|
| K.1 | `models` list | every row carries its capabilities from the catalogue: tool support, input modalities, thinking levels |
| K.2 | A display-only specialist model | graded tool-less, and never selected for a tool-using turn |
| K.3 | Thinking and effort levels, `xhigh` included | resolved from the catalogue, with no hardcoded id list deciding which models qualify |
| K.4 | Tool support on a model configured without it | the catalogue fact wins over the config-only flag |
| K.5 | `oc_flush_model_caches`, then re-list | the catalogue reloads and the rows are stable |

## Accounts and honesty

| # | Probe | Observe |
|---|---|---|
| A.1 | `providers` `action: "test"` with each connected account's `profileId` (the same test as Test on the Accounts page) | a working account passes and `method` names the test its provider ran; Brave Search and the other providers with no chat model are tested too, never "No models found" |
| A.2 | The same test on a **signed-out** account | it fails honestly and shows as signed out, rather than reporting healthy |
| A.3 | `providers_info` for a provider with several accounts | each account listed with its own state |
| A.4 | Usage meters after several turns | tokens and cost accumulate, and provider **account** limits are distinguished from model identity |

A.2 is the probe that matters most here: an account that lies about its state sends every later failover decision the wrong way.

## Routing

| # | Probe | Observe |
|---|---|---|
| R.1 | `routing` read, change one scope, read back | the change sticks |
| R.2 | Spawn a worker after that change | it resolves to the new scope's model |
| R.3 | `taskType` coding / research / general on three workers | each resolves to that role's agentic models, **below** any operator routing rule |
| R.4 | An operator rule set on a scope, then a scope-based spawn | the operator rule wins |
| R.5 | Cross-family model switch mid-chat | warned, not blocked |
| R.6 | Pin a fresh chat to a model whose route entry carries a thinking level different from the global default, read `chat.activity`, then `sessions.patch {thinkingLevel}` and clear it with `null` | `thinkingLevel` equals the route entry's level with `thinkingLevelSource: "entry"` and `thinkingLevelIsOverride: false`; after the patch `"session"` and `true`; after clearing, back to the entry level. The effort chip renders exactly these fields (#721) |

## Failover and outage

Arrange the failure, then watch the recovery. Prefer a spare account or a deliberately wrong endpoint over anything the operator is using.

| # | Probe | Observe |
|---|---|---|
| F.1 | Exhaust or sign out the first account in a provider's order | the run continues on the next account, and the notice names which |
| F.2 | Point a scope at a dead endpoint | the runner **waits it out** with backoff rather than hammering it; the wait is visible in the run state |
| F.3 | The same scope once the endpoint recovers | it continues on its own, with no manual resume |
| F.4 | A genuine quota-exhausted 429 | treated as a ceiling, so rotation and model failover get their turn, rather than being burned on in-place retries |
| F.5 | An enabled test harness as the only connected provider | it counts as connected, so routing has a candidate |

## The fallback gates

A fallback that silently drops a capability is the quietest fault on the platform: the turn succeeds and the answer is worse.

| # | Probe | Observe |
|---|---|---|
| B.1 | Force a fallback on a turn with an **image** in context | the candidate is gated on input modalities; a text-only model is not chosen |
| B.2 | Force a fallback on a **tool-using** turn | the fallback keeps the tool surface; tools are not silently dropped |
| B.3 | A suppressed fallback continuation | it proceeds without its entry rather than stalling the turn |
| B.4 | The reply after any fallback | it names the model that actually served it |

## Checks for the 2026-09-24 fixes

| # | Probe | Observe |
|---|---|---|
| 0924.1 | `logs_query` for `[model-catalogue]` since boot; the refresh runs at boot and every 30 min (454459855) | a check that finds nothing new logs nothing; each `revision A -> B` line names only the providers whose files changed (or `no provider changed`), never the whole list; a failure is logged once until its reason changes |
| 0924.2 | `routing` `set_chat` in the driver's chat: its current chain plus two bare ids (no `provider/`), one several providers serve and one made up; one turn, then clear it. Then a tagged `oc_cron` agentTurn job whose `payload.model` is the bare id of a model one connected provider alone serves, run now (a2a9c01c6) | the turn runs on the chain's own models, and `logs_query` names each bare id once: the shared one with `use one of:` and each full ref, the made-up one with `write it as provider/<id>`; the cron run is served by that provider's row |
| 0924.3 | A helper pinned to an Anthropic model (say so in the report) takes one turn of about ten sequential tool calls, far under its window (#783) | `oc_sessions_history` with `includeTurnInfo`: every call after the first has `usage.cacheRead` equal to the previous call's `cacheRead + cacheWrite` |
| 0924.4 | `logs_query` over the whole run for `stuck session:` and `provider mid-stream stall` (#778) | none, or each for a turn that really went five minutes with no output and no tool starting or ending; a turn that moved again has `stuck session cleared:` |

## Reading a red result

- **"The answer got worse" with no error** is B.1 or B.2. Read the transcript for which model served the turn and whether its tool calls survived.
- **A minute of dead air at the start of a turn** is F.2 without backoff, or F.4 burning retries. `logs_query` around the turn separates them.
- **Failover that never happens** usually traces back to A.2: a signed-out account reporting healthy is still first in the order.
- For a live fault rather than a test finding, `heal-models-providers` owns the diagnosis path.
