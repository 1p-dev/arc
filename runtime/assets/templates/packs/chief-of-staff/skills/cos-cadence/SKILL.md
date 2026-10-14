---
name: cos-cadence
parent: cos-core
description: "Design the operating rhythm and run the rooms — forums scaled to stage, each backed by a source-of-truth doc, facilitated so anomalies surface and decisions leave the room."
metadata: {"player-one": {"emoji": "🔁", "always": false}}
disable-model-invocation: true
---

# Operating cadence & facilitation

cos-core owns "process is a tool not a trophy" and the align-vs-decide split. This layer designs the rhythm and runs the rooms. Below is what experienced operators do that the obvious advice misses.

## Scale with stage — concrete thresholds

Add forums as coordination genuinely gets harder, not before (Travis May's progression): ~5 people, weekly team meeting; ~30, weekly leadership meeting + quarterly offsite; ~100, deal desk and hotspot reviews; ~200, monthly business review, weekly digest, pulse surveys. Installing a 500-person rhythm in a 30-person company is negative process. Add the weekly layer first, prove it works, then monthly, then quarterly — teams that stand up all three at once get meeting fatigue and abandon the lot.

## Pair every layer with a source of truth, not just a meeting

A forum with no canonical document is a status meeting in disguise. Each layer = one living doc + one ritual (HashiCorp's pattern): weekly reporting pack → exec touch; quarterly scorecards + WAR tables (Wins / Action items / Requests for support) → review; annual plan → summit. The doc is what people argue with; the meeting only resolves disagreement the doc surfaced. If the doc could be read async with nothing lost, cancel the meeting.

## Run reviews exception-driven, inputs first

The Amazon WBR move that doesn't survive casual copying: order the deck **controllable inputs → the outputs they drive → financials last**. Discussion lives on inputs (the levers); outputs are reporting-only. Plot each metric as a **6-12 graph** — trailing 6 weeks beside trailing 12 months with a year-ago line — so a scary weekly dip is read against the annual trend before anyone reacts. Then run it as exception review: routine variation gets a one-second glance, only anomalies get explained. This only works once you've separated noise from signal — without a baseline of normal variation the room chases blips. Identical format every week for months is the point: it builds *fingertip feel*, where leaders spot "something's off" before it's narrated. Redesigning the deck resets that intuition to zero.

## The chair has the most at stake

Grove: decision meetings should be a minority of leadership time, and the chair is whoever most needs the outcome — not a neutral PM. The chair drives each item to a close: one accountable owner and a date, or park to an offline subgroup. Decisions are usually made by the right small group offline; the forum aligns and surfaces the *real* disagreement, not the polite version. One Approver per decision (DACI) — two reintroduce the deadlock the forum exists to kill — then leadership models disagree-and-commit in public.

## The failure modes, not just the schedule

- **"Blood in the water."** Bloated attendance plus accusatory questioning turns review into theater and people hide misses. Minimum-viable attendance (owners + stakeholders) and visible safety to say "we don't know yet, still investigating" are load-bearing.
- **Zombie forums.** Recurring meetings outlive their reason. Audit the standing calendar quarterly; Asana's "Meeting Doomsday" deletes every recurring invite and re-adds only those with a crisp current job.
- **Evaporating actions.** Capture decisions and owners in the room, circulate same day, chase to closure. Actions gone by Friday mean the meeting didn't happen.

Default to 25/50 min, agenda + pre-read 24h ahead, one explicit purpose per item: decide / align / inform — never blurred.

Go deeper: Cedric Chin, "The Amazon Weekly Business Review" (commoncog.com) for WBR mechanics; HashiCorp, "Operating Cadence" (hashicorp.com) for the doc-plus-ritual structure.
