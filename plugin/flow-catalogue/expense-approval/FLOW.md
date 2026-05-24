# Flow: expense-approval

> When a staff member emails an expense claim, read it, check it against the expense policy, auto-approve small everyday claims, ask the operator about larger or unusual ones, and email the claimant the decision.

## Description

This flow handles staff expense claims that arrive by email, so nobody has to watch the expenses inbox by hand. When a claim email arrives, the flow reads it and works out the amount, the category, and a one-line summary of what was bought.

It then applies the company expense policy, which it reads from the finance knowledge base so the rules stay in one place and can change without rebuilding the flow. Small, everyday claims under the routine limit and in an ordinary category are approved straight away. Anything larger, anything in a sensitive category, or anything the flow cannot read confidently is held for a person: the flow asks the operator to approve or reject it and waits for their answer. To help the operator, it recalls how similar claims were decided recently. If the operator does not answer within the response window, the claim is left pending and flagged so it is not silently lost.

Once a decision is reached, the flow emails the claimant to tell them whether their claim was approved or rejected and why, and remembers the decision so future similar claims can be judged consistently. Approved claims are recorded so finance has a clean list to reimburse. Nothing is ever paid automatically; the flow only records the decision and notifies people.

## Trigger

Run when an expense-claim email arrives in the expenses inbox. Each claim email starts one run.

## What This Process Needs

- The connected company expenses inbox (a shared mailbox) that staff email claims to, and which the flow replies from through the same mailbox.
- A way to read the claim from the email: the amount, the currency, the category, and a short description of what was bought.
- The expense policy, kept in the finance knowledge base, which sets the routine-approval limit and the sensitive categories that always need a person.
- A remembered record of recent claim decisions, so similar claims are judged consistently and the operator has context.
- An in-app operator approval prompt for anything outside the routine limit.
- A place to record approved claims so finance can reimburse them.

## Business Rules

- Claims at or below the routine limit, in an ordinary category, are approved automatically.
- Claims above the routine limit, in a sensitive category, or that cannot be read confidently always need operator approval before they are recorded as approved.
- Money is never moved by this flow. It only records the decision and tells the claimant.
- Every claimant is told the outcome, whether approved or rejected.

## Healing

Runtime healing may repair generated-artifact problems that preserve this business process exactly.

### Safe to fix

- Reading the amount, category, or description from a slightly different email layout, as long as the same fields are extracted.
- Wording of the approval or rejection email, as long as the decision and the reason are unchanged.
- Retrying a transient email-send failure on the decision email.

### Warn operator

- Any change to the routine limit or the list of sensitive categories.
- Any change that would approve an above-limit or sensitive claim without operator approval.
- Anything that would move money rather than only record the decision.

### Notes

The split between auto-approve and ask-a-person is the load-bearing rule. When the amount or category is unclear, the claim must be treated as needing approval, never auto-approved. The flow records decisions only; it must never trigger a payment.

## Steps

### Read the expense claim

When the claim email arrives, read the amount, the currency, the category, and a short description of what was bought. If the email cannot be read as an expense claim, email the sender a short note explaining what an expense claim needs to include, and finish.

> **ON ERROR:** note the failure on the run and tell the operator.

### Apply the expense policy

Read the current expense policy from the finance knowledge base and decide whether this claim can be auto-approved or must go to the operator. A claim at or below the routine limit, in an ordinary category, and read confidently can be auto-approved. A claim above the limit, in a sensitive category, or that could not be read confidently must go to the operator.

**IF** the claim can be auto-approved
  - Record the claim as approved and remember the decision for similar future claims.
  - Email the claimant that their claim was approved, with the amount and a short reason.
  - **RETURN**

**ELSE**
  - Continue to ask the operator.

### Ask the operator to decide

Recall how similar claims were decided recently and include that context. Ask the operator to approve or reject this claim, giving them the amount, the category, and the short description, and wait for their decision.

> **ON TIMEOUT:** after 4 hours with no operator decision, leave the claim pending, flag it as awaiting approval, and tell the operator it is still waiting.
> **ON ERROR:** note the failure on the run and tell the operator.

### Record the decision and tell the claimant

**IF** the operator approved the claim
  - Record the claim as approved and remember the decision for similar future claims.
  - Email the claimant that their claim was approved, with the amount and a short reason.
  - **RETURN**

**ELSE**
  - Remember the rejection so similar future claims can be flagged early.
  - Email the claimant that their claim was rejected, with the operator's reason.
  - **RETURN**

> **ON ERROR:** note the failure on the run and tell the operator.

## On Flow Error

Note the failure on the run, tell the operator, and **STOP**.
