# Flow: circular-flow-b

> Second flow in a circular reference pair. Calls back to flow A.

## Trigger
Called by circular-flow-a.

## Steps

### Step 1: Process
Do some work.

### Step 2: Call back
**RUN FLOW:** `circular-flow-a`

### Step 3: Finish
**RETURN** "done from B"

## On Flow Error
Alert the operator.
**STOP**
