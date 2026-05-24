# Flow: incident-oncall-escalation

> When a monitoring alert arrives, check the runbook and recent incidents, page the on-call responders, act on the first acknowledgement, and escalate to the operator if nobody answers.

## Description

This flow gets a real person onto a problem fast and gives them what they need to start. A monitoring system is set up to send alerts to this flow's web address, and each alert starts a fresh run.

When an alert arrives the flow reads what fired and how serious it looks. It checks the runbook in the operations knowledge base for the matching service and recalls recent similar incidents, so the page it sends already carries the likely cause and first steps. Genuine alerts are sent to the on-call responders together, and the flow acts on whichever responder acknowledges first: that person owns the incident and the others are stood down. Routine or duplicate alerts that do not meet the bar are recorded and not paged, and an alert the flow has already paged for is not paged again.

If nobody acknowledges within the response window, the flow escalates to the operator rather than letting the alert sit unanswered. Either way the incident is recorded and remembered so the next similar alert is better informed. The flow pages and escalates; it does not try to fix the system itself.

## Trigger

Run when a monitoring alert sends an HTTP POST to this flow's web address. Each alert starts a new run.

## What This Process Needs

- A web address the monitoring system can send alerts to.
- A way to read the alert: what fired, the affected service, and how serious it looks.
- The runbook, kept in the operations knowledge base, giving the likely cause and first steps per service.
- A remembered record of recent incidents and which alerts have already been paged, so context is carried forward and nothing is paged twice.
- A way to page the on-call responders together and to read their acknowledgements.
- The operator as the escalation point when nobody acknowledges.

## Business Rules

- Only genuine alerts above the paging bar are paged; routine and duplicate alerts are recorded, not paged.
- The first responder to acknowledge owns the incident; the others are stood down.
- If nobody acknowledges in time, the alert is escalated to the operator, never dropped.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the alert fields from a slightly different layout, as long as the same details are extracted.
- Wording of the page or the escalation, as long as the affected service and severity are unchanged.
- Retrying a transient send failure when paging or escalating.

### Warn operator

- Any change to the paging bar or to who is on the on-call rota.
- Any change that would let an unacknowledged alert go without escalation.

### Notes

The first-acknowledgement rule must be a real race: responders are paged together and the flow acts on whoever genuinely answers first. Escalation on no answer is load-bearing. The remembered incidents inform the page but never replace a real acknowledgement.

## Steps

### Read the alert

When an alert arrives, read what fired, the affected service, and how serious it looks. Decide whether it is a genuine alert worth paging or a routine or duplicate one. Recall whether this alert has already been paged.

**IF** the alert is routine, duplicate, or already paged
  - Record it as seen without paging anyone.
  - **RETURN**

**ELSE**
  - Continue to page the responders.

> **ON ERROR:** note the failure on the run and tell the operator an alert could not be read.

### Page the on-call responders

Look up the runbook for the affected service in the operations knowledge base and recall recent similar incidents. Page the on-call responders together with the alert, the likely cause, and the first steps, and act on the first responder to acknowledge; stand the others down. Remember that this alert has been paged.

> **ON TIMEOUT:** if no responder acknowledges within 15 minutes, escalate the alert to the operator.
> **ON ERROR:** note the failure on the run and escalate the alert to the operator.

### Record the incident

- Record the incident with who acknowledged it (or that it was escalated to the operator) and remember it for next time.
- **RETURN**

> **ON ERROR:** note the failure on the run and tell the operator the incident could not be recorded.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
