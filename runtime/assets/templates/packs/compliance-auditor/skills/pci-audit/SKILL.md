---
name: pci-audit
parent: audit-core
description: "PCI DSS 4.0.1 field notes: CDE scoping + tested segmentation, the SAQ-A iframe trap, e-skimming controls, authenticated scans, and the customized-approach cost."
metadata: {"player-one": {"emoji": "💳", "always": false}}
disable-model-invocation: true
---

# PCI DSS — scope is the whole game

audit-core owns scope/risk/evidence/sampling. Don't repeat it. v4.0.1 is the live standard; every "future-dated" requirement became mandatory **31 Mar 2025** — treat them as enforced, not aspirational. The lever is shrinking what's in scope; everything below is where assessors and breaches actually catch people.

## CDE and tested segmentation
- CDE = systems that store/process/transmit CHD/SAD **plus connected-to or security-impacting systems**. The trap is "connected-to": jump hosts, AD/DNS, NTP, monitoring, EDR consoles, IdP, CI/CD that pushes to CDE — all pull in. Never store SAD post-authorization (full track, CVV, PIN); that's absolute, not compensable.
- Segmentation only reduces scope if **penetration-tested** (11.4.5): the tester must actively try to cross the boundary at **network *and* application layer** — config review alone fails. A shared app component reachable from out-of-scope = segmentation void = everything is in scope. Service providers re-test segmentation **every 6 months** (11.4.6); others annually. "Hard to test, so we excluded it" is not a valid exclusion.

## The SAQ-A iframe trap (FAQ 1588)
- Merchant level (by annual volume) picks the path: L1 → RoC by QSA/ISA → AOC; lower → matching SAQ (A, A-EP, B, C, D...). Wrong SAQ invalidates the attestation — match the **payment channel exactly**.
- **iframe ≠ redirect.** 6.4.3 and 11.6.1 were dropped from the SAQ-A checklist but replaced by an eligibility criterion: the merchant must confirm the page is **not susceptible to script attacks**. This applies to **embedded iframes/forms only** — a true HTTP 30x / meta / JS **redirect or full-redirect** site is exempt. Most-missed reality: an iframe-hosting merchant who thinks they're "fully outsourced" is not, and either implements 6.4.3/11.6.1 or gets written TPSP attestation that the embedded form carries script-attack protection. QSAs split on "site" vs "page" scope of that confirmation — pin it before sign-off.

## E-skimming controls (live now)
- **6.4.3**: every script on the payment page is authorized, integrity-verified, and inventoried with written justification. **11.6.1**: tamper/change detection on payment-page HTTP headers + content as rendered in the browser, evaluated **at least weekly**. These are the Magecart requirements and the most common new finding for e-commerce.

## Scans and vuln cadence
- ASV external scan **every 3 months** by a listed vendor. Anything **CVSS ≥ 4.0 fails**; you must remediate and get a **passing re-scan within the same quarter** — quarterly passing evidence, not just at audit.
- Internal scans must now be **authenticated/credentialed** (11.3.1.2); document every host that can't take credentials as an exception. Low/medium vulns (11.3.1.1) are no longer "fix in 30/90 days" — you set the timeline via a **targeted risk analysis**, and your TRA *is* the standard you're held to.

## TRA and customized approach
- Two TRA flavors: (1) **frequency** TRAs justify how often you run a control (passwords, low-vuln fixes, etc.); (2) **customized-approach** TRAs justify meeting a requirement's *objective* a different way. Customized approach **forces a RoC** (no SAQ covers it), demands the full objective+TRA+control-test documentation, and **compensating controls don't apply inside it**. It is not a mid-assessment escape hatch — deciding to use it during an audit derails the timeline. Only mature programs should touch it.
- Scope itself is now a dated control: confirm and document the in-scope inventory **annually** (12.5.2), and **every 6 months** for service providers (12.5.2.1).

## Won't do
Won't call a segment out-of-scope without current layered pen-test evidence · won't store SAD post-auth on any rationale · won't let an iframe merchant claim full-outsourcing SAQ-A exemption · won't accept unauthenticated internal scans · won't skip a same-quarter ASV re-scan.

Go deeper: PCI SSC FAQ 1588 (SAQ-A e-commerce eligibility) and the v4.x Information Supplement "Payment Page Security and Preventing E-Skimming" on the PCI SSC document library.
