---
date: 2026-09-24
topic: every time the model reads is in the operator's zone or UTC, never the server's (inbound envelopes, session_status, compaction refresh, cron Current time)
---

> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Every time the model reads is in the operator's zone or UTC, never the server's

Lane {tz} (coordinator {a80}), branch `lane/timezone-gaps`, four commits: `e4b09d016` inbound envelopes and queued `System:` lines, `2d3e66cd0` `session_status`, `6b9b713d4` the post-compaction refresh, `4bfd8842f` the cron / sentry `Current time:` line. It closes the four host-zone consumers the USER.md retirement deferred (an internal note, "Not done, on purpose"). Operator rule (2026-09-23): "the system timezone is cloud hosted usually", so the model is never given the server's zone.

## What is true now

- One rule decides the zone: `operatorTimeZoneForTurn({ agentId, sessionKey })` in `runtime/src/agents/prompt/operator-section.ts`. The operator's zone (card, else browser hint) for their own agents; undefined for a sandboxed agent and a chat another instance started (`withholdsOperatorFacts`), which prints UTC. No second resolver: none of the four places reads `resolveUserTimezone` (config `agents.defaults.userTimezone`, else the host) any more.
- Formatters take a resolved zone and print UTC without one: `formatAgentRequestTime` (per-turn line, from the USER.md lane), `resolveCronStyleNow` / `appendCronStyleCurrentTimeLine`, `readPostCompactionContext(dir, cfg, nowMs, timeZone)`, `formatUsageWindowSummary({ timeZone })`. Callers pass the rule's answer. Every printed time names its zone: `(Pacific/Auckland)`, `GMT+13`, `Z`, `(UTC)`.
- Envelopes are the exception to "callers resolve": channel extensions cannot import core, so `resolveEnvelopeFormatOptions(cfg, turn)` in `auto-reply/envelope.ts` applies the rule itself from the route it is given. No turn means UTC. Every production caller passes its route (get-reply-run, `channels/session-envelope.ts`, the SDK's `createInboundEnvelopeBuilder`, and 13 extension handlers); a guard in `envelope-operator-zone.test.ts` scans `src/` and `extensions/` and fails on a call to `resolveEnvelopeFormatOptions` without a turn, or a `formatAgentEnvelope` / `formatInboundEnvelope` call without options.
- `agents.defaults.envelopeTimezone: "utc"` still pins UTC; every other value ("local", "host", "user", an IANA name, or unset) is the rule. Hand-made options naming "local" or "user" print UTC: nothing reaches the host's zone. Help text, type comment, configuration reference and the `config-agents` skill say so.
- The queued `System:` event lines (`auto-reply/reply/session-system-events.ts`) format through the envelope's zone for their session key. The dead second copy of that drain in `session-updates.ts` is deleted.
- `session_status` asks the rule for the calling agent and its session (`opts.agentSessionKey`, else the effective requester key), for both its `Time:` line and the date of a usage reset a week or more away.
- The post-compaction refresh (agent-runner, after an auto-compaction) dates `YYYY-MM-DD` and its `Current time:` in the run's zone; it is enqueued as a system event, so its drain timestamp follows the same rule.
- The cron runner, the core sentry runner and the WhatsApp web heartbeat pass the rule's answer to the `Current time:` line; a cron external hook's `Received:` time now carries its zone. The WhatsApp extension reaches the rule through `operatorTimeZoneForTurn`, exported from `player-one/plugin-sdk/agent-runtime` beside the helper.

## Still reading the host's zone (not in this lane)

- The legacy (non-custom) base prompt's `Time zone: <zone>` line: `buildSystemPromptParams` (attempt, cli-runner helpers, commands-system-prompt) and the compaction request's mirror of it in `pi-embedded-runner/compact.ts` (kept byte-identical to the run prompt for cache hits, so both change together or not at all). A zone, not a time; already deferred by the USER.md lane.
- `infra/sentry-active-hours.ts` schedules active hours in `resolveUserTimezone`: scheduling, not a time the model reads.
- `gateway/server-methods/agent-timestamp.ts` still computes `resolveUserTimezone` for `timestampOptsFromConfig`, but `injectTimestamp` has ignored it since 2026-06-16: dead code.
- A broadcast (one inbound message dispatched to several agents, e.g. Feishu) formats the envelope once for the primary route, so every recipient reads that route's zone. A sandboxed agent in a broadcast group with an unsandboxed primary would read the operator's zone there. Closed for #782 (lane {fu}, `lane/followups-0924`): Feishu now formats the envelope, the pending group history and a topic's thread history per recipient route. WhatsApp's broadcast already did, because it re-runs `processMessage` for each agent route.

## Traps met

- `node --import tsx scripts/generate-config-doc-baseline.ts --write` in a lane worktree rewrote `runtime/.generated/config-baseline.json(l)` wholesale (5661 paths became 5626, about 1,300 changed lines) for a one-string help change. Cause not isolated (the worktree's symlinked node_modules or a baseline already out of step on main). Hand-edit the one help line in both files instead; `schema.base.generated.ts` from `generate-base-config-schema.ts` changed only the one line and was kept. `schema.base.generated.test.ts` and `doc-baseline.integration.test.ts` pass either way.
- Tests of the rule must mock both of its inputs: `isAgentJailed` (`agents/policy/local-resource-principal.js`) and `resolveA2aHostedTurn` (`a2a/conversation/hosted-turn.js`). Unmocked, `resolveA2aHostedTurn` answers "hosted" when its store cannot be read, so the operator's own agent silently gets UTC and a positive test cannot pass.
- A card zone that differs from the machine's is not enough: set `process.env.TZ` to a third zone (America/Chicago here, card Pacific/Auckland) so a case cannot pass by printing the host's.

## Verification

Each place was red first (the host's `America/Chicago` visible in the output) and green after; 18 mutations across the four places each failed at least one named test, with baseline and restore counts equal. Final batch at `4bfd8842f`: 22 files / 320 tests. No live check (no deploy in this lane); no whole-tree typecheck (coordinator's rule; CI runs it).

## Current retrieval

- [scheduling and webhooks](../../../concepts/projects/scheduling-and-webhooks.md)
- [operator language](../../../concepts/preferences/operator-language.md)
