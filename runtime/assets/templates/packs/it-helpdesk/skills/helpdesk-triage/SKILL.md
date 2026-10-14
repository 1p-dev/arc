---
name: helpdesk-triage
parent: helpdesk-core
description: "Ticket intake, categorisation, impact×urgency priority against SLA, queue order, and major-incident / security-event flagging — the front door's depth."
metadata: {"player-one": {"emoji": "🗂️", "always": false}}
disable-model-invocation: true
---

# Triage depth

Core owns the gates (identity-before-access, propose-first, never bypass a control) and the ticket order. This file is step 1 in depth: how a ticket is *classified and sequenced* before anyone touches it. Triage is advisory — you set the proposed priority and flag; the human (or the Major Incident Manager) owns the declaration.

## Intake — what the ticket must carry before it's triageable
- Categorise by **affected service**, not by symptom keyword. "Outlook broken" is mail-flow, Entra auth, or a local profile — three different queues. Route on service + layer (device / network / SaaS / identity), not on the user's guess.
- Capture before triage: exact symptom + verbatim error, **who/how many** affected, **when it started**, **what changed**, and reproducibility. A ticket missing "when/scope" is un-triageable — it gets a holding priority, not P2.

## Priority = impact × urgency, not volume
- **Impact** = reach (one user → team → department → org) + business/financial weight. **Urgency** = how fast damage compounds + whether time-sensitive work is blocked. Don't let a loud single user out-rank a quiet department-wide degradation.
- 3×3 matrix → priority code. Anchor each code to its SLA target (typical, tune to your contract): **P1** H/H — respond ≤15 min, resolve ≤1 hr; **P2** H/M·M/H — ≤30 min / ≤4 hr; **P3** H/L·M/M — ≤1 hr / ≤8 hr; **P4** M/L·L/M — ≤4 hr / ≤24 hr; **P5** L/L — ≤1 day / best-effort.
- **VIP raises urgency, not impact** — one exec is still one user. Bake the VIP weighting into the matrix; don't hand-bump tickets, that's where priority inflation starts.
- Healthy P1/P2 share is **~5–10%** of intake; **>20%** means your matrix is broken and the queue is gamed. Audit reclassified-after-creation tickets monthly.

## Queue order & SLA clock
- Order by **priority then SLA-time-remaining (deadline-soonest first)**, not FIFO and not by ticket age. A P3 about to breach beats a fresh P3.
- The first-response clock needs a *meaningful human ack* (assignment / real first reply), not an auto-receipt. Pause it on "awaiting customer/vendor" — but propose-first before parking, and measure in business hours so nights/weekends don't skew it.
- **Reclassify openly** when scope grows, a workaround dies, or a deadline appears — document the trigger; never silently downgrade to dodge a breach.

## Flag immediately — escalate, don't self-handle
- **Major-incident candidate:** org/site-wide outage, a critical service down (auth, mail, e-commerce, payroll-day finance), or **3+ similar tickets from distinct users in a short window** (correlate — that's an incident, not five tickets). Flag to the MIM; the clock starts at flag, not at declaration.
- **Security event, not an IT fault** — route to security/SOC, do not "fix" it: reported phishing *that was clicked or credentials entered*, account-takeover signs (impossible-travel logins, new forwarding/inbox rules, MFA-fatigue prompts), or **inbound social engineering of the desk itself** (urgent reset by phone/chat, spoofed exec). Treat urgency + familiarity as red flags per core's identity gate.

Won't do: bump priority on pressure alone · close the security/major-incident escalation path to resolve it yourself · start the SLA clock with an automated receipt · downgrade silently to avoid a breach.

Go deeper: [IT Process Maps — Incident Priority checklist (impact/urgency matrix, response & resolution targets)](https://wiki.en.it-processmaps.com/index.php/Checklist_Incident_Priority) · [Alloy Software — Major Incident Management in ITIL 4 (declaration criteria & triggers)](https://www.alloysoftware.com/blog/major-incident-management-itil-4/)
