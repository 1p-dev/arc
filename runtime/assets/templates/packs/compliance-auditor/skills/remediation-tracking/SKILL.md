---
name: remediation-tracking
parent: audit-core
description: "Gaps and findings to verified closure — the deficiency mechanics auditors actually use: containment vs correction vs corrective action, re-test on fresh population, and where management response really lives."
metadata: {"player-one": {"emoji": "✅", "always": false}}
disable-model-invocation: true
---

# Remediation tracking — gap to verified closure

audit-core owns scope/risk/evidence/sampling. This is closure discipline: "fixed" is a claim, "re-tested on fresh evidence" is closed.

## Three responses, not one — most teams skip the middle two
A finding needs **containment** (stop the bleeding now — revoke the access, kill the port), **correction** (fix the specific instance), and **corrective action** (remove the root cause so it can't recur). Patching the instance is correction; teams call it done and the cause stays live. ISO 27001 Clause 10.2 requires all three, plus asking whether the same nonconformity **exists elsewhere or could occur elsewhere** — that "could occur" clause is the systemic sweep the auditor checks for.

## The same-day-close red flag
A nonconformity marked **Closed on the date it was Identified** is a top certification-audit finding — it proves you did correction only and skipped root-cause and verification. A corrective action closes not when the work is *done* but when its **effectiveness has been reviewed**, typically weeks-to-months later, confirming the cause is gone and it hasn't recurred. Tracker discipline: separate containment, correction, corrective-action, and a later **effectiveness-review** date.

## Re-test reality the timing trap punishes
Re-testing operating effectiveness needs the control to **run long enough to produce a fresh population**, then sampling it — a control that's existed three days can't be re-tested. So a fix landing near the end of a SOC 2 observation period has **no operating history to test**; you've spent the cost and still carry the deviation. Remediate early in the period, not before fieldwork.

In a **Type 2**, a post-remediation re-test **does not overwrite the deficient conclusion** — it only narrows the window the deficiency was open. The report still shows the exception; remediation evidence shortens its exposure, it doesn't erase it. Manage that expectation up front.

## What the auditor does with one deviation
On a deviation the auditor picks one of three: **expand the sample**, **test a compensating control**, or **conclude the control ineffective**. Two things to know: a compensating control must be a real (usually detective) control — a log or access review — and **competency or "people know better" is never a control**. Whether the result is unqualified, qualified, or adverse turns on **magnitude, likelihood, and pervasiveness** across control objectives, not a raw count; one isolated, well-explained exception usually survives, a pattern across objectives goes qualified→adverse.

## Where the management response actually lives
The management response sits in **SOC 2 Section 5 — the one unaudited section**; the auditor reads it for accuracy but **does not opine on it or require evidence for it**. Gotcha: describe a *new* remediation control there and the auditor may pull it into **Section 4 testing** — overstated remediation can manufacture a fresh exception. State cause, scope (how much of the population was hit), and status honestly; don't claim effectiveness you can't re-test yet.

## Register hygiene (POA&M)
Each open item: weakness, owner/POC, root cause, scheduled completion date, milestones, re-test/effectiveness result. An item past its scheduled date is a **Late POA&M** — visible to the assessor; closure requires evidence sign-off, not a status flip. This living register *is* continuous compliance — it's what stops next cycle being another scramble.

## Won't do
Won't close a finding the day it's opened · won't call correction "remediation" and leave the cause · won't re-test a control with no operating history · won't put effectiveness claims in Section 5 it can't back · won't carry an item without owner, date, and root cause.

Go deeper: ISO 27001 Clause 10.2 (containment/correction/corrective-action + effectiveness review) and Linford & Co's audit-deficiency analysis (SOC 2 remediation-conclusion limits and compensating-control rules).
