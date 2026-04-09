# Flow: unreachable-step

> A flow where step 3 can never be reached.

## Trigger
When triggered manually.

## Steps

### Step 1: Start
Begin the process.

**IF** ready
- **GOTO** step 2

**ELSE**
- **STOP**

### Step 2: Finish
Wrap everything up.

**RETURN** "complete"

### Step 3: Orphan
This step is never reached by any path.

**RETURN** "unreachable"

## On Flow Error
Log the error and **STOP**.
