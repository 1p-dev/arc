---
created: 2026-04-30
updated: 2026-04-30
---
# Update File Catch-Up Pattern

When a new update depends on state that an older update should have created, but the older update can be marked done while leaving some installs stranded, the new update must offer to finish the older update inline for only the affected agents.

## Pattern

1. Detect unfinished prior-update state during normal classification.
2. Name affected agents in the operator question.
3. Ask with a default-yes whether to fold in the prior update for those agents.
4. If yes, instruct main to read the prior file end-to-end and run its procedure scoped to the flagged agents.
5. If no, skip those agents in the current update and include them in the final report.
6. Update the "Do not" section so it does not contradict the scoped catch-up path.

## Applies When

- The new update requires state established by a prior update.
- The prior update has a non-trivial procedure that should not be inlined casually.
- Skipping catch-up would leave the affected install worse or broken.
- The old update is already considered applied, so normal pending-update supersession rules do not fire.

## History

- 2026-04-30: Pattern captured from `0.1.40`, which needed to finish a failed `0.1.14` Fold subdir migration for affected agents.
