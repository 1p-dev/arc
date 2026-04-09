# Flow: circular-flow-a

> First flow in a circular reference pair.

## Trigger
When called.

## Steps

### Step 1: Do work
Process the input.

### Step 2: Delegate
**RUN FLOW:** `circular-flow-b`

### Step 3: Finish
**RETURN** "done from A"

## On Flow Error
Alert the operator.
**STOP**
