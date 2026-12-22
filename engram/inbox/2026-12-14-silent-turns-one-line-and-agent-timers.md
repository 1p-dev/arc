---
date: 2026-12-14
kind: decision
tags: [thread-layout, silent-turns, timer-callback, setBy, system-entry-visibility, ENTRY_TYPES_WITH_NO_CARD, footer, show-compact-hide, ProgressLog, TurnLogRule]
topic: consecutive silent turns collapse into one line across all modes, agent-set timer notices fold into expanded detail, and missing no-card entry types no longer split folds
---

# Silent turns collapse into one line, and agent-set timer notices join it (T-1214, 2026-12-14)

Extends [per-reply footers and team-chat runs](2026-11-25-per-reply-footers-and-team-chat-runs.md) to fix stacked bare footer rows separated by agent-set timer notices and invisible runtime system entries, and settles Q4 (R-b5303bdaa9dc) for silent turns only: replies with nothing to read collapse in `show` mode as well as `compact` and `hide`, while every reply with words keeps its own footer in every mode.

## Root causes

Two separate things broke consecutive silent turns into a stack of bare footer rows:

- Agent-set `timer-callback` notices drew a `SystemNoticeStrip` card and therefore made `hasNoticeAfter(row)` return `true`, cutting `footerOwners` between silent turns. The runtime now stamps `data.setBy: "person" | "agent"` on `timer-callback` entries; the UI reads a missing value defensively as `"agent"` (`isAgentTimerCallback` in `ui/src/lib/system-entry-visibility.ts`), hides agent-set timers in `SystemNoticeCard`, and keeps the strip only for `setBy === "person"`.
- Eleven newer runtime system entry types with no UI card (`arc-moved`, `harness-work-lost`, `open-wait`, `position-taken-over`, `post-compaction-check`, `run-result`, `session-end`, `team-chat-undelivered`, `voice-request`, `wait-ended`, `worker-overload`) and non-explicit `system-notice` entries (such as `memory-reminder`) were absent from `ENTRY_TYPES_WITH_NO_CARD` / `drawsNothingForOperator`. Because `SystemNoticeCard` returned `null` while `drawsNothingForOperator` returned `false`, `hasNoticeAfter(row)` treated invisible entries in `timelineAfter` as visible notices and split silent turns even with nothing drawn between them. `isVisibleSystemNotice` now lives in `system-entry-visibility.ts` so `cards.tsx` and `drawsNothingForOperator` share one predicate, and all no-card types stay pinned by `system-notice-visibility.test.tsx` (rendering `SystemNoticeCard`) and `message-converter.interrupted-turn.test.ts` (note: types already dropped by `message-converter.ts`'s `MODEL_ONLY_SYSTEM_ENTRY_TYPES` must stay out of `ENTRY_TYPES_WITH_NO_CARD` because that test expects entries in `ENTRY_TYPES_WITH_NO_CARD` to survive into `timelineAfter`).

## Layout and rendering changes

- **All display modes (`mode-rules.ts`, `build-thread-layout.ts`, `TeamChatRuns.tsx`):** `MODE_RULES.show.aggregate` is now `true`, so `buildThreadLayout` runs in `show` mode (and exempt chats) too. In `show` mode (`teamPieces: "card"`, `tally: "none"`), team-chat rows keep their own `card` blocks and act as `"break"` in `footerPieces`, so consecutive silent turns with nothing visible between them collapse without jumping over visible team-chat cards, and `show` mode never sets `namesSticky`.
- **Bare silent-turn ownership (`turn-footer-owners.ts`):** `share()` now assigns a bare silent-turn group to `waiting[0]` (the first silent reply in the run) rather than `waiting[waiting.length - 1]`. Every team-chat message across the collapsed run then sits below that one line, so `layOutRuns` attaches one summed chip to the collapsed line opening all of them below it, and live arrivals update the row in place without shifting or moving chips onto the operator's bubble.
- **Time range and reminders (`turn-footer.ts`, `turn-footer-owners.ts`, `AssistantMessage.tsx`, `ProgressLog.tsx`, `TurnLogRule.tsx`, `message-parts.tsx`):** `TurnFooter` carries `firstAt`, `lastAt` (rendered via `MessageTime` with `until` as a compact range such as `15:15–49m ago` on collapsed bare rows, keeping a single timestamp on replies with words and avoiding a new export on `message-parts.tsx` that 15 existing `vi.mock` factories would miss), and `reminders?: TurnReminder[]` collected in chronological order across folded timelines and standalone hidden system rows using `data.uiMessage` (fallback `"Scheduled callback"`, never internal model text). Expanding the steps log shows the reminder count in the `ProgressLog` header and each reminder row above the turn it woke (with any trailing or 0-step reminders at the foot of the log).
- **Platform UI skill:** updated `runtime/assets/skill-data/player-one-ui/SKILL.md` ("Reply footer") with plain facts matching the new behaviour.

## Verification

- Real-browser fixture `?thread=silent-stack` in `ui/dev-cards/gallery-thread-layout.tsx` reproduces the 8-turn, 21-team-message, 2-agent-timer, 4-invisible-notice stack plus a person-set timer and a reply with words. Checking visible `[data-notice]` strips (rather than `document.body.innerText`, which includes collapsed `inert` `ProgressLog` content) confirmed all 75 cases in `gallery-thread-layout.check.mjs` pass with 0 px chip alignment delta and 0 console errors.
