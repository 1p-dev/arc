# Flow: missing-timeout

> A flow with WAIT keywords that have no ON TIMEOUT.

## Trigger
When approval is needed.

## Steps

### Request approval
**ASK OPERATOR:** "Please approve this item."

**WAIT** for operator response

**IF** approved
- **GOTO** Confirm

**ELSE**
- **STOP**

### Confirm
Send a confirmation.

**WAIT** for the confirmation to be delivered

**RETURN** "approved and confirmed"

## On Flow Error
Alert the operator.
**STOP**
