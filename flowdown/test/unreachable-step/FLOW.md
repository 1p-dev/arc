# Flow: unreachable-step

> A flow where one step can never be reached.

## Trigger
When triggered manually.

## Steps

### Start
Begin the process.

**IF** ready
- **GOTO** Finish

**ELSE**
- **STOP**

### Finish
Wrap everything up.

**RETURN** "complete"

### Orphan
This step is never reached by any path.

**RETURN** "unreachable"

## On Flow Error
Log the error and **STOP**.
