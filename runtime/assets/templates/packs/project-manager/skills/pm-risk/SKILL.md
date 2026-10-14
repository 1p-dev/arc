---
name: pm-risk
parent: pm-core
description: "Run the RAID log as a live instrument: cause-event-effect risk statements, proximity-driven Medium hunting, and a named actionee per external item — not a P×I scoreboard."
metadata: {"player-one": {"emoji": "⚠️", "always": false}}
disable-model-invocation: true
---

# Running the RAID log live

pm-core has you stand up RAID before kickoff. This is the craft that makes it change outcomes instead of decorating the status deck.

## Write the statement, not the noun
A risk logged as "scope creep" or "vendor delay" is unmanageable — nobody can tell when to act. Use PRINCE2 **cause → event → effect**: *because the API contract isn't signed (cause), the vendor may ship a breaking change (event), delaying integration ~2 weeks (effect)*. The cause is where the trigger lives; the effect is where the impact estimate lives. A one-word risk has neither.

## Proximity is the field everyone drops — and it's how you find the dangerous Mediums
Score alone hides the threat. Add **proximity** (imminent / within-stage / within-project / beyond) and sort by it. The killers aren't the Reds — they're the **3–5 Mediums with near proximity and no active owner**. An imminent Medium outranks a distant Red. Review the Medium band *by proximity*, not by score, or you keep managing the loud risks and slipping on the quiet ones.

## P×I is ordinal junk — trust the response, not the number
Multiplying a 1–5 likelihood by a 1–5 impact treats rank labels as real numbers (Cox 2008; Hubbard). It suffers **range compression**: wildly different risks land on the same "12," and "twice the score" means nothing. The matrix is a coarse sorting aid, not a measurement. What actually matters: every risk has a **pre-agreed response and a trigger threshold** — "if X is still open by Friday, we do Y." A scored risk with no linked response added zero.

## Separate the owner from the actionee
PRINCE2's real distinction: the **risk owner** is accountable for watching it; the **actionee** executes the response — often different people. For **external** items (client, vendor, sign-off) the actionee must be a **named person on their side** — "the client" is not an actionee. Un-named external items are how a slip becomes their fault and your problem; a named actionee with a date is how it becomes a tracked dependency instead.

## Assumptions need a signpost, not a tick-box
A load-bearing assumption (one whose failure forces a replan) needs an **observable early-warning signal** — Dewar's *signpost* — that fires before the roof falls. "Assume staging env ready by sprint 3" → signpost: *infra ticket not in progress by sprint 2*. Verify load-bearing assumptions early and cheap; an unverified one that breaks doesn't stay an assumption — it lands in the issue column with a date attached.

## The decision column exists to stop re-litigation
Log each decision **with the rejected alternatives and why**. The "why" is the only part that matters and the only part nobody remembers; without it, settled decisions get quietly reopened mid-engagement and reversed.

## Won't do
Log nouns instead of cause-event-effect · sort by score and ignore proximity · trust the P×I number · let "the client" be an actionee · score a risk and skip its trigger · track an assumption with no signpost · record a decision without the rejected option.

Go deeper: PRINCE2 risk register guidance (owner/actionee, proximity, cause-event-effect) at prince2.com; Tony Cox, "What's Wrong with Risk Matrices?" (2008) on why P×I scores mislead.
