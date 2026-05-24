# Flow: invoice-chaser

> Every weekday morning, find overdue invoices in the accounts system, send polite reminders for routine ones, ask the operator before chasing large or sensitive accounts, and send finance a digest.

## Description

This flow keeps on top of unpaid invoices so finance does not have to chase them by hand. Every weekday morning it looks in the accounts system for invoices that are now overdue and works through them one by one.

For each overdue invoice it decides how far overdue it is and how to handle it. It remembers which invoices it has already chased and when, so the same client is never nagged twice in the same week. Routine overdue invoices below the sensitive threshold get a polite reminder emailed to the client, written in the tone set out in the collections playbook in the finance knowledge base. Large balances, key accounts, or anything already disputed are never chased automatically: the operator is asked first and the flow waits for their decision before sending anything.

When it has worked through the list, the flow emails finance a single digest: how many reminders were sent, which accounts were held for the operator, and the total value outstanding. It never changes an invoice or takes a payment; it only sends reminders and reports.

## Trigger

Run automatically every weekday at 9:00. Each run looks at the invoices that are overdue at that time.

## What This Process Needs

- A connection to the accounts system to read overdue invoices: the client, the amount, the due date, and whether the invoice is disputed.
- The collections playbook, kept in the finance knowledge base, which sets the reminder tone and the sensitive-account threshold.
- A remembered record of which invoices were chased and when, so none is chased twice in the same cycle.
- A connected mailbox to send client reminders from, addressed to the client on each invoice.
- An in-app operator approval prompt for chasing large or sensitive accounts.
- Send the end-of-run digest to the finance team at `contact-list:finance`.

## Business Rules

- A client reminder is only ever sent for a routine, below-threshold invoice, or after the operator has approved chasing that account.
- No invoice is chased twice within the same cycle.
- The flow never edits an invoice, marks it paid, or takes a payment. It only sends reminders and reports.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the invoice fields from a slightly different layout, as long as the same details are extracted.
- Wording of the reminder or the digest, as long as the amounts and due dates are unchanged.
- Retrying a transient read or send failure.

### Warn operator

- Any change to the sensitive-account threshold or the once-per-cycle rule.
- Any change that would let a large or sensitive account be chased without operator approval.
- Anything that would edit an invoice or take a payment.

### Notes

The threshold split and the once-per-cycle memory are load-bearing: they stop the flow over-chasing or double-chasing. When it is unclear whether an account is sensitive, treat it as sensitive and ask the operator. The digest is informational only.

## Steps

### Fetch the overdue invoices

On each run, read the currently overdue invoices from the accounts system: the client, the amount, the due date, and whether the invoice is disputed. If there are none, send `contact-list:finance` a short "nothing overdue" note and finish.

> **ON ERROR:** note the failure on the run and tell `contact-list:finance` the morning run could not read the accounts system.

### Decide how to handle each invoice

Read the collections playbook from the finance knowledge base. For each overdue invoice, recall whether it was already chased this cycle and decide how to handle it.

**IF** the invoice was already chased this cycle
  - Record it as already handled and move on to the next invoice.

**ELSE IF** the invoice is routine and below the sensitive threshold and not disputed
  - Send the client a polite reminder from the connected mailbox, and remember that this invoice was chased today.

**ELSE**
  - Hold the invoice for the operator and ask whether to chase this account, waiting for their decision; on approval, send the reminder and remember it; on rejection, record it as held.

> **ON TIMEOUT:** after 6 hours with no operator decision on a held account, leave it unsent, record it as awaiting approval, and include it in the digest.
> **ON ERROR:** record the failure against that invoice and continue with the next one.

### Send the finance digest

- Tally how many reminders were sent, how many accounts were held for the operator, and the total value outstanding.
- Send `contact-list:finance` a single digest with those figures and the held accounts listed by client.
- **RETURN**

> **ON ERROR:** note the failure on the run and tell `contact-list:finance` the digest could not be sent.

## On Flow Error

Note the failure on the run, tell `contact-list:finance`, and **STOP**.
