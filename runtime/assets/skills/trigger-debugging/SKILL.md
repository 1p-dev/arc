---
name: trigger-debugging
description: Diagnose Flowdown triggers and providers when automatic runs do not fire, fire too often, stay in draft, fail approval, emit bad events, or do not start the expected accepted flow build. Also when the agent has gone quiet on a channel or a message vanished without a flow running.
metadata:
  player-one:
    emoji: "\U0001F9ED"
    always: false
    summary: "Diagnosing why a flow did or did not run on its own: a Flowdown trigger or provider that does not fire, fires too often, stays draft or disabled, fails approval, emits an undeclared event or starts a stale build; a scheduled (cron) flow that did not run; an email or channel message that never started its flow (email pre-filters, claims, unclaimed handling, conversation locks); an agent gone quiet on a channel or a message that vanished. Debugging only; setting up a provider is `provider-setup`."
disable-model-invocation: true
---

# Trigger Debugging

Use this skill when a Flowdown trigger or provider is not behaving as expected.

Do not guess from the `FLOW.md` alone. Debug the runtime chain from source to provider event to accepted flow run.

## Runtime Chain

An automatic run needs every link:

1. `FLOW.md` has a clear plain-English `## Trigger`.
2. The flow has an accepted compiled build.
3. For external sources: a provider exists, is approved, and active.
4. For channel triggers: the channel adapter (Telegram, Slack, etc.) is
   enabled in `1p.json` and present as a
   `channel-message` provider row in `flow_providers` with
   `managedBy='channel-adapter'`.
5. The provider emits or the channel adapter delivers a declared event
   type.
6. A trigger subscription matches.
7. The accepted flow build is not stale compared with the current
   source.
8. The flow artifact starts and completes or reports a run error.

Debug in that order.

An inbound message has three more gates than the chain above, and all three sit outside the flow's own source: an email account's pre-filters before anything else, then a flow's claim of the message, then the account's `inbound.unclaimed` setting for a message nobody claimed. Two of the symptoms they produce look like nothing at all, so start there when the complaint is "the agent went quiet" or "the flow never fires for this one sender". See "Claimed, unclaimed, and pre-filtered" below.

## How the runtime fires triggers

### Cron triggers

A schedule row in `triggerSubscriptions` (`kind: "cron"`; `type:
"schedule"` and `eventType: "schedule.fired"` register the same way) is
fired by `flowCronScheduler` — a 30s `setInterval` ticker in the
plugin. On each tick:

- For every active cron subscription, Croner computes the next
  scheduled fire strictly after `lastFiredAt` (or `registeredAt` if
  it has never fired).
- If that next fire time is already `<= now`, the trigger fires once
  and `lastFiredAt` advances. Next tick picks up the slot after that,
  so a trigger enabled after sitting disabled fires its oldest missed
  slot first; the run's `scheduledFor` names the slot.
- Schedule + timezone come from the row's `schedule` / `timezone`
  fields; a row written with `cron` or `filter.cron` is read as
  `schedule`. A schedule row with no expression at all registers
  disabled with `lastError` starting `unscheduled:`.
- A flow source whose trigger is a schedule sentence registers a
  plain-text cron row on its own (`scheduleText` is the sentence, not
  an expression): it lists `disabled` with `lastError` starting
  `no_build:`, and enabling or firing it answers `no_build` naming
  the compile as the next step, until an accepted build's row replaces
  it. A compiled row whose expression Croner rejects is disabled on
  the first tick with `lastError` starting `unscheduled:`.

A boot log line confirms: `[flow-cron] scheduler started (tick=30000ms)`.
A fire log line says: `[flow-cron] firing <flowName> trigger <id>
(schedule="..." tz=..., slot=...)`. A fire that threw or was refused
logs `fire failed`, `fire threw` or `DISABLED trigger` under the same
tag.

If a cron trigger isn't firing:

- Confirm `fireCount` and `lastFiredAt` in `flow_trigger_state`.
- Confirm the cron expression with `flow_trigger_state` filtered to
  the trigger id — `schedule` and `timezone` live in
  `subscription.declaration`.
- Read the `[flow-cron]` lines with `logs_query`. It is the log
  surface on every deployment type; container tenants have no
  systemd, so `journalctl` is not available there.
- Restart the runtime if you suspect the scheduler crashed.

### channel.message triggers

Inbound chat messages from the operator's configured channels
(Telegram bot, Slack, WhatsApp, etc.) reach flows through Player One's
`message_received` hook, then `dispatchChannelEvent` in
`flowTriggerRuntime`. Matching uses `channelEventMatches`, which
checks:

- `filter.source` (must be `channel` if set)
- `filter.channel`, `filter.accountId`, `filter.chatId`,
  `filter.messageType`
- `filter.from` (array of allowed sender ids)
- `filter.text` / `filter.textRegex`

`chatId` is tolerant of `<channel>:<id>` prefixing — manifest filter
`12345678` matches inbound `telegram:12345678`, both ways. Don't
add the prefix manually in `FLOW.md`; the compiler doesn't need to
either.

If a channel.message trigger isn't firing for what looks like a
matching inbound, run the dispatcher debug:

- Read the `[flowdown] message_received` lines with `logs_query`. A
  hit logs `matched=<n> fired=<n>`. A near-miss logs the inbound's
  `channel`, `chatId` and `senderId` with `matched=0 of <n> active
  subscription(s)` — compare those three values against the
  manifest's filter yourself, because the line reports the inbound
  and the subscription count, not each subscription's filter shape.
  Silence on both means the inbound never reached the hook, which is
  a bridge problem rather than a filter mismatch.
- Confirm the channel adapter delivered the inbound — look for
  `[telegram] [main] starting provider` at boot, then absence of
  errors when the bot polls.

### Claimed, unclaimed, and pre-filtered

A trigger subscription row carries `handling` beside `filter`. `"observe"` is the default and leaves the agent its ordinary turn on the message. `"handle"` claims the message in the `inbound_claim` step: the flow runs exactly as it does under observe, and no agent turn is made and no per-sender chat is created. When two subscriptions match and any one of them handles, the message is claimed and the observing ones still run.

The row's other inbound field, `inbound.routing`, is read only when a build is accepted and never at dispatch, so it can explain a refused build but never a missing run. `"conversation"` is the default and makes acceptance require the `AgentConversation` router; `"deterministic"` says the flow decides on the normalised fields alone and drops that requirement. `normaliseInbound` is required under both.

So "the agent has gone quiet on this chat, but the flow looks fine" is the signature of a handling row whose filter is wider than its author meant. Nothing errors and no run fails, because the flow really did run. Grep the claim line, which names the culprit:

```text
[flowdown] evt=inbound-claimed channel=<channel> account=<accountId> flow=<flowName> subscription=<id>
```

Take that subscription id to `flow_triggers_list` and compare its filter against the inbound the operator expected the agent to answer.

A message NO flow claimed is the account's business: `channels.<channel>.accounts.<accountId>.inbound.unclaimed` is `agent` (the default) or `none`, with `channels.<channel>.inbound.unclaimed` as the channel-wide fallback and an unrecognised value reading as `agent`. Under `none` there is no agent turn and no chat, while observers still fire, so observing flows still run on a message the operator never sees. Its drop line:

```text
[inbound] evt=inbound-unclaimed channel=<channel> account=<accountId> message=<messageId> reason="unclaimed, inbound.unclaimed=none"
```

The owner-only `channel_inbound` tool reads the account's setting and its source with action `get`, and writes it with `set`.

### Email: the pre-filters run before any of this

An email account's `channels.email.accounts.<accountId>.filters` run before any flow and before the claim, so a rejected mail never reaches a flow at all whatever its trigger says. A flow that never fires for one sender and fires happily for another is a filter verdict, not a trigger mismatch.

`channel_inbound` with action `test_filters` is the dry run, and it is the first thing to reach for: give it a sender and a subject and it reports every gate in order as accept, reject or off, plus all three auth verdicts and the resolved sender set, sending nothing. Do that before reading a single trigger log line.

The full gate order belongs to `flowdown-compiler-email-channel`. The two that catch people out: `allowFrom` reads From and Sender, while `blockFrom` reads From, Sender **and** Reply-To, so a mail blocked at `blocked-sender` can have an innocent-looking From.

To reproduce a fault, a webhook-mode email account has an HTTP route that accepts a raw RFC 5322 message. That is how an inbound is injected without SMTP, and the only honest way to reproduce an SPF, DKIM or DMARC failure case.

### A changed declaration is a different trigger

"I added `handling` (or `inbound.routing`) and now the flow never runs" has one answer: it is staged, activate it.

A subscription id is a hash over its declaration, and the declaration is the manifest trigger row spread whole. A row that gains `handling` or `inbound` therefore hashes to a different id, registers as a new subscription in the staged `disabled` state, and does not inherit the old row's `active` state. `flow_triggers_list` shows a disabled row under an id nobody recognises; activation readiness is what arms it again.

A row that carries neither hashes to exactly what it always hashed to, so it keeps its id and its enabled or disabled state across a roll. Nothing re-stages on its own.

### Internal event triggers

An event row whose `eventType` is neither `channel.message` nor `webhook.fired` — a flow provider's own `zendesk.ticket.created`, an internal `workspace.file_written` — reaches flows through the provider runtime. `emitProviderEvent` dispatches it only from a provider that is approved and active, matching the row's `eventType`, `eventTypes` or its declaration tokens; nothing else in the runtime publishes onto that path. So provider approval is that trigger's admission gate, and a row nobody emits for simply never fires.

These rows register `disabled` like every other compiled trigger, and `flow_triggers_set_state` arms them with no `readinessReportId` and no `ingress`: activation readiness attests channel-account admission and webhook routes, and an internal event has neither. What it does require is a live accepted build — `no_build`, `artifact_missing` and `activation_build_stale` name the three ways that fails, and a fresh `flow_build` clears all three.

### Conversation locks

Locks are **opt-in**. A flow's artifact takes a conversation lock only
when it calls `channel_send` with `awaitReply: true` (or `lock: true`).
That writes a row to `flow_conversation_locks` keyed on
`(channel, accountId, conversationId)` and binds the conversation to
this plugin via the runtime's session-binding system. While the lock is
active:

- The plugin's `inbound_claim` hook returns `{ handled: true }` for
  any inbound on the chat, so the main agent never sees the message
  and never replies on that channel.
- The lock has a 4h TTL by default. It is NOT refreshed by other flow
  activity — it expires unless the flow takes another `awaitReply`
  send.
- Locks survive flow-run completion — each run is short-lived but the
  conversation stays "owned" until TTL.

Echo / notification / auto-reply sends (the common case) must pass
`awaitReply: false`. If they don't, every casual flow send muzzles
the agent for 4h on that chat — that's the bug the opt-in shape fixes.

To inspect or clear:

```sql
SELECT channel, accountId, conversationId, flowName, runId,
       datetime(acquiredAt/1000, 'unixepoch', 'localtime') AS acquired,
       datetime(expiresAt/1000, 'unixepoch', 'localtime') AS expires
FROM flow_conversation_locks;
```

If a chat is unexpectedly muzzled, look for an active row. The
operator can wait for TTL expiry, or
`DELETE FROM flow_conversation_locks WHERE conversationId = '...'`
clears it immediately. Stale runtime bindings also need clearing
from `<State dir>/<channel>/thread-bindings-*.json` if the agent
remains routed to the plugin after the DB row is gone.

The claim log: `[flow-conversation-lock] inbound_claim swallowing
inbound on <channel>/<accountId>/<conversationId> — owned by flow
<flowName> (run <runId>)`.

A lock and a `handling: "handle"` subscription both claim in `inbound_claim`, and they are different things. A lock is taken at runtime by a running flow against one conversation and expires; a handling subscription is declared in the manifest and claims every message its filter matches, for as long as the trigger is active. The log lines tell them apart, so read the line before deciding which to chase.

## First Checks

Use these methods before editing files:

- `flow.providers.list`
- `flow.providers.approval`
- `flow.providers.runs`
- `flow.events.list`
- `flowdown.triggers.list`
- `flowdown.triggers.testFire`
- flow build/status methods for the target flow
- flow run list/detail methods for started runs
- the owner-only `channel_inbound` tool: `get` an account's `inbound.unclaimed` and, for email, its filters; `test_filters` to dry-run a sender and subject through every gate

If the UI is available, the Triggers tab and provider approval drawer show the same evidence. The UI is not required.

## Common Failure Shapes

### Provider is still draft

Symptoms:

- Events are recorded with draft/drop state.
- No flow run starts.
- Approval checks may show blockers.

Fix:

1. Run `flow.providers.approval`.
2. Fix blockers.
3. Explain evidence to the operator.
4. Activate only after explicit operator approval.

### Provider has no successful sample

Symptoms:

- Approval is blocked on dry-run sample.
- Provider code may not have been run under the provider runtime bridge.

Fix:

1. Call `flow.providers.sample`.
2. Poll `flow.providers.runs`.
3. Read stdout, stderr, and `lastError`.
4. Fix provider code or setup.
5. Run approval again.

### Provider emits an undeclared event

Symptoms:

- `flow.events.emit` fails or event is rejected.
- Event type is absent from `PROVIDER.md`.

Fix:

- If the emitted event is correct, add it to `eventTypes`.
- If the emitted event is wrong, fix provider normalisation.
- Re-run sample and approval.

### No matching flow trigger

Symptoms:

- Event audit says no matching flow trigger.
- `flowdown.triggers.list` does not show the expected flow.

Fix:

- Check that the flow trigger prose names the same business event.
- Re-register the flow if the source changed.
- Keep provider identifiers and event payload details out of `FLOW.md`; use hints only if needed.

### Accepted build is missing or stale

Symptoms:

- Trigger is matched, but dispatch refuses to start.
- Error mentions no accepted build or source hash mismatch.

Fix:

1. Lint the current `FLOW.md`.
2. Compile a new artifact.
3. Accept the build.
4. Test-fire the trigger.

Do not fall back to the removed interpreter.

### Provider starts too many runs

Symptoms:

- Many events arrive quickly.
- Rate limit or circuit breaker warnings appear.

Fix:

- Disable the provider or use the kill switch first if cost or side effects are at risk.
- Check dedupe key logic.
- Check provider state cursors.
- Check rate limits.
- Explain the incident to the operator before reactivation.

## Safe Debugging Rules

- Never activate a provider to "see what happens" without approval.
- Prefer dry-run sample and test-fire before active events.
- Never paste secrets into chat, logs, emitted events, or build reports.
- Do not edit `FLOW.md` to add payload details or runtime state.
- Do not change business trigger meaning just to make matching easier.
- If disabling active providers, tell the operator what automation is paused.

## Operator Explanation

When reporting, use this shape:

- What link in the chain failed.
- Evidence from provider runs, event audit, trigger subscriptions, or flow runs.
- Whether the issue is provider code, external setup, flow source, accepted build, or runtime dispatch.
- What was changed.
- Whether the provider is active, draft, or disabled now.
- What the operator should expect on the next real event.
