---
name: iso27001-audit
parent: audit-core
description: "ISO 27001:2022 field notes: the SoA-traceability triangle, the 2022 control battleground, the surveillance clock, and the RCA depth that closes a nonconformity."
metadata: {"player-one": {"emoji": "🔒", "always": false}}
disable-model-invocation: true
---

# ISO 27001 — certifying the ISMS, not the controls

audit-core owns scope/risk/evidence/sampling/order. Don't repeat it. ISO 27001 certifies a **management system** (Clauses 4–10); Annex A hangs off it. Certification is won or lost in the clause machinery and in three documents telling one story.

## The traceability triangle auditors trace by hand
The first thing a lead auditor does is walk **risk register → risk treatment plan → SoA** and check they say the same thing. The killers:
- A risk in the register with **no control in the SoA** addressing it, or an SoA control marked applicable that **traces to no risk** — either direction is a critical finding. There's no evidence the approach was risk-driven.
- **SoA copied verbatim from Annex A**, every control "applicable/implemented." Looks complete; collapses the moment the auditor says "show me." The single most common SoA failure.
- An exclusion justified as **"not applicable to our business"** or a blank justification field — automatic finding. Exclusions must cite a risk decision, a scope boundary, or an alternative treatment. (Adding controls *beyond* Annex A is expected, not a gap.)
- SoA version not matching the live risk register. A **static SoA in a changing org** is a red flag — when risks change, the SoA must change.

## The 2022 control battleground
Annex A 2022 = **93 controls, 4 themes** (Org 37 / People 8 / Physical 14 / Tech 34); the 114-in-14-domains structure is **retired — never cite it**. The fight is concentrated in the **11 new controls**, adopted on paper but not evidenced:
- **8.28 Secure coding** — auditor asks for *an actual pull request rejected for a security flaw*, SAST + SCA (dependency-scan) output, and "how do you know your npm/pip packages aren't vulnerable?" A documented standard alone fails; they want proof developers *act* on it.
- **8.16 Monitoring**, **5.7 Threat intelligence**, **8.9 Config management**, **8.23 Web filtering**, **8.12 DLP** — same trap: the policy exists, the running evidence (alerts triaged, feeds consumed, baselines enforced) doesn't.
Coverage is judged **across the audit cycle**, not every control every pass — but a control marked applicable with zero operating evidence is now an exception.

## The surveillance clock
Stage 1 (readiness/docs) → Stage 2 (on-site effectiveness) → **3-year cycle**: surveillance years 1–2, recertification year 3. The 2013→2022 transition is **closed (deadline 31 Oct 2025)** — any 2013 certificate is void; everyone's on 2022. A **major at Stage 2 blocks the certificate**; a **major at surveillance starts a ~90-day correction window — miss it and the certificate is suspended, then withdrawn** (a suspended cert can't be used in sales claims).

## Closing a nonconformity (Clause 10.2) — the depth gate
- **Correction ≠ corrective action.** Correction is the immediate fix (patch the box); corrective action is the process change so it can't recur (stand up patch management). A CAP with only the correction earns a minor.
- **"Human error" is the start of root-cause, not the end.** Stopping there is the classic minor NC. 5-Whys / fishbone down to the process or system flaw, or it reopens.

## Won't do
Won't accept an SoA that doesn't trace to the risk register both ways · won't justify an exclusion as "not applicable to our business" · won't mark a 2022 tech control applicable without running evidence · won't cite the retired 114-control structure · won't close an NC at "human error" or with the correction alone.

Go deeper: ISO/IEC 27001:2022 (Clauses 4–10 + Annex A) and ISO/IEC 27002:2022 (per-control implementation + the attribute/theme tables behind the SoA).
