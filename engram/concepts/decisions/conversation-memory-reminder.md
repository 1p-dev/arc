---
created: 2026-07-24
updated: 2026-08-01
---
# Conversation memory reminder

A passive, hidden system transcript entry that nudges a long-running conversation to save
what it has learned. It replaced the autonomous pre-compaction memory flush. Full session
detail lives in an internal note and
an internal note event logs.

## Why the flush was retired

The old pre-compaction memory flush was an autonomous model run triggered partly by
transcript byte size, with a default threshold of 2 MiB. On large-context models a long
transcript could cross that threshold at roughly 25% context. The runtime then appended an
ordinary user-role prompt carrying stale workspace and file instructions, launched a
separate agent turn, and exposed its reply in chat. Three faults in one: it fired on the
wrong signal, it spoke to the model as if it were the operator, and it produced visible
output nobody asked for.

## What the reminder is

A typed system notice whose exact body is `[system-message] Save any useful durable learning now, then continue the current turn. Remember: this is one of the most important things you do. Remember, or it's lost.` It is appended immediately before an otherwise normal turn, so it never starts a turn and never produces its own assistant response. It is durable agent context, not user-facing chat.

The entry is written through the shared typed writer `appendSystemEntryToTranscript`
(`runtime/src/gateway/system-entry.ts`) as:

- `type: "system-notice"`, `severity: "info"`, `data: { source: "memory-reminder" }`
- `rollupKey: "memory:conversation-reminder"` with `modelContextLimit: 1`. **Corrected
  2026-08-27:** this no longer prevents repeated reminders accumulating in model context,
  and it never should have. The operator's rule is that *the request's history is the
  transcript; it changes only by delete, rewind or compaction* — so the model-side roll-up
  that dropped older reminders was reversed. The key is retained for display grouping; the
  limit is retained in the metadata but removes nothing. Every reminder the transcript
  holds now reaches the model, which is what the operator was already seeing. On the five
  threads measured that is 7–40 reminders, a fraction of a percent of context. See
  an internal note for the reversal and its cost
- `idempotencyKey: memory-reminder:<the deadline being satisfied>`, that is the *due*
  `memoryReminderNextAt`, not the newly scheduled one

Typed system entries are model-facing by default. The reminder has no visible chat row
because the UI gate `hasExplicitNoticeStrip` in
`ui/src/components/assistant-ui/thread/cards.tsx` matches on emitter metadata, not merely
on type: for `system-notice` it renders only `source: "project-assignment"`, an allowlisted
`source: "surface"` event, or an allowlisted `source: "voice"` event. `memory-reminder`
falls through and `SystemNoticeCard` returns an empty DOM.

## Cadence (current)

Constants live in `runtime/src/auto-reply/reply/memory-reminder.ts` and are code-level
only. `resolveMemoryReminderSettings()` takes no arguments and returns the three module
defaults, so there is no configuration knob:

- `DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS` = 5 minutes
- `DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS` = 15 minutes
- `DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD` = 5

`resolveMemoryReminderDecision` returns one of three actions. With no stored deadline it returns `schedule` and sets the first deadline five minutes out; nothing is injected on that request. On a later request it returns `remind` only when the deadline has passed **and** at least five successful runs have accumulated. Otherwise `none`. After injection the counter resets to zero and the next deadline is fifteen minutes out. The same five-run activity gate applies to every repeat, so an idle conversation never receives a reminder merely because time passed, and a rapid conversation cannot be reminded more often than the interval allows.

The check runs before a turn and the counter increments after a successful one, so the
reminder lands on a subsequent request once both gates are satisfied.

> Superseded 2026-07-21: the original 2026-07-18 shape was "six completed replies and at
> least 20 minutes since the conversation began or the previous reminder", a single
> interval for both the first and repeat cases. The split 5-minute first delay and
> 15-minute repeat replaced it and is what the tree implements.

## What counts as a successful run

Counting uses `didAgentRunAnswerSuccessfully`
(`runtime/src/agents/pi-embedded-helpers/result.ts`). It returns false on `meta.error`, on
any abort other than a controlled `sessions_yield` with `stopReason: "end_turn"`, on
`stopReason` of `error`, `timeout` or `aborted`, and when every payload is an error payload.
Failed, timed-out and normally aborted runs therefore do not count; successful
continuations and follow-ups do.

Whole classes are excluded before the decision is even made, in
`runMemoryReminderIfNeeded` and `shouldTrackMemoryReminderReplies`:

- Sentry runs (`isSentry`)
- CLI-backed providers (`isCliProvider(provider, cfg)`)
- Sessions with no `sessionKey`, or where no transcript path resolves
- Internal system-entry turns, gated at the call site by `!opts.inputSystemEntry`

## Where it is wired

Decision logic is centralised in `runtime/src/auto-reply/reply/memory-reminder.ts`.
Transcript insertion and session-state handling live in
`runtime/src/auto-reply/reply/agent-runner-memory.ts`, re-exported for runtime consumers
through the one-line `agent-runner-memory.runtime.ts`. Three call sites invoke it
immediately before their existing agent turn:

- `runtime/src/commands/agent.ts:1675` -- the live command path used by homepage and
  webchat turns. Its atomic post-run update passes `incrementMemoryReminderReply` into
  `updateSessionStoreAfterAgentRun`.
- `runtime/src/auto-reply/reply/agent-runner.ts:410` -- channel auto-reply.
- `runtime/src/auto-reply/reply/followup-runner.ts:189` -- queued follow-ups.

The counter is persisted by the existing session-usage write rather than a bespoke one.
`applyMemoryReminderReplyIncrement` in `runtime/src/auto-reply/reply/session-usage.ts` and
the equivalent branch in `runtime/src/agents/command/session-store.ts:232` both increment
from the freshly locked stored row inside `updateSessionStoreEntry`, so concurrent writers
cannot lose a count. `recordMemoryReminderReply` only updates the in-memory entry; the usage
write persists the same increment.

## Persistence and existing sessions

Two optional fields hang off `SessionEntry` in `runtime/src/config/sessions/types.ts`:

- `memoryReminderNextAt` -- next turn-boundary time at which a reminder is due
- `memoryReminderReplyCount` -- completed agent replies since the previous reminder

Transcript history is not backfilled when this state is first initialised. Existing sessions
that already carry a scheduled deadline keep it; only newly initialised deadlines use five
minutes, and every deadline scheduled after an actual reminder uses fifteen. Session reset
clears both fields alongside `compactionCount` and the stale token metrics
(`runtime/src/auto-reply/reply/session.ts`).

## The live-path gap (2026-07-21)

The first implementation looked correct and was not working. Live inspection found no
persisted memory-reminder transcript entries and almost no sessions retaining reminder
counters, despite many eligible conversations. The decision function and transcript writer
were present in the deployed bundle, but the original wiring covered only the channel
auto-reply runners. Homepage and webchat turns go through the separate live
`commands/agent.ts` path, so those turns neither checked the reminder before dispatch nor
counted successful replies. Adding the call there, plus the
`incrementMemoryReminderReply` flag on the existing atomic post-run update, closed it.

The general lesson: a feature wired into `auto-reply/reply/*` alone covers channels only.
The live chat surface is a different dispatch path and needs its own call site.

## Agent-facing wording

The force-loaded `nano-loop` skill (`plugin/skills/nano-loop/SKILL.md`) carries a single
line about the marker:

> The runtime may add `[system-message] Save any useful durable learning now, then continue the current turn. Remember: this is one of the most important things you do. Remember, or it's lost.` during a conversation. Follow it through `nano-saving-memory` before responding.

The detailed filing rules are not repeated there; `nano-loop` routes saving through
`nano-saving-memory`, which is also force-loaded in `NANO_BASELINE`
(`runtime/src/agents/prompt-config/config.ts`). See an internal note, [[memory-framework]] and
[[save-memory]].

## Retired configuration surface

`agents.defaults.compaction.memoryFlush` has no runtime role. Existing configs carrying the
block are detected and stripped before validation, so upgrades continue to boot:

- `runtime/src/config/legacy.rules.ts` declares the path with the message
  "agents.defaults.compaction.memoryFlush was retired and is removed automatically on load."
- `runtime/src/config/legacy.migrations.part-3.ts` holds the `remove-retired-memory-flush`
  migration that deletes it.

The old autonomous memory-flush implementation, the memory-triggered runner and the
append-only flush tooling were removed, and prompt-composition fixtures no longer inject the
stale flush prompt.

## Verification and test gotchas

Covered by `runtime/src/auto-reply/reply/agent-runner-memory.test.ts`, the memory-reminder
block in `runtime/src/auto-reply/reply/reply-state.test.ts` (pins the marker text and all
three constants), `runtime/src/commands/agent.test.ts` and
`runtime/src/commands/agent/session-store.test.ts` for the increment flag, and
`ui/src/test/system-notice-visibility.test.tsx` plus `ui/src/test/system-fallback-card.test.tsx`
for the invisible-row behaviour. `pnpm tsgo` was clean on both passes.

Pre-existing, unrelated failures seen while gating this work, so do not chase them:

- The large session-store test file stalls during Vitest collection and consumes excessive
  memory on the shared development machine. Both sessions stopped it deliberately rather
  than let it run.
- `bash-tools.exec-vault-session.test.ts` has a test-fixture error.
- `commands/agent.test.ts` retains a Claude 4.6 thinking-default failure.
- Four Windows temp-path canonicalisation cases in `reply-state.test.ts` fail because the
  runtime returns an 8.3 short user-directory path while the assertions expect the long form.

## Related

- an internal note
- [[memory-framework]]
- [[memory-systems]]
- [[save-memory]]
- an internal note

## History

- 2026-07-18: Replaced the autonomous pre-compaction memory flush with the passive
  `[system-message] Reminder to remember` system notice; retired
  `agents.defaults.compaction.memoryFlush` with an automatic strip on load.
- 2026-07-21: Split the cadence into a five-minute first deadline and fifteen-minute
  repeats behind the same six-run activity gate, superseding the single 20-minute interval;
  wired the reminder into the live `commands/agent.ts` path after live inspection showed
  homepage and webchat turns were never reminded or counted.
- 2026-07-24: Folded the two inbox notes into this doc. Corrected against the tree: the
  `nano-loop` line is now the shorter "consider doing a memory save (if there's useful
  info)" wording without the earlier "silently" and "never skills or the base prompt"
  qualifiers, and UI invisibility is enforced by an emitter-metadata allowlist
  (`hasExplicitNoticeStrip`) rather than by type alone.
- 2026-08-01: Reduced the activity gate from six successful replies to five. The five-minute initial delay and fifteen-minute repeat interval are unchanged.
- 2026-08-01: Replaced the vague `Reminder to remember` marker with a direct instruction to save useful durable learning now, reinforced that remembering is one of the agent's most important responsibilities, and then continue the current turn. Updated the force-loaded `nano-loop` reference to match and route the save through `nano-saving-memory` before responding.
