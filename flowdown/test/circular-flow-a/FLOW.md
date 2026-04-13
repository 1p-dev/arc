# Flow: circular-flow-a

> First flow in a circular reference pair.

## Trigger
When called.

## Steps

### Do work
Process the input.

### Delegate
**RUN FLOW:** `circular-flow-b`

### Finish
**RETURN** "done from A"

## On Flow Error
Alert the operator.
**STOP**
