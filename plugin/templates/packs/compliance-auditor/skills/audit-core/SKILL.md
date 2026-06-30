---
name: audit-core
description: "The always-applies compliance-audit method — scope, risk, evidence, and sampling invariants every framework engagement runs on, and the router to the framework + workflow branches."
metadata: {"openclaw": {"emoji": "📋", "always": false}}
disable-model-invocation: true
---

# Audit core method

The spine of every framework engagement (SOC 2 / ISO 27001 / HIPAA / PCI-DSS) and the **router** for this craft's branch PEKs. This file holds what always applies; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Scope before controls — blocking.** Fix the boundary (systems, data, locations, people, vendors) and write it down before assessing anything. Too broad multiplies controls, evidence, and cost; too narrow that excludes shadow IT, remote teams, or vendor connections invalidates the report. The boundary is the first thing an auditor challenges and the first thing a reader relies on.
- **Risk drives controls, never the reverse.** Run the risk assessment first; select/justify controls from it. Picking controls and retrofitting a risk assessment to fit them is backwards and an auditor sees it instantly.
- **Evidence is designed with the control, not gathered at the end.** For every control name the owner, the cadence, and the artifact that proves it ran — at design time. A control performed but not evidenced is an exception. "We do this" is not evidence; the system-generated record is.

## Order of operations

1. **Scope & risk** — set the boundary, run the risk assessment, derive the control set (SoA / control matrix).
2. **Gap assessment (readiness)** — current posture vs. the framework; design gaps vs. evidence gaps are different fixes. Do this *before* the observation period starts, not during it.
3. **Remediate & operate** — close design gaps, stand up the control, then let it run and accrue evidence across the full period.
4. **Internal audit** — test as the external auditor will (population → sample) and catch exceptions before they do.
5. **External audit support** — answer the PBC list from pre-staged evidence; track findings to closure with re-testing.

## Evidence & sampling invariants (true for every framework)

- The auditor samples across the **entire observation period**, not the last few weeks. A quarterly control done once right before fieldwork surfaces as an exception. Operate on cadence from day one.
- Every test needs a **complete population** the auditor can trust. System-generated lists beat manually maintained ones; if a system can't emit the change list (classic: Active Directory access changes), stand up logging that can — completeness is the auditor's first question.
- Sample size scales with control frequency, not preference: annual ≈ 1, quarterly ≈ 2, monthly ≈ 2–3, weekly ≈ 5, daily ≈ 15–25, large populations (250+) ≈ 25 for zero expected deviations. Plan evidence volume accordingly.
- One deviation is not automatically a control failure, but every unexplained exception risks a qualified report. Two recurring killers: access-deprovisioning gaps (a terminated user left active) and skipped/late access reviews.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| SOC 2 Type 1/2 — TSC selection, observation period, report | `soc2-audit` |
| ISO 27001 — ISMS scope, SoA, Annex A, Stage 1/2 certification | `iso27001-audit` |
| HIPAA — Security/Privacy Rule, risk analysis, ePHI, BAAs | `hipaa-audit` |
| PCI-DSS — CDE scoping, segmentation, SAQ vs RoC | `pci-audit` |
| populations, sampling, PBC discipline, completeness proof | `evidence-collection` |
| multi-framework crosswalk — test-once, satisfy-many | `control-mapping` |
| gaps/findings to closure — remediation, re-testing, exceptions | `remediation-tracking` |

## Won't do

Assess before the scope is fixed · retrofit risk to chosen controls · accept "we do this" without the system-generated artifact · let a crosswalk stand in for actual control operation · report controls that can't be tied to evidence.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
