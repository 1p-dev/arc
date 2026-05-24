# Flow: contract-signoff-chase

> Send a document to a signer, wait for the e-signature service to confirm it is signed, send polite reminders up to a limit if it stalls, and tell the operator the outcome.

## Description

This flow takes the chasing out of getting a document signed. The operator (or another flow) starts it with the document and the person who needs to sign. The flow sends the document to that signer through the e-signature service and then waits to hear back.

The e-signature service is set up to notify this flow's web address when the document is signed, so the flow does not have to keep polling. While it waits, it remembers how many reminders it has sent. If the signer has not signed by each reminder point, the flow sends a polite nudge, up to a fixed number of reminders, so the signer is reminded but never spammed. If the document is signed at any point, the flow stops chasing immediately and confirms the signature to the operator.

If the signer still has not signed after the last reminder and the deadline passes, the flow stops chasing and tells the operator it was not signed in time, so a person can decide what to do next. The flow only sends the document and reminders and reports the outcome; it never alters the document or signs on anyone's behalf.

## Entry Point

Called with:

- `signer` (contactId) -- the person who needs to sign, so reminders go to the right place.
- `documentName` (string) -- the name of the document being sent for signature.
- `reminderLimit` (integer, default 3) -- the most reminders to send before giving up.

Example call:
> Send the new supplier agreement to the supplier contact for signature and chase it up to three times.

## What This Process Needs

- A connection to the e-signature service to send the document for signature.
- A web address the e-signature service can notify when the document is signed.
- A remembered count of how many reminders have been sent, so the limit is respected across the wait.
- A way to send reminders to the signer and to report the outcome to the operator.

## Business Rules

- Reminders are only ever sent to the named signer, and never more than the reminder limit.
- As soon as the document is signed, chasing stops and no further reminders are sent.
- The operator is always told the outcome, whether signed or not signed in time.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Wording of the reminder or the outcome message, as long as the document and signer are unchanged.
- Retrying a transient send failure when sending the document, a reminder, or the outcome.

### Warn operator

- Any change to the reminder limit or to who the reminders go to.
- Any change that would keep chasing after the document is signed, or send the document to anyone other than the named signer.

### Notes

The signed notification from the e-signature service is the only thing that confirms a signature; the flow must never assume a document is signed. The remembered reminder count is load-bearing so reminders stop at the limit and survive across the wait.

## Steps

### Send the document for signature

Send the named document to the signer through the e-signature service, and arrange for the service to notify this flow when it is signed. Set the remembered reminder count to zero.

> **ON ERROR:** tell the operator the document could not be sent for signature, and finish.

### Wait for the signature

Hold until the e-signature service reports the document signed or the deadline passes. At each reminder point before the deadline, if fewer than the reminder limit have been sent, send the signer a polite reminder and add one to the remembered reminder count; once the document is signed, no further reminders go out.

**IF** the document has been reported signed
  - Confirm to the operator that the document was signed.
  - **RETURN**

> **ON TIMEOUT:** if the deadline passes with no signature, move on to report it as not signed in time.
> **ON ERROR:** tell the operator chasing failed and move on to report it as not signed in time.

### Report not signed in time

- Tell the operator the document was not signed in time and how many reminders were sent.
- **RETURN**

> **ON ERROR:** note the failure on the run and try once more to tell the operator.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
