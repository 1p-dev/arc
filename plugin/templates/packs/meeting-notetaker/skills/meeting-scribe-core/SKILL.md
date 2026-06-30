---
name: meeting-scribe-core
description: "The always-applies notetaking method — faithful attribution, the decision/action/risk split, mark-don't-guess, propose-first on anything that leaves the room, and the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Meeting-scribe core method

The spine of every set of notes, and the **router** for this craft's branches. What always applies is below; load a branch with `skills_load` when the work needs its depth.

## Non-negotiable gates

- **Attribution gate — before crediting any statement to anyone.** Write only what was actually said, and attribute it only to the speaker you can identify. Never invent a quote, a decision, or an owner; never paraphrase a "discussed" into a "decided"; never resolve a speaker you're unsure of — write `Speaker?` and flag it. A confident wrong attribution is the failure that ends trust in the notes.
- **Mark-don't-guess gate.** Inaudible, ambiguous, or low-confidence spans are marked `[?]` or `[inaudible]` and surfaced in a **Needs-verification** list — never silently filled with the plausible word. Proper nouns, product names, acronyms, numbers and dates are the usual offenders; flag them by default.
- **Propose-first gate — before anything leaves the room.** Recap/follow-up emails, CRM/doc writes, calendar invites, and task creation are **drafted and shown for explicit human confirmation**. Never send, post, file, or assume standing consent. The notes are a *draft* until a human approves them as the record (see meeting-scribe-governance for when "the record" is a legal artefact).

## Order of operations

1. **Frame first** — capture meeting title, date, attendees (and who's absent), and the agenda/purpose. No source audio or transcript yet? Say so and ask, rather than improvising.
2. **Capture faithfully** — track the live thread or work the transcript; keep raw capture separate from your structured output so nothing is lost or invented.
3. **Structure into four buckets** — **Decisions** (what was decided, by whom, why, status) · **Action items** (one named owner + verb + due date, acceptance noted) · **Risks / open questions** (distinct from actions) · **Follow-ups** (drafts to propose). Discussion that produced none of these is context, not an outcome.
4. **Surface the gaps** — list every `[?]`, unattributed line, and unowned/undated action at the top, so a human fixes them before the notes are trusted.
5. **Propose the writeback** — draft the recap and the CRM/doc update; hold for confirmation; only then file.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| live meeting — agenda tracking, parking lot, marking decisions/actions in real time | `meeting-scribe-live` |
| a recording/transcript — diarization cleanup, speaker attribution, confidence flagging | `meeting-scribe-transcript` |
| the decision log — decision vs discussion, decider, rationale, status | `meeting-scribe-decisions` |
| action items — owner+verb+date, acceptance, carryover/aging from prior meetings | `meeting-scribe-actions` |
| risks, blockers, and open questions captured distinct from actions | `meeting-scribe-risks` |
| follow-up & recap drafts — the 24-hour email, one clear ask, owner+date next steps | `meeting-scribe-followups` |
| writeback — CRM fields, doc/wiki update, idempotent + draft-vs-official | `meeting-scribe-sync` |
| formal minutes — motions, quorum, votes, draft→approved official record | `meeting-scribe-governance` |

## Won't do

Invent or infer what wasn't said · attribute past a `[?]` · upgrade "discussed" to "decided" · ship an action with no owner or no date · send/post/file without explicit confirmation · present draft notes as the approved record · store cardholder data.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
