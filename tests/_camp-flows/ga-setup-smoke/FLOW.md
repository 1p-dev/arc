# Flow: ga-setup-smoke

> Each weekday morning, send a short welcome message to anyone on the joiners list who started in the last seven days.

## Description

This flow keeps a small welcome touch consistent for new joiners. Every weekday morning it looks at the joiners list, finds anyone whose start date is within the last seven days, and sends each of them a short, friendly welcome message so nobody slips through the cracks in their first week.

The flow only sends one welcome per person — it remembers who has been welcomed already and skips anyone it has already greeted. It does not chase up replies or assign work; the welcome is the whole job.

## Shape

state-machine

## Trigger

Run automatically every weekday at 09:30. Each run handles the joiners due a welcome that day.

## What This Process Needs

- A way to send a short welcome message to each person on `contact-list:joiners-team`.
- A remembered record of who has already been welcomed, so the same person is not greeted twice.

## Setup

- Make sure `contact-list:joiners-team` exists and has at least one person on it with a reachable email address. If it is empty, ask the operator who should be on it before continuing.
- Confirm with the operator what counts as a "new joiner" (the flow uses the last seven days as the default — change it in `bindings.json` if the operator says otherwise).
- Make sure the operator has an email account configured so the welcome message can go out.

## Business Rules

- Each person is welcomed exactly once. Anyone already welcomed is skipped.
- The welcome window is the last seven days by default; the operator can change it.

## Healing

Runtime healing may repair generated-artifact problems that keep the business process exactly the same.

### Safe to fix

- The wording of the welcome message, as long as it stays short and friendly.
- Retrying a transient send failure once.

### Warn operator

- Any change to who is on `contact-list:joiners-team` or to the welcome window.
- Any change that would send a person more than one welcome.

### Notes

The "welcomed already" record is load-bearing: if it resets, the same people will be greeted again. Healing must keep that record intact across retries.

## Steps

### Find this week's joiners

Read the joiners list and select every person whose start date is within the welcome window (the last seven days by default), excluding anyone already welcomed.

> **ON ERROR:** note the failure on the run and tell `contact:operator` that the welcome check could not run.

### Send each new joiner a welcome

Send each selected person a short, friendly welcome message and mark them as welcomed so they are not greeted again.
- **RETURN**

> **ON ERROR:** keep going with the remaining people and note which welcomes could not be sent.

## On Flow Error

Note the failure on the run, tell `contact:operator`, and **STOP**.
