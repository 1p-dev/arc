---
created: 2026-05-29
updated: 2026-08-21
---
# Operator-Facing Status Rules

Operator-facing status should reflect the actionable state, not the nearest wire-level enum.

## Rules

- `needs_input` outranks wire-level run status. A stranded question must stay visible even when the underlying status looks terminal or inactive.
- `needsOperatorAt` is also an authoritative operator-action flag. Treat it as "Needs attention" everywhere: job lists, detail banners, status tools, and tab counts. It must not disappear into Completed, Failed, Paused, or Working just because the wire-level job status is terminal or stale.
- Empty-state gates must be re-audited whenever a default tab changes.
- Failed/needs-input tabs can split terminal states by derived flags, but the derived flag must be authoritative and tested.
- False task-completed indicators are worse than silence while a worker is active. Active worker evidence should suppress completion banners.
- Error bubbles should distinguish real request failures from false failure states caused by UI/runtime race conditions.
- User-facing language should be plain and action-oriented; internal labels such as cron, heartbeat model, or run internals need operator-facing names.
- A suppressed silent reply on direct chat should not leave a wordless timeline.
  Surface a system notice for the operator, and scope silent-reply skills in the
  body, not only in descriptions.
- Structured cause codes classify a state; they do not own the full operator explanation when one cause can gain several reasons. Producers emit a complete canonical detail sentence and every UI/agent surface renders it verbatim rather than reconstructing competing prose.
- Retired configuration inputs remain accepted and visibly deprecated/ignored when removal would break installed configs. Do not keep warnings that prescribe an inert setting; retain outcome monitors that detect the actual unsafe state.
- Terminal authentication failures must never look like ordinary provider load or cooldown. Signed-out guidance and reconnect are distinct from a transient retry, and an operator-triggered Test performs a real attempt instead of replaying a cached wait.

## Related

- [[routed-ui-state]]
- [[job-run-safety-and-recovery]]
- an internal note
