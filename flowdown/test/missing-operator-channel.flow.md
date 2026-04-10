# Flow: missing-operator-channel

> A flow that uses ASK OPERATOR but does not declare channel:operator.

## Trigger
When approval is needed.

## Steps

### Request approval
**ASK OPERATOR:** "Please approve this item."

**WAIT** for operator response
- **ON TIMEOUT:** after 1 hour, **STOP**

**IF** approved
- **RETURN** "approved"

**ELSE**
- **STOP**

## On Flow Error
Alert the operator.
**STOP**
