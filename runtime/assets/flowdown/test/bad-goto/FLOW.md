# Flow: bad-goto

> A flow with GOTO targets that do not exist.

## Trigger
When a request comes in.

## Steps

### Check the request
Read the request.

**IF** it is urgent
- **GOTO** Urgent handler

### Process normally
Handle the request at normal priority.

**GOTO** Nonexistent step

### Finish
**RETURN** "done"

## On Flow Error
Alert the operator.
**STOP**
