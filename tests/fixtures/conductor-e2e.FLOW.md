# Flow: conductor-e2e

> A tiny two-step llm-stepped flow used to prove the spawned conductor cutover end to end.

## Description

A minimal llm-stepped flow with two linear steps. It exists only to exercise the conductor backbone through the real tools: the driver starts it, the conductor injects each step into the driver's session, the driver reports each step done, and the run completes. It contacts no one and has no side effects.

## Shape

llm-stepped

## Entry Point

Called with:

- `requester` (string) -- a label for who made the request.

Example call:
> Run the conductor end-to-end check for the finance team.

## Healing

Runtime healing may repair generated-artifact problems that preserve the two-step shape.

### Safe to fix

- The wording of the greeting or the summary, as long as both steps still run in order.

### Warn operator

- Any change that adds a side effect or contacts anyone (this flow must stay inert).

### Notes

This flow exists only to exercise the conductor loop; it must contact no one and have no side effects.

## Steps

### Greet the requester

Write a short, friendly greeting acknowledging the request. Do only this, then report it done.

### Summarise and finish

Write a one-line summary that the request was handled, then finish.

- **RETURN**

> **ON ERROR:** return a failure result naming the problem.

## On Flow Error

Return a failure result naming the problem and **STOP**.
