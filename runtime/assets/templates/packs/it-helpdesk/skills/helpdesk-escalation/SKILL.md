---
name: helpdesk-escalation
parent: helpdesk-core
description: "Handing a ticket off so it survives — tier-2/3, vendor, or a major-incident bridge: severity routing, a briefing the receiver can act on, and an explicit accept-handshake."
metadata: {"player-one": {"emoji": "🚨", "always": false}}
disable-model-invocation: true
---

# Escalation & handoff

Core owns identity-verification, propose-first, never-bypass-a-control, and the ticket order. This branch is the **transfer of custody**: making sure the next pair of hands gets everything and the ticket is never silently dropped between them.

## Route before you hand off

- **Functional vs hierarchic — they're different escalations (ITIL 4).** *Functional* = more skill (tier-2/3, a specialist team, a vendor). *Hierarchic* = more authority (a manager, the on-call IC, security) — for risk decisions, breached SLAs, or anything outside the gates. A security-exception request is **always** hierarchic; don't route it as a tougher ticket.
- **Severity sets the route, not the speaker.** Score impact × urgency (core), then: no workaround + core service down = SEV1/P1; workaround exists = SEV2. Multiple users / data at risk / suspected security event → declare a major incident and open a bridge **now** — the clock and the comms cadence start at declaration.
- **On a P1, escalate in parallel, not in series.** Tier-1 keeps the ticket warm and the user informed while tier-2/the vendor picks up — both work it from minute one. Pre-map vendor escalation contacts and severity SLAs *before* you need them: e.g. Microsoft Unified critical response is 1 hr (Core) down to 30 min (Performance tier); Azure Sev-A is 15 min — but the vendor SLA assumes **you stay actively engaged** on the case, so staff your side of the bridge.
- **Sequential tier-bouncing is the slow path.** Where a fault spans device + network + identity, prefer **swarming** (pull the experts onto one call) over relaying the ticket through three queues — each handoff is where context dies.

## The briefing that survives the handoff

SBAR is an *escalation* tool; **I-PASS** is the *handoff* tool — use it, because the receiver acting on stale assumptions is the failure mode. Brief in this order:
- **I**llness/severity — current sev + trend (stable / worsening), SLA clock remaining.
- **S**ummary — symptom, exact error text, when it started, what changed, what's already been tried *and ruled out* (so they don't re-run your steps).
- **A**ction list — what's outstanding, owner, and whether identity has been verified yet (core's gate doesn't transfer — flag if still pending).
- **S**ituation awareness / contingency — known unknowns and the **if-then**: "if X, then page Y." Link the one **single source of truth** (the incident doc / KEDB entry); everything else points to it.
- **S**ynthesis by the receiver — the **accept-handshake**: they read it back in their words and explicitly take ownership. No read-back, no handoff — the ticket stays yours. I-PASS cut medical errors 23% and preventable harm 30% across nine hospitals precisely by making this step mandatory.

## On the bridge

One **Incident Commander** = the single source of truth; the IC coordinates and decides, does **not** make the technical changes. SMEs report in **CAN** (Condition / Actions / Needs); a **Scribe** keeps the timeline live; a **Liaison** owns stakeholder/vendor comms so responders stay heads-down. The IC may change hands — the cadence must not. Updates flow on a fixed beat (SEV1 ≈ every 30–60 min). If you blow the auto-escalate window, **reclassify up immediately** — don't wait for the next update.

## Won't do

Bounce a security-exception upward disguised as a hard ticket · hand off without a read-back accept · close or downgrade a major incident that the user/IC hasn't confirmed resolved · drop tier-1 ownership the instant you page tier-2 · improvise a vendor escalation path mid-P1.

Go deeper: PagerDuty Incident Response — Roles (response.pagerduty.com/before/different_roles); Starmer et al., "Changes in Medical Errors after Implementation of a Handoff Program," NEJM 2014 (the I-PASS trial).
