# Flow: website-lead-router

> Each time the website contact form is submitted, read the enquiry, check the CRM for past contact, score it hot, warm, or cold, send hot leads straight to sales, and file the rest.

## Description

This flow makes sure no website enquiry slips through the cracks and that sales hear about the good ones immediately. The website contact form is set up to send each submission to this flow's web address, and every submission starts a fresh run.

On each enquiry the flow reads who got in touch, their contact details, and what they wrote. It looks the person up in the CRM to see whether they have contacted before or are an existing customer, and it remembers people it has seen recently so a repeat enquiry from the same person is recognised. Using the qualification rules in the sales knowledge base, it scores the enquiry hot, warm, or cold based on what they asked for and any history.

Hot leads are sent straight to the sales team with a short summary and the history, so someone can follow up quickly. Warm and cold leads are filed in the CRM with their score for later nurture, and not pushed to anyone. Every enquiry is recorded so the source and outcome can be reviewed. The flow routes and records enquiries; it does not reply to the person itself.

## Trigger

Run when the website contact form sends an HTTP POST to this flow's web address. Each submission starts a new run.

## What This Process Needs

- A web address the website contact form can send submissions to.
- A way to read the submission: who got in touch, their contact details, and their message.
- A connection to the CRM to look up past contact and to file the enquiry with its score.
- A remembered record of people seen recently, so a repeat enquiry is recognised.
- The qualification rules, kept in the sales knowledge base, that decide hot, warm, or cold.
- A way to send hot leads to the sales team at `contact-list:sales`.

## Business Rules

- Only hot leads are pushed to `contact-list:sales`; warm and cold leads are filed for later.
- A repeat enquiry from a recently seen person is flagged as such so it is not treated as brand new.
- Every enquiry is recorded with its score, whatever the outcome.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the submission fields from a slightly different form layout, as long as the same details are extracted.
- Wording of the summary sent to sales, as long as the contact details and score are unchanged.
- Retrying a transient CRM-read or send failure.

### Warn operator

- Any change to the qualification rules or to which scores are pushed to sales.
- Any change that would stop hot leads reaching the sales team.

### Notes

The score decides routing, so when the qualification is unclear the enquiry should be treated as warm and filed rather than pushed or dropped. Recognising repeat enquiries keeps the CRM clean. The flow never contacts the enquirer directly.

## Steps

### Read the submission

When a submission arrives, read who got in touch, their contact details, and their message. If it cannot be read as a contact-form submission, record it as malformed and finish.

> **ON ERROR:** note the failure on the run and finish.

### Look up history and score

Look the person up in the CRM and recall whether they have been seen recently. Read the qualification rules from the sales knowledge base and score the enquiry hot, warm, or cold from the message and any history. Remember this person so a repeat enquiry is recognised.

> **ON ERROR:** treat the enquiry as warm with no history, and continue.

### Route and record

**IF** the enquiry is hot
  - Send `contact-list:sales` a short summary with the contact details and any history.
  - File the enquiry in the CRM marked hot.
  - **RETURN**

**ELSE**
  - File the enquiry in the CRM with its score for later nurture.
  - **RETURN**

> **ON ERROR:** note the failure on the run and tell the operator the enquiry could not be filed.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
