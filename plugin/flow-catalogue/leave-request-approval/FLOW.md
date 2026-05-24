# Flow: leave-request-approval

> When a staff member emails a holiday request, check it against the leave policy and the team calendar, ask the manager when needed, and email back the decision (booking approved leave into the calendar).

## Description

This flow takes the manual back-and-forth out of booking time off. A staff member emails a holiday request to the leave inbox, saying which dates they want off and what kind of leave it is. The flow reads the request and works out the start date, the end date, and the leave type.

It then checks two things. It reads the company leave policy from the HR knowledge base to see how much notice is required and how much entitlement the request would use, and it checks the team calendar to see whether those dates clash with other people already booked off. It also recalls leave it has approved recently so it does not double-book the same period. Short, in-policy requests with no clash are approved automatically. Anything that breaks policy, overlaps with too many colleagues, or is unusually long is sent to the manager, who is asked to approve or reject it; if the manager does not answer in time, the request is left pending and flagged.

Once a decision is reached, the flow emails the staff member to say whether their leave was approved or rejected and why. Approved leave is booked into the team calendar so everyone can see it, and remembered so later requests are judged against it. Nothing is booked unless the request was approved.

## Trigger

Run when a holiday-request email arrives in the leave inbox. Each request email starts one run.

## What This Process Needs

- The connected leave inbox (a shared mailbox) staff email requests to, and which the flow replies from through the same mailbox.
- A way to read the request: the start date, the end date, and the leave type.
- The leave policy, kept in the HR knowledge base, setting the notice period, entitlement rules, and how many of a team may be off at once.
- The team calendar, to check for clashes and to book approved leave.
- A remembered record of recently approved leave, so overlapping requests are judged consistently.
- An in-app operator approval prompt so the manager can approve or reject borderline requests.

## Business Rules

- Leave is only ever booked into the calendar after it has been approved, automatically or by the manager.
- A request that breaks the leave policy, clashes with too many colleagues, or is unusually long must go to the manager before it can be approved.
- Every requester is told the outcome, whether approved or rejected.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the dates or leave type from a slightly different email layout, as long as the same details are extracted.
- Wording of the decision email, as long as the dates and the outcome are unchanged.
- Retrying a transient calendar-read or email-send failure.

### Warn operator

- Any change to the leave policy thresholds or the clash rule.
- Any change that would book leave that was not approved.
- Any change that would skip telling the requester the outcome.

### Notes

Booking only after approval is the load-bearing rule. When entitlement or clash information cannot be read confidently, the request must go to the manager rather than be auto-approved. The calendar is the single source of truth for who is off.

## Steps

### Read the holiday request

When the request email arrives, read the start date, the end date, and the leave type. If the email cannot be read as a holiday request, email the sender a short note explaining what a request needs to include, and finish.

> **ON ERROR:** note the failure on the run and tell the manager.

### Check policy and the calendar

Read the leave policy from the HR knowledge base and check the team calendar and recently approved leave for clashes. Decide whether the request is in policy with no significant clash, or whether it needs the manager.

**IF** the request is in policy with no significant clash
  - Book the approved leave into the team calendar and remember it.
  - Email the requester that their leave was approved, with the dates.
  - **RETURN**

**ELSE**
  - Continue to ask the manager.

> **ON ERROR:** note the failure on the run and tell the manager.

### Ask the manager to decide

Ask the manager to approve or reject this request, giving them the dates, the leave type, the relevant policy point, and any clashes found, and wait for their decision.

> **ON TIMEOUT:** after 8 hours with no decision, leave the request pending, flag it as awaiting approval, and tell the manager it is still waiting.
> **ON ERROR:** note the failure on the run and tell the manager.

### Record the decision and tell the requester

**IF** the manager approved the request
  - Book the approved leave into the team calendar and remember it.
  - Email the requester that their leave was approved, with the dates.
  - **RETURN**

**ELSE**
  - Email the requester that their leave was rejected, with the manager's reason.
  - **RETURN**

> **ON ERROR:** note the failure on the run and tell the manager.

## On Flow Error

Note the failure on the run, tell the manager, and **STOP**.
