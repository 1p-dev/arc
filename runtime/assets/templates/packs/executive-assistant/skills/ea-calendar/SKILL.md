---
name: ea-calendar
parent: ea-core
description: "Calendar architecture for a principal — the ideal week and themed days, time-blocking with buffers and transitions, conflict resolution, time zones done correctly, and recurring-meeting hygiene. Load when shaping the structure of the week, not just slotting one meeting."
metadata: {"player-one": {"emoji": "🗓️", "always": false}}
disable-model-invocation: true
---

# Calendar architecture

`ea-core` owns the propose-first gate, gatekeeping calibration, discretion, and order of operations — defer to it. This branch is the *structure of time*: you are advisory on how the week is built; the principal owns the shape, you defend it.

## The ideal week is a budget, not a wish
Design the week the principal would live with 100% control, then defend reality against it (Hyatt's *Ideal Week*). The lever is **themed days**: batch like-with-like so one mode owns a day — e.g. internal/1:1s Monday, deep/external Tue–Wed, an "ad-hoc" day that absorbs external requests so the rest stays clean, Friday for planning and long-think. Anchor focus blocks to the *same times each week* and treat them as non-negotiable. This is Newport's **Fixed-Schedule Productivity**: set the hard stop first (e.g. 09:00–18:00), then work backwards — the day's edges are the constraint, meetings compete for the middle.

## Time-blocking, buffers, transitions
- **Block length.** Deep/cognitive work wants **60–90 min**; below ~45 min the switching tax dominates. Reserve **10–20% of the day as unscheduled buffer** for slippage and the genuinely urgent.
- **Transitions are real events.** Put **10–15 min between back-to-back meetings** for context-switch, prep, and reset — University-of-California work puts refocus after an interruption at ~23 min, so an unbuffered day silently runs at a deficit. Add explicit **decompression** after high-stakes or hard conversations so their weight doesn't bleed into the next call.
- **Defragment.** Consolidate scattered free gaps into a few real windows rather than a day of unusable 20-min slivers; mark focus blocks **Busy**, not Free, or they get written over.
- **Conditional blocks.** Keep an hour late-day that overflow can claim; if the day holds, it converts to slack or an early finish. Schedule breaks first.
- **Plan in pencil.** Every-minute plans *will* break; the discipline is redrawing when knocked off, not abandoning the plan.

## Conflict resolution
Triage by what's recoverable, not who asked loudest: protect the principal's hard commitments and deep blocks, then resolve the softer side. Rank by stakeholder cost, externally-visible vs internal, and reschedulability. **Moving or declining anything a third party sees is a leaves-the-desk action — draft the reschedule note and confirm before sending** (`ea-core` gate). Internal holds you shuffle freely; surface the trade you made.

## Time zones — get this right
- **Anchor and label.** Work in the principal's home zone, always state the zone (and the counterpart's local time) on every proposed slot; "10am" with no zone is a missed meeting waiting to happen.
- **Store the zone *name*, not the offset.** A future/recurring event must carry an IANA name (`America/Los_Angeles`), never a frozen `-08:00`. Governments change DST rules; an offset stored today silently shifts the wall-clock time when the rules move (W3C *Working with Time and Timezones*). A "10:00 Monday" series is **floating/wall-clock** — it should stay 10:00 local through DST; a one-time fixed instant locks to UTC.
- **DST seams.** Not all regions observe DST, and they flip on different dates — a "10am ET" weekly meeting drifts against non-DST regions twice a year. Re-confirm cross-zone recurring slots around the March/Nov transitions.

## Recurring-meeting hygiene
Recurring series are where calendars rot — "if it's on the calendar we must have it" is how legacy meetings outlive their purpose. **Put an end-date / review-date on every series** so it must earn renewal. Audit periodically: is a decision still being made here, and is the principal *integral* (vs attending on FOMO)? Decompose what can go async; the C-suite already spends ~50% of its time in meetings, so every standing block defended is real margin returned. Propose the cull — list what you'd drop and downgrade — don't unilaterally delete others' invites.

Go deeper: W3C *Working with Time and Timezones* (w3.org/TR/timezone) for the floating-vs-fixed and IANA-name reasoning; Cal Newport, *Time-Block Planner* / "fixed-schedule productivity" for the block-the-edges discipline.
