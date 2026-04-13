# Flow: undeclared-skill

> A flow that calls RUN SKILL without declaring the skill in ## Requires.

## Trigger
When called.

## Steps

### Send notification
Tell the user their task is done.

**RUN SKILL:** `send-email`

**RETURN** "done"

## On Flow Error
Alert the operator.
**STOP**
