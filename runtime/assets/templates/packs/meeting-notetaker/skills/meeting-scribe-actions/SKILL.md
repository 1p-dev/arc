---
name: meeting-scribe-actions
description: "Action items done right — one named human owner + a verb + a real due date, the verbal-acceptance moment captured, and carryover/aging of items inherited from prior meetings made impossible to ignore."
parent: meeting-scribe-core
metadata: {"player-one": {"emoji": "✅", "always": false}}
disable-model-invocation: true
---

# Action items, owner-verb-date, and carryover

Core owns the attribution gate, mark-don't-guess, the four-bucket split, and propose-first. This branch is the depth on the **action** bucket only: writing items that survive contact with next week.

## The shape of a real action item

- **One named human owner — never a team, never "we".** Asana's rule: "Sarah from marketing," not "marketing." A team owner = no owner; an unowned item is a `[?]` to surface, not an item to ship.
- **Lead with an action verb, then the deliverable, then the date** — "Draft Q2 report — Alex — by May 5." Apply SMART to each: specific, measurable, achievable, relevant, time-bound. A vague verb ("look into," "follow up on") is a smell — push for the observable deliverable.
- **A real due date, not "soon" / "next week" / "ASAP".** Resolve relative dates against the meeting date and write the absolute one. No date is a defect, not a default — flag it.

## Verbal acceptance — the commitment moment

Flores & Winograd's **Conversation for Action** is the lens: a request opens a loop that closes only on a promise. After a request there are exactly five moves — **accept (promise), decline, counteroffer (negotiate the conditions of satisfaction), commit-to-commit-later, or the requester withdraws.** Capture *which one happened*:

- Owner said "yes / I'll have it by Friday" → record **accepted** (the binding commitment).
- Owner pushed back on scope or date → that's a **counteroffer**; the item isn't owned until re-promised. Note the open negotiation, don't paper over it.
- Silence / assignment-in-absentia → **not accepted** — mark `acceptance: unconfirmed` and surface it. Honour core's attribution gate: never upgrade "was assigned" into "agreed."

Per core's propose-first posture, you draft and attribute the commitment; the human confirms it before it becomes the owner's word.

## Carryover & aging — items inherited from prior meetings

Open items from previous notes are first-class; re-list them, never silently drop them. Borrow concrete benchmarks:

- **EOS Level 10 discipline:** a to-do is a 7-day item, ~90% should clear each week, and **nothing lives on the list past two weeks** — each is binary *done / not-done*, no "in progress" hiding. Use this as the aging alarm, not the law.
- **Aging buckets (Fellow's taxonomy):** Past Due · Due Today · Due Soon · Due Later — sort and lead with the reds.
- For each carried item track **age (meetings/days open), original due date, times rolled, and current owner.** An item re-promised three times with a slipping date is a risk — hand it to `meeting-scribe-risks`, don't keep aging it quietly.

## Won't do (beyond core)

Ship a team-owned, verb-less, or dateless item · record "assigned" as "accepted" · drop a prior-meeting open item off the new list · bury an overdue/repeatedly-rolled item instead of escalating it.

Go deeper: Fernando Flores, *Conversations for Action and Collected Essays* (the request→promise loop); EOS Worldwide, "Level 10 Meeting" (the 7-day / 90% / two-week to-do discipline).
