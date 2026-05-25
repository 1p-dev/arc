# Flow: refund-request-approval

> When a refund request arrives by email, decide it the safe way: small refunds are approved automatically, medium ones are checked with the operator, and large ones go to a manager, then the customer is told the outcome.

## Description

This flow handles refund requests that come in by email so none slips through and none is approved without the right level of sign-off. When a request arrives, it reads the amount and the reason and sorts it into one of three lanes.

Small refunds, under the auto-approve limit, are approved straight away. Medium refunds are held and the operator is asked to approve or decline. Large refunds, over the manager limit, are sent to a manager for a decision. Once there is a decision, the customer is emailed the outcome in plain, friendly terms. The flow decides and notifies; it does not move any money itself.

## Trigger

Starts when a refund request email arrives in the support inbox.

## What This Process Needs

- The amount and reason from the incoming refund request.
- A way to ask `contact:operator` to approve or decline a medium refund.
- A way to ask `contact:manager` to decide a large refund.
- A way to email the customer the final outcome.

## Business Rules

- A refund under the auto-approve limit is approved without asking anyone.
- A refund at or above the auto-approve limit and below the manager limit needs the operator's approval.
- A refund at or above the manager limit needs a manager's decision.
- The customer is always told the outcome, whether approved or declined.

## Healing

Runtime healing may repair generated-artifact problems that keep this process exactly the same.

### Safe to fix

- The wording of the messages to the operator, the manager, or the customer.
- Retrying a transient send failure once.

### Warn operator

- Any change to the auto-approve limit or the manager limit.
- Any change that would approve a refund without the required sign-off.

### Notes

The two limits are the load-bearing settings and must be easy for the operator to adjust. When in doubt the flow asks rather than auto-approves.

## Steps

### Read the request

Read the amount and reason from the incoming refund request so the right approval lane can be chosen.

> **ON ERROR:** tell `contact:operator` a refund request could not be read and **STOP**.

### Decide small refunds automatically

If the amount is below the auto-approve limit, record the refund as approved and go to telling the customer.

### Ask the operator about medium refunds

If the amount is at or above the auto-approve limit and below the manager limit, ask `contact:operator` to approve or decline the refund, then record their decision.

> **ON TIMEOUT:** leave the refund pending and remind `contact:operator` it is still waiting.

### Ask a manager about large refunds

If the amount is at or above the manager limit, ask `contact:manager` to approve or decline the refund, then record their decision.

> **ON TIMEOUT:** leave the refund pending and remind `contact:manager` it is still waiting.

### Tell the customer the outcome

- Email the customer the final outcome of their refund request in plain, friendly terms.
- **RETURN**

> **ON ERROR:** note the failure on the run and try once more to email the customer.

## On Flow Error

Note the failure on the run, tell `contact:operator`, and **STOP**.
