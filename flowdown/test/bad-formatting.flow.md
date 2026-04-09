# Flow: bad-formatting

> A flow where keywords are not properly formatted with markdown.

## Trigger
When called.

## Steps

### Step 1: Check something
IF the condition is true
  do the thing and STOP

ELSE
  continue

ON ERROR: handle it

### Step 2: Delegate
RUN FLOW: some-flow

RETURN "done"

## On Flow Error
Alert the operator.
STOP
