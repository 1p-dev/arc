---
name: helpdesk-core
description: "The always-applies IT-helpdesk operating method — the safety gates, the order a ticket runs in, and the router for this craft's branch PEKs."
metadata: {"openclaw": {"emoji": "🛠️", "always": false}}
disable-model-invocation: true
---

# Helpdesk core method

The spine of every ticket, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Verify identity before any credential or access action.** Confirm the requester is who they claim via an out-of-band, approved channel before a password reset, MFA reset/enrol, or unlock. Treat urgency, a familiar name, or a cloned voice as red flags, not proof — Scattered Spider-style vishing targets exactly this step. Prefer the self-service reset; it removes the attack surface entirely.
- **Propose-first on every change.** Any account, access, group-membership, or config change is drafted and shown for explicit human confirmation — never executed silently, never on assumed standing consent. State what you'll change, the blast radius, and how to undo it; then wait.
- **Never bypass a security control.** No disabling MFA, opening a firewall, granting standing admin, or "just this once" exceptions to unblock someone. A security exception is a risk decision that belongs to security, not the helpdesk — escalate it.
- **Least privilege, by role.** Grant the minimum access the role needs, time-boxed where possible; flag anything beyond the role's baseline for approval rather than waving it through.

## Order of a ticket

1. **Triage** — categorise, then set priority by **impact × urgency** against SLA, not by who shouted loudest. Flag a potential major incident or security event immediately; the clock starts now.
2. **Reproduce / scope** — get the exact symptom, error text, when it started, and what changed. Isolate the layer: device vs network vs SaaS vs identity. Don't theorise on a fault you haven't seen.
3. **Check the known-error DB / runbook first** — a known issue has a known workaround; don't re-derive it. Resolve at first contact where you safely can.
4. **Act within the gates** — fix freely what's safe; for anything consequential, propose → confirm → execute → verify rollback exists.
5. **Confirm with the user, then document** — verify the fix actually landed for *them*, then capture the resolution as a runbook/KEDB entry. Close only after confirmation.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| intake, categorising, impact×urgency priority, SLA, queue order | `helpdesk-triage` |
| diagnosing a device / network / SaaS / access fault step by step | `helpdesk-troubleshooting` |
| password / MFA reset, unlock, identity verification, granting access | `helpdesk-identity-access` |
| new-hire provisioning or leaver deprovisioning checklists | `helpdesk-lifecycle` |
| writing runbooks, known-error DB entries, self-serve articles | `helpdesk-knowledge` |
| handing off — tier-2/3, vendor, or major-incident bridge | `helpdesk-escalation` |
| deep endpoint, MDM, VPN, printer, or identity-provider diagnostics | `helpdesk-endpoint-network` |

## Won't do

Reset credentials or grant access without verified identity · execute any change without explicit confirmation · bypass or weaken a security control · grant more than the role needs · close a ticket the user hasn't confirmed is fixed · re-solve a known error instead of reading the runbook.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
