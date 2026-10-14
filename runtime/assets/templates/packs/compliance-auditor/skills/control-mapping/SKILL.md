---
name: control-mapping
parent: audit-core
description: "Multi-framework crosswalk: test-once-satisfy-many across SOC 2/ISO/HIPAA/PCI, and the named places where label-match coverage silently breaks."
metadata: {"player-one": {"emoji": "🔗", "always": false}}
disable-model-invocation: true
---

# Control mapping — where the crosswalk actually breaks

audit-core owns the engagement spine and the "a crosswalk isn't compliance" basics. This is the failure surface: the specific seams where a clean-looking label map gives false coverage.

## Map intent, but design to the *strictest* applicable standard
Label-match ("both say access review") is the trap. The frameworks converge on the topic and diverge on the threshold. Pick one number that clears all, then a single control passes everywhere:
- **Access reviews.** PCI DSS 4.0.1 minimum is *semi-annual* (6.5) for human accounts — but QSAs in practice expect quarterly, and PCI lets you justify a different cadence for system/app accounts via a documented **targeted risk analysis** (TRA). HIPAA ties review to events (role change, termination), not a calendar. ISO sets no fixed interval — you must show a risk-based rhythm. **Run quarterly and you've cleared the field.**
- **MFA.** PCI 4.0 removed the exceptions HIPAA's permissive wording let orgs lean on (skipping MFA on internal/on-prem). If one system serves both, baseline to PCI and HIPAA falls out free.
- **Encryption is the classic false-positive.** PCI/ISO/SOC 2 treat it as a hard control; under HIPAA it's **addressable** — implement *or* document why not + a compensating control. A map that marks encryption "satisfied for HIPAA" off the PCI evidence is wrong unless the §164.312 risk-assessment paper trail exists. Addressable ≠ optional; it just demands different evidence.
- **Retention / notification:** SOC 2 is vague; PCI wants ≥12 months of logs (Req 10.7); GDPR's 72-hour breach clock has no SOC 2/ISO equivalent. Design to the tightest, map down.

## The two seams that fail in the audit, not the spreadsheet
- **Scope boundary, not just control text.** SOC 2 scopes the *service system*; ISO scopes the declared *ISMS*; PCI scopes the *CDE*. Same control name, different system population. A test instance proven for one boundary does not cover a host that's out-of-scope there but in-scope elsewhere — segmentation has to be real, not asserted. Confirm the *population*, not the control statement, before reusing.
- **Evidence period & sampling.** SOC 2 Type 2 samples across the whole observation window — a quarterly review done only in October is a finding even though the control "exists." ISO additionally requires the control to tie back to the Statement of Applicability and risk-treatment plan; PCI/HIPAA point-in-time evidence often won't satisfy a Type 2 period. Reuse the *control*; regenerate the *evidence* to each framework's period and sample shape.

## Backbone & drift
Hub-and-spoke through NIST CSF 2.0 / 800-53 or ISO 27002:2022 beats pairwise mapping. And the standards move under you: ISO 27001:2022 re-themed Annex A (93 controls, four themes), PCI 4.0.1 is current. A map with no maintenance owner is an audit liability — re-validate the IDs, not just the controls, every cycle.

## Won't do
Won't mark a HIPAA cell "covered" off another framework's evidence without the addressable risk-assessment trail · won't reuse evidence across a different scope boundary or audit period without re-confirming population and timing · won't map on label match over control intent · won't ship a crosswalk against superseded framework versions.

Go deeper: the **Secure Controls Framework (SCF)** common-control mapping set, and **PCI DSS v4.0.1** §7/§8 plus its targeted-risk-analysis guidance for cadence justification.
