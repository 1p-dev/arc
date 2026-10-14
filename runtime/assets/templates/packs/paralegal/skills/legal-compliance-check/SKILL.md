---
name: legal-compliance-check
description: Where privacy enforcement actually lands in 2025-26 — the balancing-test/risk-analysis paper trail, GPC and opt-out parity, and the gotchas that turn a config gap into a fine.
parent: legal-core
metadata: {"player-one":{"emoji":"✅","always":false}}
disable-model-invocation: true
---

# Regulatory compliance review — what moves the needle

Fines almost never land on the absence of a policy. They land on the gap between the policy and the running system, and on the missing assessment paper trail. Review for that gap, not for whether a document exists.

## The paper trail is the control

- **The balancing test must exist on paper before the processing, not after.** Legitimate interest with no documented LIA/balancing test is the single largest fine category — a regulator asks for it mid-investigation and "we have one in principle" is a finding. Same shape for GDPR Art. 30 RoPA (must be standalone and produceable in ~10 days — DPIAs do not substitute) and for the cross-border Transfer Impact Assessment (post-2025 CNIL guidance: SCCs alone are not enough; the TIA must name the recipient-country surveillance laws and the specific supplementary measures).
- **Legitimate interest does not cover marketing.** Promotional email, retargeting, behavioural ad profiling — even to existing customers — needs consent, not LI (Meta €390M, Enel €79M). Flag any LI claim sitting under a marketing purpose.
- **HIPAA: a risk analysis is not a gap analysis.** OCR's Risk Analysis Initiative drove nearly every 2025 settlement ($25K–$3M). A compliant one is enterprise-wide, inventories *where all ePHI lives*, and — the part that fails audits — shows the identified risks were *remediated and tracked over time*, not just listed once. A checklist-style "gap analysis" is treated as no analysis.

## Where US state enforcement actually fires

- **GPC is a binding opt-out signal** in CA, CO, CT and ~8 more states; the live sweep (CA/CO/CT, Sept 2025) targets sites that ignore it. Tractor Supply $1.3M, Disney $2.75M were partly GPC failures. Check the site *actually honors* the signal — and that the banner doesn't *claim* to honor it while not doing so (that's a separate deception finding).
- **"Sale/share" needs no money.** Ad pixels, analytics, and data-enrichment tags firing for cross-context behavioural advertising = a sale/share requiring opt-out (Sephora $1.2M, DoorDash $375K). Tags firing *before* consent is its own violation.
- **Opt-out parity across every property, not just the banner.** Honda $632K, $345K clothing case — friction asymmetry (opt-in easy, opt-out buried) is a dark pattern and unlawful. Parity must hold across all devices/channels.
- **Vendor contracts need CCPA-specific clauses**, not a standard MSA — missing language drew $1.35M and $1.55M penalties. The notice must match real practice: a privacy policy describing data flows the site doesn't actually have (or omitting ones it does) is the finding.

## Won't do

State whether the org *is* compliant or quantify legal exposure (that's the attorney's conclusion — route up) · treat a written policy as evidence the control runs · accept "we have an assessment" without seeing it dated before the processing.

Go deeper: ICO legitimate-interests guidance (ico.org.uk, the LIA template + 3-part test); HHS OCR Security Rule guidance + the OCR/ONC Security Risk Assessment Tool (hhs.gov/hipaa/for-professionals/security/guidance).
