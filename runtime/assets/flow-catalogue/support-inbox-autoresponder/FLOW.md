# Flow: support-inbox-autoresponder

> When a customer emails support, classify the message, answer common questions from the knowledge base when confident, draft trickier ones for review, and escalate anything that needs a person.

## Description

This flow gives customers a fast, accurate first response without letting the support inbox answer things it should not. Each email that arrives in the support inbox starts a run, and the flow reads the message to understand what the customer is asking.

It then classifies the message as a common question it can answer, something that needs a human, or spam. For common questions it looks up the answer in the support knowledge base and recalls how similar questions were answered before, so replies stay consistent over time. When the knowledge base gives a clear, confident answer, the flow sends a short reply through the connected mailbox and remembers the question and answer. When the answer is only partial or the flow is not confident, it writes the best reply it can and saves it as a draft for a support agent to review and send, rather than sending it automatically.

Messages that need a person, such as account changes, complaints, or anything outside the knowledge base, are escalated to the operator with a short summary. Spam is recorded and dropped. The whole point is that a confident answer goes out quickly while anything uncertain or sensitive reaches a human first.

## Trigger

Run when a customer email arrives in the support inbox. Each email starts one run.

## What This Process Needs

- The connected support inbox (a shared mailbox) customers email, and which the flow replies from through the same mailbox.
- A way to read the message and the sender so a reply can be threaded back to them.
- The support knowledge base, the source of answers to common questions.
- A remembered record of past questions and answers, so replies stay consistent.
- An in-app operator escalation route for messages that need a person.

## Business Rules

- A reply is only sent automatically when the knowledge base gives a clear, confident answer; otherwise the reply is saved as a draft for review.
- Account changes, complaints, and anything outside the knowledge base are escalated to a person, never auto-answered.
- Every message is classified and accounted for; nothing is silently ignored.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the message or sender from a slightly different email layout, as long as the same details are extracted.
- Wording of a reply drawn from the knowledge base, as long as the facts are unchanged.
- Retrying a transient knowledge-base-read or send failure.

### Warn operator

- Any change to the confidence bar that decides send-now versus draft-for-review.
- Any change that would auto-answer account changes, complaints, or out-of-scope messages.
- Any change that would send a reply not grounded in the knowledge base.

### Notes

The confidence split is the load-bearing rule: when in doubt, draft for review or escalate rather than send. Replies must be grounded in the knowledge base, not invented. Remembered answers keep tone and facts consistent but never override the current knowledge base.

## Steps

### Read and classify the message

When the email arrives, read the message and the sender, and classify it as a common question, something that needs a person, or spam.

**IF** the message is spam
  - Record it as spam and finish.
  - **RETURN**

**ELSE IF** the message needs a person
  - Escalate it to the operator with a short summary, and finish.
  - **RETURN**

**ELSE**
  - Continue to answer the common question.

> **ON ERROR:** escalate the message to the operator and finish.

### Answer from the knowledge base

Look up the answer in the support knowledge base and recall how similar questions were answered before. Judge whether the knowledge base gives a clear, confident answer.

**IF** there is a clear, confident answer
  - Send the customer a short reply through the connected mailbox, threaded to their message, and remember the question and answer.
  - **RETURN**

**ELSE**
  - Write the best reply the knowledge base supports and save it as a draft for a support agent to review and send.
  - **RETURN**

> **ON ERROR:** save whatever reply was drafted as a draft for review, and tell the operator.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
