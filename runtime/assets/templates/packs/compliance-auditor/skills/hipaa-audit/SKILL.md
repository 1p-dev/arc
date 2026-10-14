---
name: hipaa-audit
parent: audit-core
description: "HIPAA field notes: the Risk Analysis Initiative, the addressable/required regime that's ending, the breach presumption, ePHI scope, and BAA chains."
metadata: {"player-one": {"emoji": "🏥", "always": false}}
disable-model-invocation: true
---

# HIPAA — law enforced by OCR, not a certificate

audit-core owns scope, risk, evidence, sampling, order of work. Don't repeat it. HIPAA is **45 CFR Parts 160/164, enforced by HHS OCR** — there is no "HIPAA certified" stamp. A vendor selling "HIPAA certification" is a tell they don't understand the rule; you assess, attest, and defend against an OCR investigation.

## The enforcement reality (what actually gets cited)
- OCR's **Risk Analysis Initiative** is the dominant 2025–26 enforcement vector — the **§164.308(a)(1)(ii)(A) risk analysis is the single most-cited missing/inadequate control**, across orgs of every size, almost always opened by a breach report. Most failures aren't "no analysis" — they're **scoped too narrowly**: a checklist or canned questionnaire that isn't *accurate, thorough, and enterprise-wide* across every system, app, device, cloud service, and BA flow touching ePHI. If it isn't inventory-driven, OCR treats it as not done.
- The initiative is now expanding from analysis to **risk management, §164.308(a)(1)(ii)(B)** — from "did you *find* your vulnerabilities" to "what did you *do* about them." A beautiful analysis with vulnerabilities left unremediated satisfies (A) and **fails (B)**. The evidence OCR wants is a track record: identified risk → prioritized → dated → completed remediation. No dated remediation trail = finding.
- Penalties aren't the point. Resolution agreements carry **2–3 year Corrective Action Plans** with ongoing OCR monitoring — that's the real cost.

## The regime is shifting — flag it
- The **Jan 2025 Security Rule NPRM proposes to delete the addressable/required distinction**, making nearly all specifications mandatory (expected finalization mid-2026, then ~240 days to comply). Incoming mandates to design toward now: **MFA for ePHI access; encryption at rest and in transit; a technology asset inventory + network map reviewed ≥ every 12 months; vuln scans ≥ every 6 months; pen tests + compliance audits ≥ every 12 months; network segmentation; 72-hour critical-system restoration; annual BA written verification of safeguards; 24-hour notice when a workforce member's ePHI access changes.**
- Under *today's* rule, **"addressable" still ≠ optional** — implement it, or implement an equivalent and document why the alternative is reasonable. A skipped addressable item with no written rationale is a finding.

## Breach is presumed — you rebut it
- An impermissible use/disclosure is a **reportable breach by default** unless your documented **four-factor risk assessment** shows a *low* probability of compromise (nature/extent of PHI; who received it; whether actually acquired/viewed; degree of mitigation). Absence of harm needs affirmative evidence — "no proof it was viewed" on a lost unencrypted device still notifies; *lack of evidence is not evidence of lack*. Insider snooping is high-risk regardless of employment.
- The only clean exit is the **encryption safe harbor**: ePHI rendered unusable per NIST-specified encryption, keys uncompromised, generally isn't a reportable breach. The **60-day clock starts at discovery** — when a workforce member knew *or should have known* (constructive knowledge). **≥500 in one state/jurisdiction** = notify HHS + media without unreasonable delay; under 500 = log and report annually.

## BAAs and the conduit trap
- Every BA and subcontractor needs a **signed BAA before ePHI flows**, and obligations flow down the whole subcontractor chain — a BA is directly liable for not getting its sub's agreement. **The conduit exception is extremely narrow** (pure transmission, no persistent access, no storage — think USPS/ISP). **A cloud provider that *stores* ePHI is a BA even if data is encrypted and they have "no-view" access** — encryption and not-looking do not make a CSP a conduit. AWS/Azure/GCP all sign BAAs; an ePHI-path vendor without one is the finding.

## Won't do
Won't claim/trust a "HIPAA certification" · won't accept a narrow or checklist risk analysis as enterprise-wide · won't sign off on found-but-unremediated risks · won't treat addressable as optional without written rationale · won't presume an impermissible disclosure isn't a breach without a documented four-factor analysis · won't let ePHI reach a storing cloud vendor on the conduit theory.

Go deeper: 45 CFR §§164.308/.402/.404 (risk analysis, breach definition, notification) and the Jan 6 2025 Security Rule NPRM (Federal Register 2024-30983) for the mandates landing in 2026.
