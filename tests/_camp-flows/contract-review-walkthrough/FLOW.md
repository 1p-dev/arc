# Flow: contract-review-walkthrough

> Walk through a vendor contract one check at a time: the term, the liability cap, the auto-renewal, and the data terms, then give a short plain-English risk summary and a recommendation.

## Description

This flow helps the operator review a vendor contract without missing the things that usually bite later. It goes through the contract one check at a time, in a fixed order, using judgement at each step rather than a rigid rule, and keeps a note of what it found.

It looks at how long the contract runs, how much the vendor's liability is capped at, whether it renews automatically and how much notice is needed to stop that, and what the contract says about data handling. At the end it pulls the findings together into a short, plain-English summary of the risks and a clear recommendation: sign, sign with changes, or do not sign. The flow advises; the operator decides.

## Shape

llm-stepped

## Trigger

Started by the operator with the contract text to review.

## What This Process Needs

- The contract text to review.
- A place to keep the findings from each check so the final summary can use them.

## Business Rules

- The checks are done in order: term, liability cap, auto-renewal, data terms, then summary.
- Each check records a short finding and a concern level: fine, watch, or problem.
- The final recommendation is one of: sign, sign with changes, or do not sign, and must name the concerns behind it.

## Healing

Runtime healing may repair generated-artifact problems that keep this process exactly the same.

### Safe to fix

- The wording of the findings or the summary.

### Warn operator

- Any change to which checks are done or their order.

### Notes

The value is in doing every check in order and being honest about concern levels; the summary is only as good as the checks behind it.

## Steps

### Check the term

Read how long the contract runs and when it starts and ends. Record a short finding and whether it is fine, worth watching, or a problem.

### Check the liability cap

Find the limit on the vendor's liability. Note whether it is reasonable for the value of the deal. Record a short finding and a concern level.

### Check the auto-renewal

Find whether the contract renews automatically, and how much notice is needed to stop it. Record a short finding and a concern level.

### Check the data terms

Find what the contract says about handling and protecting data. Record a short finding and a concern level.

### Summarise and recommend

- Pull the four findings together into a short, plain-English summary of the risks.
- Give a clear recommendation: sign, sign with changes, or do not sign, naming the concerns behind it.
- **RETURN**

## On Flow Error

Note where the review stopped, tell the operator which checks were done, and **STOP**.
