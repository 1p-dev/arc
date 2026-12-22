---
date: 2026-11-17
kind: event
tags: [arc, teammate, start, label, position, replacement, divisions, arcTeamsLed, lead, kill]
topic: A take-over by label clears the old holder's arcTeamsLed, and a kill says how to replace what it stopped
---

# A take-over by label clears the old holder's arcTeamsLed (2026-11-17)

Task: an internal plan (raised from test 3 of the Arc protocol). Only the first, smallest part is built; the sessions below, the todo list and the timers are not.

## The bug

A replacement started under a held label is created leading what its position led (`planLabelTakeover` carries the holder's `arcTeamsLed` in `position`, and `teammate` start writes it on the new row with `writeArcTeam`). The claim (`claimLabelFromHolder`, `runtime/src/agents/team-chat/label-takeover.ts`) moved only the label, so the stopped holder kept `arcTeamsLed` too: two rows led one division. `findArcTeamLeadInTree` and the tree's `divisionsLed` then showed both, and which one a founding check or a report found depended on row order.

## The fix

The claim's one write under the store's lock now also drops `arcTeamsLed` from the holder's row (`holderAfterTakeover`); its `arcTeam` and `role` stay, so it remains a member of the division. The same write first checks that the new row leads every division the holder leads, and refuses as `raced` otherwise, so a division is never left with no lead by it. A refused claim writes nothing, so the holder keeps leading until the start's rollback has removed the new session. The write goes through `updateSessionStoreKeys`, which upserts directly: it does not pass the load-state chokepoint that restores `arcTeamsLed` for a full-value writer (`LIVE_ROW_OWNS` in `config/sessions/merge-load-state.ts`), and a stale end-of-turn snapshot cannot bring it back because the live row owns the field whether or not it has a value.

Test: `label-takeover.division-lead.test.ts` (real store, real catalogue, `writeArcTeam` as start uses it, `loadConfig` mocked where it is hoisted, as `subagent-control.branch-stop.test.ts` does). It reads the leads through `listEverySessionBelow`, not `findArcTeamLeadInTree` alone, because that returns the first lead it finds and would pass beside a second one.

## The kill result

`oc_subagents` kill (one target) and kill all now end their text with one sentence, `describeReplacement` in `runtime/src/agents/subagent-control.ts`: to replace a killed session, start a new one with the same label (`teammate action=start`), which takes over its position. It is left off when nothing was stopped, and for a caller whose reach is narrowed (`resolveSubagentReach` gives `children`: sandboxed, a remote peer's turn, another instance's chat), because `planLabelTakeover` plans nothing for such a caller and its start would be refused as "label already in use". Gotcha for a test of it: the tool's reach is `children` unless the options carry `sandboxed: false` and a `runId`, and the branch-stop test's stand-in runs stay registered after an abort (`runsTesting.resetActiveEmbeddedRuns()` between two kills), so a second kill re-stops them. No skill changed: the Arc skills belong to the skills rewrite.
