# Flow: missing-timeout

> A flow with WAIT keywords that have no ON TIMEOUT.

## Trigger
When approval is needed.

## Steps

### Step 1: Request approval
**ASK OPERATOR:** "Please approve this item."

**WAIT** for operator response

**IF** approved
- **GOTO** step 2

**ELSE**
- **STOP**

### Step 2: Confirm
Send a confirmation.

**WAIT** for the confirmation to be delivered

**RETURN** "approved and confirmed"

## On Flow Error
Alert the operator.
**STOP**
