# The pre-compaction warning comes the larger of 3% of the compaction point and a 10,000-token floor before it, not 5,000 tokens

**Date:** 2026-11-20. **Rulings:** the operator, 2026-11-20, twice. First: "warn a % before trigger, not a fixed token amount - maybe 3% before trigger" (`0228fec1a4`). Later the same day: "the compaction should fire 10k tokens minimum before, or 3% - so there's always tokens to do something", with the floor capped so small windows are not hurt.

## Why

The warning was `COMPACTION_WARNING_LEAD_TOKENS = 5_000` before the trigger (set in `9a99e95027`, 2026-08-04, when the trigger moved to the full window). On a 1,000,000-token window that is 0.5% of the point, so one tool batch passed the warning and the trigger together and the warning was dropped. A share scales with the window: 30,000 tokens on a 1,000,000-token point.

A share alone gave only 6,000 tokens on a 200,000-token point, and the agent needs room for a few steps to leave its work in a resumable state. So a floor of 10,000 tokens was added, and the floor never takes more than a tenth of a small window.

## The rule

`lead = max(ceil(3% of target), min(10,000, floor(10% of target)))` and `warningBoundaryTokens = target - lead`, where the target is the trigger (or the physical window when automatic compaction is off). The constants are `COMPACTION_WARNING_LEAD_RATIO = 0.03`, `COMPACTION_WARNING_MIN_LEAD_TOKENS = 10_000` and `COMPACTION_WARNING_MIN_LEAD_MAX_RATIO = 0.1`, in `runtime/src/agents/compaction-boundaries.ts`.

| Compaction point | Lead | Warning at |
| --- | --- | --- |
| 32,000 | 3,200 (a tenth, the cap) | 28,800 |
| 100,000 | 10,000 | 90,000 |
| 191,000 (200,000 window, default trigger) | 10,000 | 181,000 |
| 200,000 | 10,000 | 190,000 |
| 333,333 | 10,000 (3% rounds up to the same) | 323,333 |
| 1,000,000 | 30,000 (the share) | 970,000 |

The share rounds up, so the warning is never less than 3% before the point. There is no `Math.max(0, ...)` clamp: the lead never exceeds the target, so the boundary cannot go below zero.

## What changed

- `compaction-boundaries.ts`: `COMPACTION_WARNING_LEAD_TOKENS` is gone (first change), and the lead is the rule above (second change).
- The two boundary reasons lost "fixed" in the first change (`warning:fixed_trigger_lead`, `warning:fixed_physical_window_lead_auto_compaction_disabled`) and, because the lead is now a share with a floor and not only a ratio, are now `warning:trigger_lead` and `warning:physical_window_lead_auto_compaction_disabled`. Nothing reads them; they are diagnostics in `sessions.compaction.get`.
- `ui/src/test/fixtures/sessions-compaction-get.answers.json` (the runtime's captured answers) carries the new `warningTokens` and reason. Capture it again with `ui/scripts/capture-compaction-answers.mts` when the runtime's answer changes.
- `ui/dev-cards/gallery-chat-settings-runtime.ts` draws its sample warning with the same rule, against the sample's trigger. It is inert gallery data, a copy of the runtime's rule for a sample, not the runtime's answer.
- Tests: `compaction-boundaries.test.ts` pins the lead on 32,000, 64,000, 99,999, 100,000, 200,000, 333,333, 400,000 and 1,000,000-token windows and every figure that read `trigger - 5,000`; `context-notices.test.ts` pins the notices for a 200,000, a 1,000,000 and a 32,000-token window; `compaction-settings-read.test.ts` and `compaction-trigger.real-pi.test.ts` carry the new warning points.
- Prose: `docs/technical/runtime/sessions.md` ("Context notices").

## Fallout to know about (accepted by the operator)

- **The 90% notice is dropped on any compaction point below 200,000 tokens.** Notices keep `CONTEXT_NOTICE_WARNING_GAP_RATIO` (5%) of the point below the warning, and the lead is now more than 5% of the point there (10,000 on 191,000 is 5.2%; a tenth on a small window is 10%). Examples: a 200,000-token window at its default trigger of 191,000 has its warning at 181,000 and its marks at 114,600 and 152,800 (the 90% mark, 171,900, is above the ceiling of 171,450); a 50% trigger on 200,000 tokens (110,000) has marks at 66,000 and 88,000 (99,000 is dropped; the warning is at 100,000); a 32,000-token window has the 60% and 80% marks. Only at a point of 200,000 or more do all three marks fit: a 200,000-token point (the "full" trigger, or a context cap of 200,000) has its warning at 190,000 and its 90% mark at 180,000, exactly the ceiling. The gap was left as it is; the warning now has real room, which was the aim.
- The re-arm band (`WARNING_REARM_WINDOW_RATIO`, 5% of the window below the warning) is untouched. It decides when a warned chat may be warned again, not when the first warning comes. It is now narrower than the lead on a small window (a tenth) and about equal on a 200,000-token one; no behaviour changed.
- A first live check of the 3% change (second test instance, a 52,485-token point) showed the warning at 52,096 with its boundary at 50,910, then compaction. The floor change is not yet checked live.
