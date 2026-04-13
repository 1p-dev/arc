# Flow: retry-with-delay

> A flow that exercises every recognised RETRY delay syntax (v1.6).

## Trigger
When a transient external call might need retrying with a cooldown.

## Requires
- `tool:example-api` - the flaky external API we are retrying against
- `channel:operator` - escalation path when retries are exhausted

## Steps

### Delay via "with a N-unit gap"
Call the example API.

**RETRY** up to 2 times with a 10-minute gap
**IF** still failing after retries
- **ASK OPERATOR:** "API is still down after retries. Intervene?"
- **WAIT** for operator response
- **ON TIMEOUT:** after 1 hour, **STOP**

> **ON ERROR:** escalate with the full error payload

### Delay via "N unit apart"
Poll the status endpoint.

**RETRY** up to 5 times 30 seconds apart
**IF** still failing after retries
- **STOP**

> **ON ERROR:** log and continue with a degraded response

### Delay via "with a N-unit delay"
Verify the batch processed.

**RETRY** up to 3 times with a 1-hour delay
**IF** still failing after retries
- **ASK OPERATOR:** "Batch verification still failing. Please review."
- **WAIT** for operator response
- **ON TIMEOUT:** after 4 hours, **STOP**

> **ON ERROR:** escalate to operator

### No delay (immediate retry)
Quick idempotent check.

**RETRY** up to 3 times
**IF** still failing after retries
- **STOP**

> **ON ERROR:** treat as unrecoverable

### Finish
**RETURN** "retry demo complete"

## On Flow Error
Alert the operator with full context.
**STOP**
