# Flow: perfect

> A flow that should pass every linter rule cleanly.

## Trigger
When the operator requests a status check.

## Inputs
- `target` - the system or service to check

## Requires
- `channel:operator` - human escalation when the target is unreachable

## Healing
This flow is safe for automated healing only when the failure is caused by transient status-check tooling, generated artifact logging, or report formatting.

### Safe to fix
- Retry transient status-check connection failures.
- Repair generated artifact logging, progress reporting, or report formatting if the status-check process stays the same.

### Warn operator
- Notify the operator before changing target selection, operator message wording, timeout policy, retry limits, or final report content.
- Notify the operator if the target system remains unreachable after the specified retries.

### Notes
The healing system must not invent a new target, skip the operator wait, suppress unreachable-system failures, or change the meaning of a failed status check.

## Steps

### Check status
Query the `target` system for its current status.

**IF** the system is unreachable
- **ASK OPERATOR:** "Cannot reach the target. Retry or abort?"
- **WAIT** for operator response
- **ON TIMEOUT:** after 1 hour, abort the status check.
- **STOP**
- **IF** operator says retry
  - **RETRY** up to 3 times
  - **IF** still failing after retries
    - **STOP**
- **ELSE**
  - **STOP**

> **ON ERROR:** log the failure and continue with a degraded check

### Compile report
Summarise the status into a short report including the `target` name and any issues found.

> **ON ERROR:** send a partial report with whatever data was collected

### Deliver
Send the report to the operator.

**RETURN** the completed report

## On Flow Error
Send a brief message to the operator: "Status check failed. Please investigate manually."
**STOP**
