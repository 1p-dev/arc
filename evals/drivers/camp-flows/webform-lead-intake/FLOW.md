# Flow: webform-lead-intake

> When someone fills in the website contact form, take the lead in, ignore obvious duplicates, send the hot ones straight to the sales team, and quietly file the rest.

## Description

This flow catches every enquiry from the website contact form so none is missed and the sales team only sees the ones worth chasing. When a form is submitted, the flow checks it is a real, complete enquiry and not a repeat of one that came in recently.

A genuine new enquiry is sized up: clear buying signals make it hot, and a hot lead is sent straight to the sales team so they can follow up while interest is high. Everything else is filed as a normal lead for later. Duplicates and empty submissions are dropped without bothering anyone. The flow sorts and routes leads; it does not reply to the customer itself.

## Trigger

Starts when the website contact form posts a submission to the lead webhook.

## What This Process Needs

- The submitted form fields from the webhook.
- A short memory of recent leads, so a repeat submission can be recognised and dropped.
- A way to send a hot lead to the `contact-list:sales-team` for fast follow-up.

## Business Rules

- A submission missing a name and a way to reply is treated as incomplete and dropped.
- A submission that matches a lead seen within the recent window is treated as a duplicate and dropped.
- A lead with clear buying signals is hot and goes to the sales team immediately; all other genuine leads are filed as normal.

## Healing

Runtime healing may repair generated-artifact problems that keep this process exactly the same.

### Safe to fix

- The wording of the sales-team alert.
- Retrying a transient send failure once.

### Warn operator

- Any change to what counts as a duplicate or to the recent window.
- Any change to what makes a lead hot.

### Notes

The recent window and the hot-lead signals are the load-bearing settings and must be easy for the operator to adjust.

## Steps

### Check the submission

Read the submitted fields. If there is no name and no way to reply, drop the submission as incomplete and **STOP**.

> **ON ERROR:** note the failure on the run and **STOP**.

### Drop duplicates

Compare the submission against the recent leads. If it matches one seen within the recent window, drop it as a duplicate and **STOP**, and remember it either way.

### Route hot leads to sales

If the lead shows clear buying signals, send it to `contact-list:sales-team` for fast follow-up.

> **ON ERROR:** note the failure on the run and try once more to alert the sales team.

### File the lead

- Record the lead as filed so it can be picked up later.
- **RETURN**

> **ON ERROR:** note the failure on the run and **STOP**.

## On Flow Error

Note the failure on the run, tell `contact:operator`, and **STOP**.
