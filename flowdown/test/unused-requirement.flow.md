# Flow: unused-requirement

> A flow that declares a capability it never uses.

## Trigger
When a task arrives.

## Requires
- `skill:send-email` - email sending
- `tool:crm` - client record access

## Steps

### Do the work
Complete the assigned task.

> **ON ERROR:** log and escalate.

### Report back
Send a summary of what was done.

**RETURN** the summary

## On Flow Error
Alert the operator.
**STOP**
