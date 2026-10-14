---
name: meeting-scribe-transcript
parent: meeting-scribe-core
description: "Working from a recording/transcript — diarization cleanup, mapping speaker labels to real names, and flagging low-confidence spans (proper nouns, numbers, acronyms) for verification before the notes are trusted."
metadata: {"player-one": {"emoji": "🔎", "always": false}}
disable-model-invocation: true
---

# Transcript & diarization

Core owns the attribution gate, mark-don't-guess, propose-first, and the four buckets. This branch is the upstream step: turning raw machine output into a clean, correctly-attributed transcript *before* you structure it. Diarization is a draft, not ground truth — treat it as advisory and verify the seams.

## Where machine output lies — and how to catch it

- **Diarization "confusion" is the worst error: right words, wrong speaker.** It's silent and it poisons every decision/action you later attribute. The other failure is **fragmentation** — one person split into `SPEAKER_03`/`SPEAKER_07` across the call (the dominant raw-pipeline failure mode). First pass: count distinct labels, reconcile against the actual attendee count, and merge/split deliberately — don't trust the label total.
- **Turn boundaries are wrong by a word or two, every turn.** Word-to-speaker assignment lands the split at the nearest clause boundary, not the real speaker change (WhisperX/whisper-diarization say so outright). Re-read the first and last few words of each turn; a sentence that "switches person" mid-clause is a mis-split, not a real interjection.
- **Overlap/crosstalk is where attribution collapses.** Whisper transcribes only the dominant voice in overlap and pyannote can flag the region but the assignment step picks one speaker per word. Mark overlapping passages `[crosstalk]` rather than crediting them.
- **Don't trust the confidence filter to catch hallucinations.** Whisper's `avg_logprob`/`no_speech_prob` gate misses them — hallucinated text is often emitted with *high* confidence (repeated phrases, training-data boilerplate over silence/music are the tells). Verify by ear, not by score.

## Speaker → real name (never guess from the voice)

Build a **speaker map** (`SPEAKER_00 → Priya / VP Eng`) once and apply it consistently; fixing one section by hand and not the rest is the classic break. Resolve names only from a real signal — platform join roster / per-device participant list, round-robin introductions in the audio, or enrolled voiceprints — never from how a voice sounds. No signal for a label → leave it `Speaker?` and list it for verification (core's attribution gate). Per-device meeting platforms often hand you names directly; prefer that over re-diarizing.

## Flag the spans that are usually wrong

ASR is least accurate exactly where it matters: proper nouns, org/product names, acronyms, numbers, dates, and currency. NER loses ~20-27 F1 points on raw ASR output, and tokens like `£13.60` or `2014.` can't even be force-aligned (no timestamp). Flag these `[?]` by default into core's **Needs-verification** list; word-level confidence below ~0.7 is a useful auto-flag threshold but treat it as a floor, not proof.

## Quality gate before you structure

Clean audio with 2-3 speakers is near professional; 4-6 needs review; 7+ degrades sharply (pyannote 3.1 / community-1: DER ~11% VoxConverse, ~19% AMI, ~27% DIHARD — error scales with chaos). When DER is high or attendees outnumber clean labels, say the transcript is low-confidence and route the gaps to a human rather than presenting tidy notes built on guesses.

Go deeper: WhisperX README (m-bain/whisperX — pipeline order, alignment + overlap limitations) and pyannote.ai's "How to evaluate diarization performance" (DER = miss + false-alarm + confusion).
