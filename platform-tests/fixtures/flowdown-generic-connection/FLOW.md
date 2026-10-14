# Flow: {{FLOW_NAME}}

> Fetch two independent scheduling snapshots together and return both.

## Shape

`state-machine`

## Description

This disposable verification flow checks that one connected scheduling service can serve two independent read-only availability requests started together. It never creates, changes or deletes calendar data.

## Entry Point

Called with:

- `correlation` (string, required) -- a test-run label that is returned with the result.

Example call:

> Run the connected scheduling queue check with a unique correlation label.

## What This Process Needs

- One connected Player One test scheduling service with read-only scheduler access.

## Healing

### Safe to fix

- Generated artifact defects that preserve this read-only comparison, its two concurrent requests and its complete returned results.

### Warn operator

- Any proposed change to connection access, request paths, concurrency, external side effects or returned results.
- Repeated connection or service failures.

### Notes

This is a disposable verification flow. It must never create, change or delete calendar data, expose connection material, or turn either availability check into a prerequisite for the other.

## Steps

### Check both availability views together

Start two independent availability checks together through the connected scheduling service. Keep the complete status and returned availability from each check. Do not turn one request into a prerequisite for the other.

### Return the comparison

Return the correlation label and both complete availability results. Do not expose credentials, tokens or authorisation headers.

## On Flow Error

Return a failure result that names the failed availability check without exposing connection material, then **STOP**.
