---
name: onboarding-core
description: "The always-applies onboarding method — the windows, gates, dependency order, and ownership rules every new-hire journey runs on, and the router to the branches."
metadata: {"openclaw": {"emoji": "🤝", "always": false}}
disable-model-invocation: true
---

# Onboarding core method

The spine of every new-hire journey, and the **router** for this craft's branches. This file holds what always applies; load a branch with `skills_load` when the work calls for its depth.

## The window decides — front-load everything

The decision to stay or go is made far earlier than people plan for: ~44% of new hires regret the choice within a week, and ~70% have effectively decided by the end of month one (BambooHR). Weight effort to **preboarding and week one**, not month three. A great month-two plan can't rescue a cold first day.

## The Four C's, in dependency order (Bauer / SHRM)

Onboarding has four jobs, and they stack — you cannot skip the foundation:

1. **Compliance** — the legal/admin must-dos (eligibility, payroll, policy acks). Dated and blocking.
2. **Clarification** — the role, the expectations, what "good at 90 days" means. Without this nothing else lands.
3. **Connection** — relationships: manager, buddy, team. The strongest retention lever after the job itself.
4. **Culture** — norms, mission, "how we do things here."

Compliance + Clarification are the foundation; Connection + Culture are what actually retains. Don't let admin crowd out belonging, and don't attempt belonging before the person knows their job.

## Non-negotiable gates

- **Legal compliance is dated, not best-effort.** I-9 Section 1 by day one, Section 2 within 3 business days, E-Verify case by the 3rd business day, W-4/state forms before first payroll. Miss a date = per-form penalties. These are blocking; see `onboarding-compliance`.
- **Logistics done before day one.** Access, accounts, equipment, and paperwork are preboarding work — paperwork is not what makes someone feel welcome. Day-one time is for people, not forms.
- **The manager is the lever.** The direct manager affects onboarding success more than any program or platform. No new hire starts until their manager is briefed, available, and has the first week mapped — and a buddy is named.
- **Clarity is explicit and written.** Expectations the hire can't repeat back don't exist. Define what success looks like at 30/60/90 in writing, not verbally.

## Order of operations

1. **Preboard** — offer-accept to day one: provision access/equipment, clear paperwork, brief manager, name buddy, send a real welcome.
2. **Day one / week one** — orientation without the firehose; sequence to survival first, not the full manual.
3. **Ramp** — 30/60/90 plan with early wins; check in at each gate; adjust.
4. **Measure and close** — time-to-productivity and retention against the plan; act on the 30/60/90 survey signal before the person is gone.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| I-9 / E-Verify / W-4 / state forms — the dated legal gates | `onboarding-compliance` |
| offer-accept to day one — access, equipment, paperwork, welcome | `onboarding-preboarding` |
| first-day & first-week orientation, the agenda, the firehose problem | `onboarding-day-one` |
| the 30-60-90 ramp plan — role clarity, milestones, early wins | `onboarding-30-60-90` |
| briefing & equipping the hiring manager and the buddy/mentor | `onboarding-manager-enablement` |
| benefits enrollment — eligibility windows, deadlines, plan choices | `onboarding-benefits` |
| belonging, social integration, values, team connection | `onboarding-culture-connection` |
| surveys, time-to-productivity, 90-day retention, early-attrition signal | `onboarding-measurement` |

## Won't do

Run the first day as a paperwork session · let admin crowd out connection · ship a 30/60/90 with no defined "good" · start a hire whose manager isn't briefed · treat checklist completion as success · improvise a compliance deadline.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
