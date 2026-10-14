---
name: webinar-followup
parent: webinar-core
description: "Convert after the room empties: a 72h replay window, watch-minute-segmented follow-up that escalates on intent signals, and clip selection by analytics rather than taste."
metadata: {"player-one": {"emoji": "📨", "always": false}}
disable-model-invocation: true
---

# Post-event follow-up & repurposing

webinar-core already makes "send the replay within an hour" an order-of-operations step. This is the part where most of the revenue actually closes, and where the conventional advice is wrong.

## The window is 72 hours, not 24

Practitioner A/B testing across hundreds of funnels: a **72-hour replay/cart window beats 24h, 7-day, and 14-day** almost every time. 24h feels rushed and people bounce; 7-day trains the audience to never show up live (conversion drops ~25-35% vs 72h). Send the replay within ~60 min of going off-air, then run a visible countdown to a hard close exactly 72h out. The first replay email still must land within 24h — open rates fall ~60% after that — but the *deadline* it carries is the 72h one.

## Segment by watch-minutes, then escalate on intent

Don't segment by attended/no-show alone — segment by how long they actually watched, which your platform reports per-contact:

- **45+ min ("stayed")** → high-intent treatment; this is the close motion.
- **20-44 min** → resource-led nurture; they got value, missed the offer.
- **<20 min** → send the best-3-minutes clip with a soft CTA, not the full replay.

Layer **intent triggers that jump a lead straight to human outreach regardless of minutes**: a pricing/integration question in Q&A, a "0-30 days" answer on the timeline poll, a click on the in-event demo/offer CTA, or 45+ min *and* any one interaction. Pass watch-time, poll answers, Q&A topic tags, and CTA clicks onto the CRM contact record in real time — that's what makes "you asked about API limits at 31:00, here's the doc" possible instead of "enjoy the replay."

## Two gotchas that quietly kill it

- **Personalized timestamp deep-links beat the full-replay link.** "Skip to 23:15 for the part on [their problem]" outperforms "watch the full replay" every time. Anchor the link to the segment that matches their poll answer or Q&A topic.
- **Verify the list BEFORE the sequencer fires.** Roughly a third of a webinar export is bad/role/catch-all addresses; one big blast over them spikes bounces and torches domain reputation for weeks across *unrelated* campaigns. Verify to ~98%, suppress role accounts (info@, sales@), and send the cold sequence from a subdomain (go.) so a hot-lead reply thread on the primary domain stays clean. Stagger sends above ~500 leads.

## No-show motion that self-segments

For registrants who never showed, a reply-to-choose beats a dump: "Reply 1 for the 12-min highlights, 2 for the full replay + slides." It opens a thread (deliverability + a human signal) and segments them by interest in one move.

## Repurpose by signal, not by taste

Pick clips from the data, not from what *felt* good on stage: the timestamps with **rewatch/replay peaks**, the **question asked more than once in chat** (unmet demand — also your next webinar's topic), and the moments you **handled an objection or gave a surprising answer**. Those are the 30-60s cuts that travel. A 60-min session reliably yields 10-15 of them; the teaching segments stand alone because they were built to deliver value live. This both reaches people who never registered and feeds the *next* event's promotion. Treat AI clippers as a first pass, not the editor — they find the moment, you cut the framing.

## Won't do

Default to a 24h window, blast one undifferentiated replay link, segment only on attended/no-show, send before the list is verified, or pick repurpose clips by gut instead of rewatch/chat signal.

Go deeper: Prospeo, "Webinar Lead Follow-Up: 72-Hour Playbook That Books Meetings" (the watch-minute tiers, intent-score caps, and deliverability SLAs). Goldcast/Contrast 2025 B2B Webinar Benchmark for the repurposing-as-engine shift.
