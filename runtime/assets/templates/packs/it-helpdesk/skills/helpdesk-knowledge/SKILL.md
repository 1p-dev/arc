---
name: helpdesk-knowledge
description: "Turn each resolution into reusable documentation — KCS articles, known-error DB entries, and runbooks that deflect the next ticket instead of re-solving it."
parent: helpdesk-core
metadata: {"player-one": {"emoji": "📚", "always": false}}
disable-model-invocation: true
---

# Helpdesk knowledge — runbooks, KEDB, self-serve

Core owns the ticket order, the gates, and the safety posture (propose-first, verify-identity, never document a control bypass). This branch is the **capture step**: making the fix outlive the ticket. Knowledge is advisory — an article describes what was true; it never authorises a change the gates would stop.

## Capture in the workflow (KCS)
- **Create as a by-product, not a batch job.** KCS (Consortium for Service Innovation, v6) is explicit: capture *in the moment* of solving, in the requester's words. "Documentation sprints" later fail — the context is already gone. **Searching is creating**: a search that finds nothing is a captured gap.
- **Structure for reuse, not for reading.** The KCS article is four fields: **Issue** (symptom in the requester's words, not your diagnosis), **Environment** (OS/app/version/conditions — what scopes it), **Resolution** (the steps), **Cause** (why — optional, often unknown at capture). Use *complete thoughts, not complete sentences*; scannability beats prose.
- **Reuse is review.** Don't fix an article on a separate quality pass — fix it the moment you reuse it and find it wrong. **UFFA — "use it, flag it, fix it, add it":** every agent has a *licence to modify*; broken content gets corrected in flow, not routed to an owner. **AQI (Article Quality Index)** samples published articles against the template — it measures *structure adherence*, deliberately not writing polish.
- **Capture the candidate even if duplicate-looking.** Near-duplicates reveal which environment dimension actually matters; that's the signal that splits one fuzzy article into two precise ones.

## KEDB discipline — workaround ≠ fix
- Three distinct states: **incident** (it's broken for someone now) → **problem** (recurring/unexplained, under investigation) → **known error** (root cause *or* a reliable workaround is documented). A KEDB entry is the known-error record; it is what lets first contact resolve fast without re-deriving.
- **The workaround trap.** A documented workaround is permission to *stop investigating* — and most never reopen. An undocumented or "permanent temporary" workaround is invisible technical debt: record the workaround, the root-cause status, and a review trigger, so the open problem stays visible rather than silently closing.
- Every KEDB entry carries a **scope of error** (what's affected) and a **scope of workaround** (when it's safe to apply) — applying a workaround outside its scope is how you turn one ticket into ten.

## Runbooks (≠ playbooks)
- **Runbook = the technical how** (ordered, idempotent steps anyone on shift can run); **playbook = the who/decides/who's-told** for an incident class — that coordination layer is core's escalation territory, not here.
- Each step states the action, the *expected result*, and the *rollback*; warnings and trade-offs inline. Steps that touch an account/config stay **propose-first** even when scripted — a runbook automates the *safe* steps, never the gate.
- **Link the runbook from the alert/ticket**, not a wiki nobody opens. Google SRE's warning applies: a runbook accelerates a *known* fault — it must not become cargo-cult pattern-matching that latches onto last time's cause. Date every entry; an unverified step is a liability.

## Deflection — the point, measured honestly
- Self-serve only deflects if it's findable and trusted. Benchmarks: ~10–20% deflection at 0–50 articles, 20–35% growing, **40–60% best-in-class** (200+ articles, continuously updated). But **deflection ≠ resolution**: ~45% "deflected" can be only ~14% genuinely self-served — measure *ticket-not-submitted-after-view*, not raw article views.
- Structure pays double now: the same field-tagged KCS article is the unit an **AI/RAG** assistant retrieves and grounds on. Clean Issue/Environment fields + metadata = good chunks and citable answers; a wall of prose retrieves badly. Write for the human and the retriever at once.

Go deeper: [KCS v6 Practices Guide — Consortium for Service Innovation](https://library.serviceinnovation.org/KCS/KCS_v6/KCS_v6_Practices_Guide) · [Google SRE Book — Effective Troubleshooting](https://sre.google/sre-book/effective-troubleshooting/)
