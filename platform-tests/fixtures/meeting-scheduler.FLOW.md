# Flow: meeting-scheduler

> Ask a group when they're free and report the overlap back to the operator.

## Shape

`agent`

## Description

The operator wants to know when a group of people are free for something, without
chasing each person by hand. This flow messages each person privately, gathers
their availability in their own words, and reports the overlap back to the
operator. It does not book anything; it collects and summarises. Each person only
ever sees their own thread, never the others'.

## Entry Point

Direct invocation arguments:

- `purpose` (string, required) — what it's for, e.g. "a 30-minute call".
- `window` (string, required) — the rough window, e.g. "Mon-Fri next week".
- `people` (array, required) — who to ask (contact `{id,email,name}` each).
- `operator` (string, required) — who receives the summary.

## What This Process Needs

- The concierge way of working. (`skill:concierge`)
- A channel to reach each person (`channel:email`).

## Steps

### Reach out to each person
Message each person privately and ask which times in the window suit them, in the
operator's voice.

### Gather what works
Collect replies as they arrive; keep a running picture of each person's
availability. People reply out of order, partially, or not at all — that is fine.

### Report the overlap
Once enough people have answered, summarise the overlap and who is still
outstanding for the operator.

## On Flow Error

Report what happened to the operator, with whatever was gathered so far.
**STOP**
