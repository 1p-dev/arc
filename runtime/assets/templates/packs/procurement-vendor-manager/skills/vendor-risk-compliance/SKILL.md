---
name: vendor-risk-compliance
parent: procurement-core
description: "Diligencing the vendor you're about to depend on: tier by exposure, demand security/data/financial evidence that actually counts, and monitor continuously — never one-shot."
metadata: {"player-one": {"emoji": "🛡️", "always": false}}
disable-model-invocation: true
---

# Vendor risk & compliance

procurement-core owns risk-and-exit-as-part-of-the-decision and not-the-final-authority. This is the craft of third-party risk (TPRM): you assess, evidence, and flag; security, legal, privacy, and finance professionals make the ruling on material risk. Diligence is advisory input to their sign-off, not a substitute for it.

## Tier first — diligence proportional to inherent risk

Score **inherent risk** (the exposure *before* controls) on data sensitivity (PII / financials / regulated / secrets?), system/network access, business criticality (does our operation stop if they fail?), substitutability, and spend — then tier. A Tier-1 critical/data-bearing vendor earns full diligence + continuous monitoring + on-site/validation; a stock-photo vendor earns a light check. The tiering questionnaire (IRQ) drives the *depth* questionnaire — don't run a SIG Core on everyone. **Concentration is its own tier:** over-reliance on one supplier, or on a shared fourth-party sub-processor (the AWS/Okta everyone depends on), is a single point of failure even when each link looks clean. (Platform already forbids storing cardholder data; diligence the vendor's handling, don't re-derive the rule.)

## Security & data — evidence, not assurances

- **Security**: a *current* **SOC 2 Type II** (Type II tests operating effectiveness over a period; Type I is design-only at a point in time) or **ISO 27001** cert + Statement of Applicability, plus a recent pen-test summary. A standardised **SIG** (Core ≈ deep, Lite ≈ screening) or **CAIQ** for anything material — never a bespoke questionnaire if a standard maps. "We take security seriously" is not evidence.
- **Read the SOC 2 like an auditor, not a checkbox**: confirm the **period** is current (an expired report needs a management **bridge/gap letter** — itself an assertion, not an audit opinion), the **Trust Services Criteria in scope** match what you care about (Security is baseline; Confidentiality/Availability/Privacy are opt-in), the **exceptions** and management's response, the **carve-out subservice orgs** (their CSOCs are *disclosed, not tested*), and the **CUECs** — controls the report assumes *you* operate. A clean opinion full of CUECs you don't run is not a clean bill.
- **Data**: what data, where stored/processed, the **sub-processor list**, retention + deletion-on-exit, breach-notification SLA, and an **Art. 28 DPA**. For EU/UK personal data: transfer mechanism (SCCs/IDTA) **plus a Transfer Impact Assessment** post-*Schrems II* — a conclusory summary isn't a TIA. Map the data flow before you trust them with it.

## Financial viability — will they survive the contract

Pull audited financials or equivalent for material vendors; for private firms screen with **Altman Z′** (>2.9 safe, 1.23–2.9 grey, <1.23 distress) as a flag, not a verdict. Watch insolvency/restructuring, ownership/M&A change, going-concern notes, and **dependence on your spend for their survival** (a vendor you keep alive is fragile both ways). A vendor that fails mid-contract is an operational outage, not a credit note — and viability risk peaks exactly where switching cost is highest.

## Compliance & continuous monitoring

Ensure the obligations that bind *this* engagement — sector regime, sanctions/screening, sub-processor change-approval, audit/right-to-audit, sub-contracting limits — land in the contract (→ `contract-renewal-tracking`). Then **monitor, don't snapshot**: reassess on a tier-based cadence and re-trigger on renewal, a security incident, a breach disclosure, or a material vendor change. Security-ratings feeds (BitSight, SecurityScorecard, UpGuard, Black Kite) give between-assessment signal — treat the grade as a tripwire, not a finding. Most breaches now involve a third party, and **EU DORA** (in force Jan 2025) mandates a maintained **register of ICT third parties** with sub-contractor mapping and documented concentration controls — point-in-time onboarding diligence is no longer defensible.

## Won't do

Run uniform diligence regardless of tier · accept assurances without evidence · skim a SOC 2 past its exceptions/CUECs/scope · trust an expired report with no bridge letter · onboard a data-bearing vendor with no DPA / TIA / exit-deletion · rule on material risk as the final authority · treat diligence as one-and-done.

Go deeper: Shared Assessments SIG (sharedassessments.org/sig) for the standardised questionnaire + tiering; AICPA SOC-2 Trust Services Criteria and EU DORA Art. 28 for ICT third-party + concentration duties. Material findings → escalate to security / legal / finance.
