# Flow: v6-agent-smoke

> A tiny agent-shape flow used by the v6 E2E harness to prove `flow_build`
> auto-instantiates the shared concierge backbone (no codegen) and vendors the
> runtime as a real copy.

## Shape

`agent`

## Description

Reach out to a group of people, gather their replies, and report back to the
operator, in the operator's voice. This is a throwaway charter for verification.

## What This Process Needs

- The concierge way of working. (`skill:concierge`)
- A channel to reach each person (`channel:email`).

## Steps

### Reach out
Message each person and collect their replies as they arrive.

### Report back
Summarise what came back for the operator.

## On Flow Error

Report what happened to the operator with whatever was gathered.
**STOP**
