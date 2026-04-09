# Flow: infinite-loop

> A flow with a backward GOTO and no exit condition.

## Trigger
When a message arrives.

## Steps

### Step 1: Read the message
Read and acknowledge the message.

### Step 2: Try to process
Attempt to process the message.

**GOTO** step 1

### Step 3: Done
**RETURN** "processed"

## On Flow Error
Alert the operator.
**STOP**
