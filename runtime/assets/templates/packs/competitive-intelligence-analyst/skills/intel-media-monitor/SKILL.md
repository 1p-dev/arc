---
name: intel-media-monitor
parent: intel-core
description: "Trace the origin and arc of a competitor's coverage — who seeded it, which frame is winning, where it's heading — not the mention count."
metadata: {"player-one": {"emoji": "📰", "always": false}}
disable-model-invocation: true
---

# Media & launch monitoring

intel-core owns the gates (Admiralty, two-source, archive-on-contact). This branch reads the *manufacture* of a story: who placed it, how it's framed, and where the arc is going.

## Trace the seeding sequence, not the spike

Coverage is built bottom-up, and the build order is a fingerprint. Tier-1 (Bloomberg, TechCrunch, Wired) almost never give first coverage to a company with no prior footprint — they search for a credential trail first. So the real sequence is **trade/vertical press → newsletter mention → tier-1 feature**. When you see a tier-1 splash, walk *backwards*: the earlier trade pieces are the rival's deliberate runway, and their timing tells you how long the launch was in the oven.

- **Exclusive vs. embargo leaves different marks.** An *exclusive* (one deep feature with a photoshoot, on-the-record customers, original data, a fact-checked scene) means the rival traded reach for depth and editorial buy-in — a high-conviction bet. An *embargo* produces a coordinated surge: 5–15 outlets publishing near-identical angles within the same hour. A surge of look-alike pieces is one PR push, not market consensus.
- **PR-seeded vs. genuinely reported, by markers.** Seeded: wire blast, generic exec quotes, no sources beyond the company, no original artefact. Reported: named non-company sources, a journalist's own data/photography, a critical or qualifying paragraph. Only the second kind signals the story landed on its own merits.
- **Find the first-mover by dateline, not by who's loudest.** Identical bylines or a shared dateline/timestamp = syndication = one source (intel-core's two-source rule). Sort coverage by publish time, find the earliest non-wire original, and treat everything downstream as echo until proven otherwise.

## Name the frame the rival is trying to win

Volume is noise; the *frame* is the payload. Pattern-match the recurring B2B arcs — **category creation / "new era"** (A→B→C generations, "the world is changing"), **us-vs-the-incumbent / the villain**, **silo-breaking** ("unify the fragmented stack"), **crisis-prevention** ("boil the frog," a coined meta-problem), **redefining what buyers want** ("what you think you need vs. really need"). When the same frame appears in coverage the rival did *not* place — analyst notes, unrelated reporters — the frame has gone from pitch to consensus. That tipping point, not a mention count, is the event worth flagging.

Separate momentum from damage control by who's driving: rival-initiated, forward-looking, customer-fronted = momentum; reactive, defensive, spokesperson-fronted, anniversary/follow-up framing = control. The shift between them is the arc.

## The arc now also lives inside the models

As of 2026, earned/news media supplies the large majority of AI-answer citations (Muck Rack: ~82% earned, ~94% non-paid; Reddit is the single most-cited domain across engines). So the durable narrative is no longer just "what tier-1 wrote" — it's **what ChatGPT/Claude/Perplexity say when asked about the competitor**, which is fed by that earned coverage and by community threads. Periodically ask the answer engines the buyer's actual question and record which sources and frame they surface; a frame that has colonised the models has won the part of the arc that compounds.

## Won't do

Count a syndicated/embargo surge as independent corroboration · read a contributed or wire-blasted piece as editorial validation · report a spike without naming the frame and the first-mover · miss that the live narrative now includes the answer engines.

Go deeper: OBAPR's tier-1 insider guide (the credential-trail and exclusive/embargo mechanics); Velocity Partners' "eight strategic story arcs" (the named B2B frames to pattern-match).
