---
created: 2026-04-23
updated: 2026-04-24
---
# Flow Step Terminator Scoping

`flow_step` previously followed `STOP`, `RETURN`, and `GOTO` keywords regardless of whether they sat on the active execution path. Keywords inside an untaken IF branch or an `ON ERROR` block could terminate or redirect a successful happy path.

## Root Cause

The parser stores flat `keywords.GOTO`, `STOP`, and `RETURN` arrays for a whole step body. The old runtime picked the first global keyword without checking branch ranges or blockquote handler context.

The same class of bug later appeared in the visualiser and linter when inlined handler text was scanned as if it were main-flow text.

## Fix Pattern

- With a `branchId`, scan only that branch's line range.
- Without a `branchId`, ignore keywords whose line is inside any branch range or whose `blockquote` flag is true.
- For visual cards where handler text has already been inlined, strip everything from the handler marker before testing whether the main exit terminates.
- For static `ON ERROR` stripping, remove only the blockquoted handler line and continuation lines, not every later root-level line.

## Related Channel Requirement

`flowdown_run` failed on webchat-only instances because Player One's outbound channel selection only counts external message channels. Internal agent-to-agent Flowdown dispatch should not require an outbound channel. Workarounds are to configure a lightweight external channel, use inline `flow_step`, or patch the runtime with a same-session short-circuit.

## History

- 2026-04-23: Runtime `resolveNext` scoping fixed and unit-tested.
- 2026-04-24: Visualiser and linter variants of the same main-path versus handler-path issue captured.
