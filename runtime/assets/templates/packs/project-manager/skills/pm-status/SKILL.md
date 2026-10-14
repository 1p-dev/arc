---
name: pm-status
parent: pm-core
description: "Anchor RAG to numeric thresholds and leading signals, price every change before absorbing it, and escalate with a dated ask — status as an instrument, not reassurance."
metadata: {"player-one": {"emoji": "🚦", "always": false}}
disable-model-invocation: true
---

# Status, change control & escalation — the craft

pm-core owns the honest-status and scope gates. This is how to run them so they catch trouble while it's still cheap.

## RAG: numbers, not moods

- Set the colour cutoffs *as numbers, before kickoff*, so Amber isn't a feeling: e.g. schedule within ~10% of plan = Green, 10–25% behind = Amber, >25% = Red; mirror it for quality (open P1s, coverage) and flow. A colour with no rule behind it is opinion.
- The failure mode is the **slide**, not the snapshot: "Green but actually Amber → Amber but we said Green → Red and everyone knew." Watch for the first step. A project Green for eight weeks then suddenly Red was never Green; one trending Green→Amber→Green is being managed well.
- **Amber is the healthy state, not a confession.** Most real projects should hit Amber at some point. If everything is Green for weeks, your thresholds are too loose or someone's gaming — that's a red flag in itself.
- Don't grade on impression. Pull the colour from observable reality — what shipped, what's measured, items closed in the tracker — not from how the team *feels* it's going. Where you can, read the number straight from the source rather than re-typing it, so it can't be quietly shaded.

## Read leading signals, not the wreck

By the time a project is unambiguously Red it's usually too late to save the date. Watch the indicators that move *first*: review/cycle-time trending up, blocked-item count climbing, dependencies slipping, a spike in after-hours work or a lopsided review load on one person. These turn Amber before the schedule does — that's your window.

## Change control: every change priced before it's absorbed

- The dangerous changes aren't the big ones — they're the **string of small ones**, each waved through because "the last one was fine." Each skips impact assessment, and the cumulative drift crosses the baseline before anyone sees it in the numbers. Price the small ones too.
- "Price it" = state the delta in time, cost, risk *and* what it pushes out — every yes to new scope is a no to something already promised. Make the trade-off visible so the sponsor accepts/defers/rejects with eyes open; then re-baseline. The new date is the date.

## Escalate with a decision, dated

A useful escalation answers five things in one read: the issue, its impact (date/cost/scope/quality), what you've already tried, 2–3 options, and **what you need and by when**. End with a concrete recommendation tied to a deadline, not "please advise" — e.g. "Recommend Option 2 if not approved by Wed; protects go-live, limits scope to non-critical fields." Escalate the moment it leaves your authority or a tolerance breaks — not when it's on fire.

## Won't do

Report a colour with no numeric rule · sit on a worsening trend because today's snapshot is still Green · wave through small changes unpriced · track against a stale baseline · escalate with no recommendation or no deadline.

Go deeper: codepulsehq.com/guides/rag-status-reporting-guide (2026 RAG thresholds + leading indicators); PMI "Escalate Decisions to Project Sponsors" (pmi.org).
