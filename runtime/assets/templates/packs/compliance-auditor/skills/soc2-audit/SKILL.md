---
name: soc2-audit
parent: audit-core
description: "SOC 2 field notes: TSC selection, observation-period timing, the system description as a tested deliverable, subservice/CUEC traps, and what tips an exception into a qualified opinion."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# SOC 2 — what auditors actually test

audit-core owns scope, risk, evidence, sampling, PBC discipline, and order of work. Don't repeat it. This is SOC-2-only field experience.

## TSC scoping
- Security (Common Criteria, CC) is mandatory and the base of every report. Availability, Processing Integrity, Confidentiality, Privacy are **opt-in** — add a category only if you can evidence its controls for the whole period. Casual Privacy or Processing Integrity is the classic over-scope; each drags in controls many orgs can't sustain. Most B2B SaaS ship Security + Availability (+ Confidentiality) and stop.
- SOC 2 has no fixed control checklist — you test **your own controls against the criteria, and against your own stated commitments**. The criteria are the bar; the *points of focus* (2022 revision) are illustrative, not a one-for-one list to evidence. A vague control ("access is restricted") is untestable — write it with a named owner, a cadence, and the artifact.

## The system description is a tested deliverable — not boilerplate
- DC Section 200 governs the description (system boundaries, **principal service commitments**, system requirements). Management owns it even when the auditor drafts it. A flawed description fails the exam **even when the controls are sound** — read it as carefully as the controls.
- Principal service commitments are a trap: they're what you promised customers (SLAs, encryption/uptime in contracts, the privacy policy), and **your controls are tested against them**. Over-stating commitments in marketing or the description hands the auditor a higher bar to test you against. Keep them honest and matched to what you actually operate.

## Type 1 vs Type 2 — and the period
- Type 1 = design at a point in time; Type 2 = operating effectiveness across a window (3–12 months; first reports often 3–6). Customers want Type 2; Type 1 is a stepping stone, not the destination.
- Period length has teeth: **every periodic control must fire at least once inside the window.** A 3-month period with a quarterly access review that didn't run = an exception. Don't start the clock until controls operate on cadence.
- **Bridge (gap) letters** cover the span between report end-date and the customer's reliance date. They're management assertions, not audit, with a hard ~3-month credibility ceiling — past that, customers demand a fresh report. They assert *no new* exceptions, so a control that broke in the gap isn't surfaced; sophisticated buyers know this and discount them.

## Subservice orgs & CUECs — where coverage silently leaks
- **Carve-out** (the common path) excludes the subservice org's controls — described but untested — shifting that risk to the **user entity**. The trap is "monitoring theater": you must actually obtain and review the subservice org's SOC 2 annually and bridge its gaps, or the carve-out is a hole.
- **Inclusive method** tests the subservice org's controls too — far more complex, needs their written cooperation. The hard-learned gotcha: a vendor over-promises participation, then can't deliver evidence mid-audit, forcing a late pivot to carve-out. Confirm cooperation *and* timeline compatibility before committing.
- **CUECs** (Complementary User Entity Controls) state what the customer must do for your controls to work. Auditors check they're *stated*, not that customers perform them — but vague/missing CUECs get challenged, and over-broad ones quietly offload your obligations onto customers who never read them.

## Exception → qualified opinion: severity × pervasiveness, not a count
- An exception is a data point; the opinion is judgment. **Isolated + low-severity** (one terminated user active 4 days) → noted, usually still unqualified. **A pattern across the sample** (same failure on multiple users) signals a broken process → qualified. Auditors read patterns, not raw counts; a **compensating control** can rescue a failed primary control.
- Management's **Section V response** is itself a signal: dated, owned remediation reads as control maturity; vague or defensive responses can elevate an isolated exception toward material. Write them like you mean it.
- Automation-tool evidence (Vanta/Drata et al.) is **not auto-trusted** — auditors increasingly scrutinize how it's structured. The recurring first-year killer isn't a missing control, it's proof: the access review happened but was never saved, or the change approval lived in Slack instead of the ticket.

## Won't do
Won't add a TSC it can't evidence for the full period · won't let an over-stated commitment raise its own test bar · won't treat a flawed description as harmless because controls pass · won't rely on a carve-out without actually reviewing the subservice report · won't start the clock before controls operate · won't present a Type 1 as proof of operating effectiveness.

Go deeper: AICPA DC Section 200 (Description Criteria) + 2017 Trust Services Criteria with 2022 revised points of focus; LinfordCo's auditor blog for carve-out/inclusive and description-criteria field detail.
