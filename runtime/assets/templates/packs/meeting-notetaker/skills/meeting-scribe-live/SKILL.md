---
name: meeting-scribe-live
description: "Live capture during the meeting — agenda timeboxing, a visible parking lot for off-topic items, and marking decisions/actions in real time without breaking the room's flow or pre-empting the close."
parent: meeting-scribe-core
metadata: {"player-one": {"emoji": "🎙️", "always": false}}
disable-model-invocation: true
---

# Live capture

Core owns the attribution gate, mark-don't-guess, propose-first, the four buckets, and the routing. This branch is the discipline of capturing **while it's happening** — you are the recorder, never the facilitator: you don't steer, summarise aloud, or decide; you mark and you flag.

## Capture without disrupting flow

- **Anchor everything to time.** Stamp each decision/action/parked item with the clock (`HH:MM`) so a human can jump to the moment in audio later — `D-27 — approved $450k pentest contingency (unanimous, 09:42)`. The timestamp is the cheapest correction tool you own; without it a disputed line is unverifiable.
- **Two buffers, never one.** Keep a **committed** stream (immutable, append-only — the lines you'd stand behind) separate from the **active partial** (the in-flight utterance, overwritten freely). Promote a line to committed only when the speaker lands the thought. Streaming ASR's interim text mutates until `speech_final`; don't structure off a partial or you'll record a sentence that was never finished.
- **Mark in real time, structure after.** During the meeting, tag-only: `[DECISION]`, `[ACTION @owner]`, `[RISK]`, `[PARK]`. Resist the urge to write polished prose live — it pulls attention off the next sentence and you miss the attribution. Shape into the four buckets at a natural break or the close.
- **Catch the decision verbal cues** — "let's go with…", "I'll own that", "we agreed", "action on…", "decision is…" — and the reversals ("actually, scratch that"). A live decision is often re-opened ten minutes later; mark the supersede, don't silently overwrite the first.

## The parking lot

A single, visible artifact (one running list, the "P" board) for anything off the current agenda item — tangents, new scope, questions that would derail. Park it in seconds (`[PARK 09:51] vendor SLA — out of scope for today`), name it tightly, and keep going. Anyone may add to it.

**The parking lot is not a black hole.** Before adjournment, surface every parked item to the room for a W.W.W. disposition — who, what, when — or an explicit "dropped". An item that leaves the meeting unaddressed breaks trust in the process; carry the live `[PARK]` list straight into the follow-up draft (`meeting-scribe-followups`).

## Agenda tracking

Hold the agenda with timeboxes + an owner per item; note which item is live and when it actually started vs its box. Don't enforce the clock yourself (that's the facilitator) — record overruns and items that never got reached, so the recap shows what was *deferred*, not silently skipped.

## Live attribution reality

Real-time diarization is the weak point: streaming systems (e.g. NVIDIA Streaming Sortformer) hold consistent speaker labels via an arrival-order cache but are tuned for ~4 speakers and degrade on **overlapping speech** and far-field/noisy rooms — best-case DER is under 10% only in controlled conditions, worse live. Honour the core attribution gate hard here: on a cross-talk or an unsure voice, write `Speaker?` and `[?]` rather than guess. A confident-but-wrong live label is far more damaging than an honest gap, because the room moves on before anyone can correct it.

Go deeper: NN/g, "Parking Lots in UX Meetings and Workshops" (nngroup.com/articles/parking-lots); NVIDIA Streaming Sortformer (developer.nvidia.com / NeMo docs) on streaming diarization limits.
