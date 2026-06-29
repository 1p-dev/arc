---
name: security-threat-modeling
parent: security-core
description: "Design-phase threat modeling that finds real flaws: PFDs over DFDs, the boundaries worth modeling, abuse cases, and the overproduce-then-prune discipline scanners can't do."
metadata: {"openclaw": {"emoji": "🗺️", "always": false}}
disable-model-invocation: true
---

# Threat modeling & secure design

security-core owns the four questions, the trust-boundary gate, and model-before-code. Don't repeat it. This is the design-phase craft: building a model that finds flaws, not one that fills a template.

## The model itself

- **Diagram the process flow, not the data flow.** Classic DFDs (entity/store/flow) under-resolve modern systems — a single "calls API" arrow hides auth, retries, and the actual attack surface. Draw what *happens* on each call (authn, authz check, validation, the response path). Boundaries become obvious; threats live in the steps a DFD collapses.
- **Whiteboard first; model-as-code (pytm, Threagile) second, and only to *keep it alive*.** Hand-built YAML/Python is a re-drawing of the architecture that drifts the moment code ships and silently misrepresents reality. Generate from IaC/running config where you can; never hand-maintain a parallel diagram you'll forget to update.
- **Granularity gate: one diagram per feature/service, ~10 elements.** Modeling "the whole app" in one session yields shallow output and fatigue. Decompose L0 → L1 only when density hurts readability.

## STRIDE-per-element, and where it lies to you

- **Per *boundary crossing*, not per box.** In a mesh you can't STRIDE every service. Model the few crossings that matter: the API gateway (external→internal), the service-mesh/inter-service hop, shared data stores & queues, service discovery/config, and the CI/CD that deploys it all. That's where escalation and tampering hide.
- **The composition trap — STRIDE in isolation lies both ways.** A threat flagged on component B may already be mitigated upstream by A (false positive), or a flaw exists only because A *and* C interact (false negative STRIDE never raises). Walk the end-to-end path, not the element list.
- **STRIDE is a prompt, not a checklist — it overproduces on purpose.** Shostack's point: there's no magic that yields the "right" threat list. You overproduce and prune. The real enemies are *recency bias* and the pull toward *fun/exotic attacks* over the boring, likely one. Prune by reachability + asset, not by how interesting the attack is.

## What scanners and STRIDE both miss: abuse cases

- **Write the evil user story for every feature with state or money.** "As an attacker I manipulate the object ID to read another tenant's record"; "I replay the referral/gift-card flow for unlimited credit"; "I use password-reset to enumerate accounts." These are *valid feature use*, so SAST/DAST and STRIDE-on-the-diagram never fire. Business-logic abuse is found by abusing the use-case on paper.
- **Privacy is a different lens — switch to LINDDUN (or LINDDUN GO) when PII flows.** STRIDE has no category for linkability, identifiability, or non-compliance. Don't bolt privacy onto an info-disclosure box; run the privacy pass when the data is personal.
- **Skip DREAD.** Its scores are unrepeatable between people; don't anchor decisions on them. Triage by reachability + business impact (core's rule), not a made-up 1-10.

## Make it continuous (the only version that survives contact with a team)

- **Threat-model the story, not the release.** A re-model is triggered by concrete *security-notable events*: new service/input vector/port, new external dependency, any change to authN/authZ, a deployment-boundary change, or inherited/merged code. No such event → no new model needed.
- **Tag, don't gate.** Devs label suspect changes (`potential-tm-update`); a Curator (senior eng, not necessarily security) decides if the model changes. This is what keeps the model a living document instead of a one-time PDF.
- **LLM-assisted modeling: it enumerates, you adjudicate.** Current models are strong at generating the threat list and weak at trust-boundary judgment — they'll happily flag mitigated paths and miss the composition flaw. Treat LLM output as the overproduced list to prune, never the verdict.

Go deeper: Shostack, *Threat Modeling: Designing for Security* + his "Four Question Frame" and "Magical Approaches to Threat Modeling" posts (shostack.org/blog). Autodesk's **Continuous Threat Modeling** handbook (github.com/Autodesk/continuous-threat-modeling) for the every-story mechanics and Secure Developer Checklist.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
