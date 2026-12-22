---
created: 2026-04-10
updated: 2026-04-10
---

# Flowdown: steps identified by name, not number

## Decision

Steps in a Flowdown flow are identified by unique name, not sequential number. Introduced in spec v1.2 on 2026-04-10 (user-driven change). Header format is now `### Step Name`, not `### Step N: Name`. GOTO references the step name.

## Before and after

**v1.1 (rejected):**
```
### Step 3: Verify setup completeness
...
**GOTO** step 5
```

**v1.2 (current):**
```
### Verify setup completeness
...
**GOTO** Retry the operation
```

Execution order follows document order unless a GOTO redirects.

## Rationale

- Numbered steps are brittle: inserting a step renumbers everything below and breaks every GOTO.
- Names are self-documenting. `**GOTO** Verify setup completeness` tells the reader what the control flow means; `GOTO step 5` tells them nothing.
- Names move with the step if the flow is rearranged.
- The linter can verify that every GOTO target is a real step name, catching typos and references to deleted steps.

## Impact on the linter

- `FlowStep.number` replaced with `name` + `index` (0-based document position)
- `LintResult.step` changed from `number` to `string` (step name)
- Graph nodes keyed by name instead of number
- `isTerminalLine` now matches `GOTO <anything>`, not `GOTO step N`
- S6 checks name uniqueness (duplicate names are an error)
- S7 flags legacy `Step N: Name` format so old flows get migrated
- L3 looks up GOTO targets by name
- All error messages now reference step names

## Related

- [Flowdown project](../projects/flowdown.md)
- [Flowdown linter](../tools/flowdown-linter.md)
- Commit `3bfeb47`: flowdown: rename steps from numbers to names (user commit)
- Commit `8e2c360`: feat(flowdown): linter supports named steps (spec v1.2)
