# Flow: circular-flow-b

> Second flow in a circular reference pair. Calls back to flow A.

## Trigger
Called by circular-flow-a.

## Steps

### Process
Do some work.

### Call back
**RUN FLOW:** `circular-flow-a`

### Finish
**RETURN** "done from B"

## On Flow Error
Alert the operator.
**STOP**
