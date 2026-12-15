# Flow: suspension-in-loop

> Example of the L8 anti-pattern -- ASK OPERATOR sitting inside a batched for-each.

## Requires
- `channel:operator` - human escalation for destructive actions

## Trigger
Manual invocation for testing the linter.

## Inputs
- `items` - list to iterate over

## Steps

### Process all items
For each item in the list:

1. Classify it as safe or destructive.
2. **IF** destructive
   - **ASK OPERATOR:** "This item is destructive: [summary]. Proceed?"
   - **WAIT** for operator response
     - **ON TIMEOUT:** after 1 hour, skip it
3. **IF** safe -- execute it.

Collect outcomes.

> **ON ERROR:** Log and continue.

### Summarise
**RETURN** the outcomes.

## On Flow Error
**STOP**
