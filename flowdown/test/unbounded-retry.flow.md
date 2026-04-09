# Flow: unbounded-retry

> A flow with RETRY that has no max count and no exhaustion fallback.

## Trigger
When a file needs uploading.

## Steps

### Step 1: Upload the file
Attempt to upload the file to the server.

**RETRY**

### Step 2: Verify
Check the file was uploaded correctly.

**RETRY** until it works

### Step 3: Confirm
**RETURN** "upload complete"

## On Flow Error
Alert the operator.
**STOP**
