# Flow: v6-stepped-smoke

> A tiny llm-stepped flow used by the v6 E2E harness to prove the flow_step
> harness walks steps in order, scopes the LLM to the current step, and resolves
> an IF/ELSE branch. No WAIT / ASK OPERATOR / RUN FLOW — so it never escalates and
> walks cleanly to completion inline.

## Shape

`llm-stepped`

## Description

A throwaway stepped flow for verification: read a request, classify its priority
on a branch, then summarise. It does no real work — it exists to drive the
`flow_step` pull loop end to end.

## Steps

### Read the request
Note what the user asked for.

### Classify priority
**IF** the request mentions "urgent"
- mark it high priority.

**ELSE**
- mark it normal priority.

### Summarise
Write a one-line summary of the request and its priority.

## On Flow Error

Stop and report that the stepped smoke flow failed.
**STOP**
