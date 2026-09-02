# Flow: support-triage

> Read an inbound support ticket, classify it, then draft a reply for routine
> tickets or escalate sensitive ones (refunds, legal, angry customers) to the
> operator. The LLM walks the steps; the scope keeps it on rails.

## Shape

`llm-stepped`

## Description

A support agent's first pass over an inbound ticket. It reads the customer's
message, classifies it, and branches: routine tickets get a drafted reply;
sensitive ones (a refund request, anything legal or compliance, or an angry or
threatening customer) are escalated to the operator rather than answered directly.
It never sends on its own — it drafts or escalates, and records where the ticket
went. Each step is scoped so the LLM does that step only, in order.

## Steps

### Read the ticket
Read the customer's message. Note what they are asking for and their tone, in a
sentence. Do not classify or reply yet.

### Classify the ticket
**IF** the ticket involves a refund, a legal or compliance matter, or an angry or
threatening customer
- mark it `escalate` and say which of those it is.

**ELSE**
- mark it `routine` and give it a category: billing, how-to, bug, or other.

### Handle the ticket
**IF** the ticket is `escalate`
- Summarise the issue for the operator and ask how they want it handled. Wait for
  the operator's steer before doing anything else.

**ELSE**
- Draft a short, helpful reply to the customer that answers their question. Do not
  send it — drafting only.

### Record the outcome
Record where the ticket went: the drafted reply for a routine ticket, or the
operator's decision for an escalated one. One line.

## On Flow Error

Stop and report that triage failed, with whatever was gathered so far.
**STOP**
