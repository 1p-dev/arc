# Flow: bad-goto

> A flow with GOTO targets that do not exist.

## Trigger
When a request comes in.

## Steps

### Step 1: Check the request
Read the request.

**IF** it is urgent
- **GOTO** step 5

### Step 2: Process normally
Handle the request at normal priority.

**GOTO** step 99

### Step 3: Finish
**RETURN** "done"

## On Flow Error
Alert the operator.
**STOP**
