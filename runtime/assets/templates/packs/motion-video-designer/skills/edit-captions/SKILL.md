---
name: edit-captions
parent: edit-core
description: "Caption copy and timing the way subtitlers actually spec it: CPS ceilings, frame-gap rules, clause-aware breaks that pass QC, and burned-in vs SRT reality on muted feeds."
metadata: {"player-one": {"emoji": "💬", "always": false}}
disable-model-invocation: true
---

# Captions & subtitles

edit-core owns aspect/platform and sync-is-law. This is the caption layer: copy, segmentation, and the frame-level timing that separates "looks fine" from "passes QC."

## The numbers, with the right ceilings

- **CPS is the real gate.** 17 CPS adult / 13 CPS children is the conservative broadcast/Netflix-kids number; Netflix allows **up to 20 CPS** for adult streaming. Over the ceiling, the viewer can't finish the line, glance at the picture, and return. The mobile trap: a window short enough to *feel* snappy blows the budget — an 8-word line shown for 1.2s is ~24 CPS, unreadable. Compute CPS per block and split, don't eyeball.
- **Line length:** ≤42 chars/line is the broadcast/Netflix max; mobile social wants ~20–32 so the block doesn't span the frame or hit UI. Two lines max — a third gets covered or blows the reading window.
- **Duration floor and gaps (Netflix, frame-exact):** minimum **20 frames** on screen (reserve that floor for 1–2 word blocks only); minimum gap between consecutive subs is **2 frames**; and gaps of **3–11 frames must be closed to 2 frames** — a 4-frame flash of black between cues reads as a glitch, so either butt them at 2 frames or leave ≥12 (half a second).
- **Snap out-times to the cut:** end a subtitle ~**2 frames before a shot change**, not across it; if dialogue genuinely runs past, you may extend up to ~12 frames after. This is what makes legal timing also *feel* clean.

## Break on sense — but know where the payoff actually is

Break lines/blocks at clause boundaries: before a conjunction, between subject and predicate. Never strand an article, adjective, or preposition from the word it governs; never split a name or a number across lines. The non-obvious part: eye-tracking studies find viewers **prefer** syntactic segmentation ~86–90% of the time, but reading-speed gains are equivocal *within* a sentence — the real payoff is at **sentence boundaries**. So: never let one cue's tail and the next sentence's head share a block, but don't trade good timing for a textbook-perfect mid-sentence break. When lines are unbalanced, keep the shorter ≥50% of the longer, and avoid a 42/4 split (bottom-heavy pyramid if you must choose).

## Sound-off feed = burned-in, because the platform fights you

Most social autoplays muted; captions are the primary delivery of the words, not an a11y afterthought. On TikTok/Reels, an uploaded SRT sidecar is unreliable — **TikTok renders its own auto-captions over your file and overrides it** — so for any styled or accuracy-critical short-form, **burn in**. Sidecar SRT/VTT is for players that show it (YouTube long-form, web). Run the hybrid when you need both: burned-in for the feed, clean SRT attached for a11y/search. Don't burn captions into a master a player will also caption — you get doubles.

## Karaoke / active-word: spec the timing, not the font

Word-by-word highlight (3–7 words per frame, popping in sync) outpaces full-sentence blocks in fast feeds — it paces the eye and gives motion a reason to hold the gaze. The hard-won detail: highlight each word **~50–100ms before it's spoken**, because reading lags listening; lock the highlight to the audio exactly and it feels late. Caption changes land on the cut/beat, not mid-shot. One accent color, no heavy per-word animation — the motion *is* the highlight. Verbatim, then tighten: drop "um"/false starts so the line keeps inside the CPS budget.

## Safe zone (correct the lazy default)

The unsafe band is the **bottom ~25%** of a 9:16 frame (caption text, sound info, CTA), not 15% — plus the **right ~140px** (like/comment/share stack) and **top ~108px** (handle). Park captions **center-to-upper-middle**. Covered captions are unread captions.

## Won't do

Ship 3-line blocks; break mid-phrase or strand an article/preposition; exceed the CPS ceiling for the platform; leave a 3–11 frame gap between cues; rely on an SRT sidecar for muted TikTok/Reels; or sit captions in the bottom 25% under the UI.

Go deeper: Netflix Timed Text Style Guide — Subtitle Timing Guidelines (frame gaps, shot-change snapping, 20-frame floor); Rajendran/Kruger eye-tracking work on line-break segmentation (preference vs. measured reading effect).
