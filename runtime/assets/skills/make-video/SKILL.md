---
name: make-video
description: "Make a video as an MP4 rendered from code: an animated explainer, promo, social ad, title sequence, lyric or beat-synced clip, or any motion graphic, with its own soundtrack and voiceover. Activate when the user says: make a video, create an animation, animate this, make a promo or explainer, add a voiceover, restyle this video, it looks cheap, dated or AI-made. Produces an MP4 in the workspace."
tier: deferred
tags: [video, mp4, animation, motion-graphics, promo, explainer, social-ad, style, typography, soundtrack, music, voiceover, narration, render, pillow, numpy, ffmpeg]
metadata: { "easy": { "emoji": "🎥", "requires": { "bins": ["ffmpeg", "python3"] } } }
---

# Make a video

A video here is one Python program: Pillow draws every frame, NumPy builds the sound, ffmpeg encodes the MP4. The fallback is Canvas 2D in headless Chromium (point Playwright at the installed browser with `executable_path`). Remotion breaks the memory limit on hosted instances. Direction matters far more than the renderer.

## Deciding what to make

Gather the brief before designing: `context_search` for the project, the brand (colours, fonts, logo files), the audience, earlier videos and the operator's preferences, and check the workspace for assets. Real brand assets beat invented ones. State the brief in one line (audience, where it plays, the one thing it says, one tone word); the tone word sets palette, type, motion and music together. Ask only for what you cannot find and cannot do without. Otherwise draft, and let the draft be the question.

## Before you start

- Install Pillow and NumPy when missing (the install persists, see `toolbox`). If it fails, tell the operator what is missing and stop.
- Filter audio in NumPy: a mismatched SciPy makes filters silently do nothing.
- Keep fonts in the project and load them by file path; lookup by family name fails on names with spaces.
- One render at a time, one frame worker, ffmpeg `-threads 2`: heavy commands side by side hit the memory limit. If a render is stopped, lower the resolution or render in chunks.

## Direction

The brand and the brief override these.

- Avoid the default drift: generic sans, warm accent on cream, drifting dots.
- The approved default look is editorial into a bold drop: charcoal, cream text, one warning accent, letterbox and a slow push-in; on the drop, a circle wipe and white flash into a saturated brand colour, word pairs slammed on the beat, a breather, an end card held at least 1.5 s.
- With no brand font: Inter Tight 500/700/900, with Instrument Serif Italic for one or two accent words a line. No novelty display faces: they read as silly and do not fix an AI look.
- Text enters word by word, rising from behind its baseline on a cubic ease-out (about 0.7 s, 40 to 50 ms apart). Never an exponential ease-out: text wobbles as it settles. Place words at sub-pixel positions (a cached tile per word, shifted bilinearly).
- Restraint: beat pulse on the peak only (zoom at most 0.8%, shake at most 1.5 px); grain about 1% and soft, not fresh noise every frame; glow that never washes out colour; no freeze frame before a drop; two or three transition types. More reads as overdone or as a template demo.
- Show the product in use before any slogan: it convinces more than copy.
- At 1080p nothing under 20 px, and line gaps at least 0.3x the font size. Text holds at least 0.5 s per word plus 0.5 s. Keep 6% clear at the edges on 16:9; on 9:16 keep the top 12% and bottom 20% clear.

## The loop

- `frame(t)` depends only on `t`, with randomness seeded, so any moment renders on its own.
- Music first, in NumPy: scenes change on bars, slams land on beats. Record any voiceover before timing text.
- Before the full render, render a still per scene at full visibility, plus one mid-transition and one on a pulse, tile them into one grid and `read` it (it shows you the pixels). It catches layout bugs for the cost of a few frames. Fix, repeat, and render the whole video only when the grid is clean.
- Pipe raw RGB frames to ffmpeg. H.264 at CRF 19 to 20 with `-pix_fmt yuv420p` and `-movflags +faststart` (so it plays in the preview pane and on phones), AAC 192k. Normalise to about −14 LUFS (`loudnorm=I=-14:TP=-1`) and check with `volumedetect`, since you cannot hear it.

## Voiceover

- Read the provider's prompting guide for the exact model before writing the script (eleven_v3: elevenlabs.io/docs/best-practices/prompting/eleven-v3). Use only documented tags; `[emphasized]` is not one. Add new lessons to this skill's NOTES.md.
- Record with `audio_say` and `model: "narration"` (eleven_v3). One call takes up to 4,000 characters and 30 seconds, so render a long script in sections with the same model and voice settings, so it sounds like one read. Reuse an approved read's echoed `model` and `voiceSettings` on every call.
- Check the voice with `voice_setup` `get_voice`, then test one short line. If an accent slips, try eleven_multilingual_v2 or change one voice setting at a time.
- The operator judges delivery: short test lines first, A/B takes labelled blind.
- Fix a bad line by re-wording or re-tagging and rendering again, never by pitch-shifting, stretching or boosting it: that sounds processed.
- Cut at pauses (`silencedetect` at −35 dB, 0.18 s), place each phrase on its scene, and duck the music about 12 dB under speech.
- Time text to the voice, not the beat, or it lands after the words are spoken: word timestamps from the final mix (ElevenLabs speech-to-text, `scribe_v1`, key through `vault-use`), each line in about 0.05 s before its first word. Key words on screen, not subtitles, stressed where the voice stresses them.
- `plan_limit` and `out_of_credits` from `audio_say` are account limits: tell the operator.

## Done

The MP4 is in the workspace, open beside the chat with `workspace_preview`, and your reply says in a line or two what is in it and offers two or three concrete changes.

## Limits

This makes motion graphics with music and a voiceover. Say so up front when the ask needs realistic footage, real people or sung vocals; a prompt for an AI video model is `video-production-router`'s job. Draw original marks and write original music; a real brand's logo comes from the operator's files, never from memory.
