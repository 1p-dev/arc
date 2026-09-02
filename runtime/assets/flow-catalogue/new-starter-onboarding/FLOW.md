# Flow: new-starter-onboarding

> When HR starts the onboarding for a new joiner, hand the right tasks to IT, facilities, and payroll at the same time, chase any that go quiet, and tell the manager once everyone has confirmed.

## Description

This flow coordinates the people who need to do something before a new joiner's first day, so nothing is forgotten. HR starts it with the new joiner's details, and the flow reads the onboarding checklist from the HR knowledge base to know which teams must act and what each must do.

It then asks three teams at the same time: IT to set up an account and a laptop, facilities to arrange a desk and a pass, and payroll to add the joiner to the next pay run. Each team confirms when their part is done. The flow waits for all three to confirm, in any order, and keeps a running record of who has finished so a team that already confirmed is never asked again. If a team has not confirmed by the chase point, it is reminded once; if it still has not confirmed by the deadline, the flow tells the manager which parts are outstanding rather than waiting forever.

When all three teams have confirmed, or when the deadline is reached, the flow sends the manager a short summary of what is done and what (if anything) is still open. It only asks people to act and collects their confirmations; it does not do the underlying setup itself.

## Entry Point

Called with:

- `newStarter` (contactId) -- the new joiner, so the welcome note can be addressed to them.
- `manager` (contactId) -- the hiring manager who should get the final summary.
- `role` (string) -- the joiner's role, so each team knows what to set up.
- `startDate` (string) -- the first day, used to set the confirmation deadline.

Example call:
> Start onboarding for the new joiner starting next Monday as a support agent, with their manager copied on the summary.

## What This Process Needs

- The onboarding checklist, kept in the HR knowledge base, listing which teams must act and what each must do.
- A way to ask `contact-list:it-team`, `contact-list:facilities-team`, and `contact-list:payroll-team` to complete their part and to confirm when done.
- A remembered record of which teams have confirmed, so a team is never asked twice and progress survives across replies.
- A way to send the manager the final summary.

## Business Rules

- All three teams are asked at the same time, not one after another.
- A team that has already confirmed is never asked again.
- The manager is always given a final summary, whether every part is done or some are still open at the deadline.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Wording of the requests to each team or of the manager summary, as long as the tasks and who they go to are unchanged.
- Retrying a transient send failure when asking a team or sending the summary.

### Warn operator

- Any change to which teams are asked or what each is asked to do.
- Any change that would close onboarding without telling the manager what is still open.

### Notes

The flow advances only on genuine confirmations from the teams; it must never assume a team is done. The remembered progress is load-bearing so that resuming after a reply does not re-ask a team that already finished.

## Steps

### Read the checklist and ask the teams

Read the onboarding checklist from the HR knowledge base for this role. Ask `contact-list:it-team`, `contact-list:facilities-team`, and `contact-list:payroll-team` at the same time to complete their part for the new joiner and to confirm when done. Send the new joiner a short welcome note with their start date.

> **ON ERROR:** note the failure on the run and tell the manager onboarding could not be started.

### Collect confirmations

Collect each team's confirmation as it arrives, in any order, and remember each one so a team that has already confirmed is not asked again. The flow advances as soon as all three teams have confirmed, and it can pause for a slow team and resume when that team replies.

> **ON TIMEOUT:** if a team has not confirmed within 1 day, remind it once; if all three have still not confirmed within 3 days, carry whatever has been confirmed into the summary rather than holding it open.
> **ON ERROR:** record which confirmations were received and continue to the summary.

### Tell the manager

- Build a short summary of which parts are confirmed and which, if any, are still open.
- Send the summary to the manager.
- **RETURN**

> **ON ERROR:** note the failure on the run and try once more to send the manager the summary.

## On Flow Error

Note the failure on the run, tell the manager, and **STOP**.
