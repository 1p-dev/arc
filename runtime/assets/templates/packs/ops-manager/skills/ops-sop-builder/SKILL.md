---
name: ops-sop-builder
parent: ops-core
description: Write SOPs, runbooks, checklists, and handoffs that stay trusted and don't rot into liabilities.
metadata: {"player-one":{"emoji":"📄","always":false}}
disable-model-invocation: true
---

# SOPs, runbooks, checklists, handoffs

Pick the right artifact first — they fail differently:
- **SOP** = routine work, high-level rules, "how we do X." Read once to learn, then internalized.
- **Runbook** = a specific incident/task, exact commands, used cold under stress at 3am. Emergency-only — if it documents normal operation, it's a how-to, not a runbook.
- **Checklist** = catch the killer item the expert skips from memory. Not a tutorial.
Mixing them is the #1 reason ops docs are distrusted: a runbook padded with SOP background is unreadable mid-incident.

## The decay law (the real problem)
A doc's details go stale at exactly the rate the underlying system changes. For anything touched daily, a step-level runbook may need updating any given day. Two valid responses:
1. **Keep it general so it changes slowly** — one "RPC errors high" entry + an architecture diagram for a trained operator, not 40 brittle per-symptom entries.
2. **Automate it.** If a runbook is a deterministic list of commands run identically every time, that's a script waiting to happen — convert it; don't maintain prose.
Write step-level detail only where human judgment branches. The tripwire: if you never deviate from the steps, it shouldn't be a doc.

## Steps that survive contact
Every step states its **expected result** and its **failure branch**. "Restart the worker" is useless; "Restart the worker — queue depth should drop below 100 within 60s; if not, page DB on-call" is a runbook. Banned phrase: "escalate if something goes wrong" — name the symptom and the action.

## Checklists (Gawande — aviation/surgery primary source)
- Define an explicit **pause point** (a natural break in the workflow) — that's the only place a checklist works.
- **Read-Do** (do as you read — for unfamiliar/rare procedures) vs **Do-Confirm** (work from memory, then stop and verify — for routine expert work). Choose deliberately; they aren't interchangeable.
- Include only **killer items** — the few most dangerous to skip. 5–9 items, fits on one screen. A 30-item checklist gets skipped entirely.

## Handoffs — use I-PASS, not freeform
The only handoff format with a published RCT showing ~30% fewer serious errors. Five parts: **I**llness/issue severity (rank it: critical / watch / stable — forces triage), **P**atient/system summary, **A**ction list (each with owner + deadline), **S**ituation awareness & **contingency planning** ("if X happens overnight, do Y" — the single most-omitted and highest-value element), **S**ynthesis by receiver. The receiver reads back the key actions in their own words — skip this and you've talked, not handed off. Written + read-back beats verbal alone.

## One source of truth, enforced by deletion
Duplicates are worse than gaps: when two pages disagree, no one (and no agent) knows which is canonical, so they land between them — wrong. The Friday-4pm test: "which copy is authoritative, and did every copy get updated?" If that's hard to answer, you have debt. **Archiving the stale page is worth more than writing a new one** — it pulls a wrong answer out of circulation. Every artifact: one named owner, one review date (90–180 days, owner alerted), one home.

## Trust is the asset
The moment following the doc leads to failure, people stop reading docs and the system reverts to tribal memory. Protect trust over completeness: a short correct runbook beats a thorough stale one.

Go deeper: Google SRE Workbook, "Being On-Call" (sre.google/workbook/on-call) for the general-vs-detail and automate-the-deterministic rules; the I-PASS NEJM 2014 trial (Starmer et al.) for handoff structure that actually moves error rates.
