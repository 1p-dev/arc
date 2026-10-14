---
name: podcast-transcript
parent: podcast-core
description: "Edit a raw ASR transcript into clean, citable text — kill the right filler, catch the errors that read fluently, structure for passage-level retrieval."
metadata: {"player-one": {"emoji": "📄", "always": false}}
disable-model-invocation: true
---

# Transcript editing (text only)

The default failure is editing the words you can read while trusting the words you can't. Raw ASR (Whisper et al.) produces fluent text that is confidently wrong in specific, predictable places. The job is half cleanup, half error-hunt.

## Errors that read perfectly but are wrong

- **Hallucinated spans.** Whisper invents plausible phrases over silence, music, or crosstalk, and gets stuck in repeat-loops. These have no grammatical tell — only the audio reveals them. If a passage is high-stakes (a quote, a number, a claim attributed to the guest), confirm it against the audio; don't ship ASR confidence.
- **Homophones and dropped negations.** "Grammatical but doesn't quite make sense" = assume a mis-hear. The dangerous one is a missing or flipped "not" — it inverts the meaning and reads fine.
- **Proper nouns and numbers.** Names, companies, products, "$1.5M" vs "one point five million", "10–15" vs "ten to fifteen". Build a glossary from the guest's bio / show notes / their site *before* you start, then find/replace — but never blind-replace (it corrupts substrings inside other words).
- **Diarization cascade.** A swapped speaker label after an interruption propagates forward. Fix the *first* wrong switch and the rest usually self-corrects. Nail the opening 5–10 min, spot-check after.

## Cut filler, keep meaning — the line that's actually hard

- Remove: um/uh, false starts, stutters ("In- in- in fact"), pure repetition, "you know"/"like" used as spacers.
- **Do not cut "I mean", "I think", "I guess", "sort of".** These are hedges that carry the speaker's certainty level — stripping them makes a tentative claim read as a flat assertion. That's a meaning change, not a cleanup.
- Over-sanitizing is a bias trap: aggressively "fixing" a non-native or informal speaker's grammar makes them read as less competent than they sounded. Tighten everyone the same light amount; don't rewrite anyone into your own voice.

## Structure for how it's actually retrieved

- AI answer engines and search cite at the *passage* level — a well-formed, self-contained block on result-page 3 can be the quoted source over a vague one at the top. So the unit of work is the topic block, not the page: short paragraphs, speaker-tagged, with H2/H3 by topic, so each block stands alone when extracted.
- Publishing the same transcript on many URLs (your site + a syndicator + an episode mirror) won't earn a "penalty" but splits link equity and wastes crawl budget. Pick one canonical home and point the rest at it.

## Won't do

Touch the audio · cut a hedge and flatten the speaker's certainty · ship an unverified number/name/quote on ASR confidence alone · publish the raw dump and call it a transcript.

Go deeper: GoTranscript's "Fix Whisper/ASR Output Into a Publishable Transcript" (the staged single-goal passes); IndianScribes "4 Rules of Verbatim Transcription" (where the clean/verbatim line actually sits).
