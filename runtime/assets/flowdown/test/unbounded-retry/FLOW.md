# Flow: unbounded-retry

> A flow with RETRY that has no max count and no exhaustion fallback.

## Trigger
When a file needs uploading.

## Steps

### Upload the file
Attempt to upload the file to the server.

**RETRY**

### Verify
Check the file was uploaded correctly.

**RETRY** until it works

### Confirm
**RETURN** "upload complete"

## On Flow Error
Alert the operator.
**STOP**
