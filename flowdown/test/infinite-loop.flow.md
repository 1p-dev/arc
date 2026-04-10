# Flow: infinite-loop

> A flow with a backward GOTO and no exit condition.

## Trigger
When a message arrives.

## Steps

### Read the message
Read and acknowledge the message.

### Try to process
Attempt to process the message.

**GOTO** Read the message

### Done
**RETURN** "processed"

## On Flow Error
Alert the operator.
**STOP**
