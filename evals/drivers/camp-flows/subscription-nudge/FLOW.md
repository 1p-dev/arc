# Flow: subscription-nudge

> Each morning, find the customers whose subscription renews in seven days, send each a friendly reminder, and give the operator a heads-up about any high-value renewal so they can reach out personally.

## Description

This flow takes the chore of watching renewal dates off the operator's plate. Once a day it looks at the customer list, finds everyone whose subscription is due to renew in seven days, and sends each of them a short, friendly reminder so the renewal is never a surprise.

High-value customers get a little extra care: as well as the standard reminder, the operator is told about them by name so they can add a personal touch before the renewal lands. Everyone else is handled automatically. The flow only sends reminders and notes; it never charges anyone or changes a subscription.

## Trigger

Run automatically every morning at 08:00. Each run handles the renewals due seven days later.

## What This Process Needs

- The customer renewal data, so it can find who renews in seven days and how much each renewal is worth.
- A way to send a friendly reminder to each customer who is renewing soon.
- A way to give `contact:operator` a short heads-up listing the high-value renewals.

## Business Rules

- A customer is reminded once per renewal, seven days before it is due.
- A renewal counts as high-value when its yearly amount is at or above the high-value threshold.
- The operator heads-up lists only the high-value renewals; routine ones are handled silently.

## Healing

Runtime healing may repair generated-artifact problems that keep this process exactly the same.

### Safe to fix

- The wording of the reminder or the heads-up, as long as the meaning is kept.
- Retrying a transient send failure once.

### Warn operator

- Any change to the seven-day window or the high-value threshold.
- Any change that would send a customer more than one reminder for the same renewal.

### Notes

The seven-day window and the high-value threshold are the load-bearing settings; both should be easy for the operator to adjust.

## Steps

### Find the upcoming renewals

Read the customer renewal data and select every customer whose subscription renews in seven days. Note each one's yearly amount so the high-value ones can be told apart.

> **ON ERROR:** note the failure on the run and tell `contact:operator` the morning check could not run.

### Remind each customer

Send each selected customer a short, friendly reminder that their subscription renews in seven days.

> **ON ERROR:** keep going with the remaining customers and note which reminders could not be sent.

### Tell the operator about high-value renewals

- Gather the customers whose renewal is at or above the high-value threshold and send `contact:operator` one short heads-up listing them by name.
- **RETURN**

> **ON ERROR:** note the failure on the run and try once more to send the heads-up.

## On Flow Error

Note the failure on the run, tell `contact:operator`, and **STOP**.
