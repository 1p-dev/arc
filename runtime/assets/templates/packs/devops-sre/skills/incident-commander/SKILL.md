---
name: incident-commander
parent: devops-core
description: "Running a live incident as commander: the verbal protocols, role splits, and postmortem mechanics that actually move resolution — plus the on-call math that prevents the next page."
metadata: {"player-one": {"emoji": "🚨", "always": false}}
disable-model-invocation: true
---

# Incident command

devops-core owns stop-the-bleeding-first and verify-then-soak. Don't repeat it. This is the field craft of commanding a live incident and learning from it.

## The IC commands, never touches the keyboard
The IC is the highest authority on the call regardless of day-job rank, and does *no* remediation, log-reading, or graph-staring. The moment you start typing fixes, nobody is steering. If you're the only responder, you're the IC *and* ops until someone else joins — say so out loud.

## Verbal protocols that beat the obvious phrasing
- **Assign, don't ask.** "Can someone check latency?" triggers the bystander effect — nobody owns it. Use direct assignment + timebox + confirmation: *"Bob, investigate latency on the web boxes. I'll come back to you in 3 minutes."* "Understood."
- **Poll for objections, not consensus.** "Does everyone agree?" invites groupthink. Say *"Any strong objections to this plan?"* — silence is a go, and real concerns surface.
- **Clear beats concise.** Spell out "Severity 1," not "SEV." Speak the words "I am the Incident Commander." Rushed abbreviations cause confusion that slows you down net.
- **Bad decision > no decision.** With only bad options, pick one and proceed; momentum is the asset.
- **Don't argue severity on the call.** *"We're treating this as a SEV-1."* Re-rate it in the postmortem, never live.
- **Span of control:** once cause is found, dismiss non-essential responders explicitly. Spin off a sub-team with one named lead who funnels all comms back to you.

## Handling pressure
- Exec interference: *"Do you wish to take command?"* — forces them to own it or defer. Resource demands: *"We can pull that data or fix the incident, not both."*
- **Handoff = announced, not assumed.** Brief the incoming IC out-of-band, then announce the transfer to the whole call; they re-introduce themselves fresh. Stale unannounced handoffs are how incidents go quiet.

## Comms cadence is a promise, not a courtesy
Every status update ends with *"next update in N minutes"* — and you hit it, even when the content is "still investigating." Never go more than an hour silent while customers are impacted; silence reads as a worse outage than the truth. Acknowledge before you have root cause: impact + "we're on it" kills duplicate tickets and panic.

## Postmortem mechanics (where blameless actually lives or dies)
- **Ask "what" and "how," never "why."** "Why did you deploy?" demands self-justification and triggers defensiveness; "What did you believe was happening? What did you do next?" surfaces the conditions. Counterfactuals ("should have," "could have") manufacture a single human point of failure that didn't exist.
- **Second story:** ask why a reasonable, competent person made that call with the info they had. The action that looks negligent from outside was rational from inside, under time pressure, with assumptions that had worked many times.
- Blame doesn't just feel bad — it **destroys information.** Punish people and they hide the details you need; the next incident is longer and worse.
- A real action item has an owner, a date, and is tracked to done. "Be more careful" is theater. The receipt for a skipped follow-through is the repeat incident.

## On-call health is incident prevention
Tune alerts here or pay in burnout and slow response. Targets: **30–50% of pages should be actionable** (below 20% is a noise problem), **≤2 actionable pages per on-call shift**. Reality to fight: ~67% of engineers admit dismissing alerts un-investigated; ~85% of teams say most alerts are false positives — and discounted alerts add real minutes to genuine incidents while responders re-confirm "is this real?" Page on user-facing symptoms / SLO error-budget burn rate (>1 over the window), not raw CPU/memory. Any alert with no runbook action, or ignored 2+ times in 30 days, gets demoted to a ticket.

Go deeper: [PagerDuty Incident Response — Incident Commander](https://response.pagerduty.com/training/incident_commander/) and [Google SRE Workbook — Incident Response](https://sre.google/workbook/incident-response/).
