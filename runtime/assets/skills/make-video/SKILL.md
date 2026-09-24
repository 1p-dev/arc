---
name: make-video
description: "Make a video as an MP4 rendered from code: an animated explainer, promo, social ad, title sequence, lyric or beat-synced clip, or any motion graphic, with its own soundtrack and voiceover. Activate when the user says: make a video, create an animation, animate this, make a promo or explainer, add a voiceover, restyle this video, it looks cheap, dated or AI-made. Produces an MP4 in the workspace."
tier: deferred
tags: [video, mp4, animation, motion-graphics, promo, explainer, social-ad, style, typography, soundtrack, music, voiceover, narration, render, pillow, numpy, ffmpeg]
metadata: { "easy": { "emoji": "🎥", "requires": { "bins": ["ffmpeg", "python3"] } } }
---

# Make a video

A video here is one Python program: Pillow draws every frame, NumPy builds every sound, and ffmpeg encodes the MP4. That was chosen after the same 34-second video was built five ways: all came within 2x of each other on time, cost and memory, and Pillow needs nothing installed. Canvas 2D in headless Chromium is the fallback (point Playwright at the installed browser with `executable_path` rather than running `playwright install`). Remotion is not an option on hosted instances: it is the heaviest and could not render in one pass under the memory limit.

Direction decides quality far more than the renderer: the same pipeline made one video the operator called "old school and naff" and one they approved.

## Deciding what to make

The brief usually already exists here, so gather it before deciding anything: `context_search` for the project, product or subject, the brand (colours, fonts, logo files), the audience, earlier videos and the operator's preferences, and look in the workspace for assets. Real brand assets beat anything invented. State the brief in one line (who it is for, where it plays, the one thing it says, one tone word) so the operator can redirect it cheaply; the tone word picks palette, type, motion and music together. Ask only for what the search could not answer and the video cannot do without, such as a logo, footage or exact wording. Otherwise draft, and let the draft be the question.

## Before you start

- Pillow and NumPy are often not installed; install them when missing (the install persists, see `toolbox`). If it fails, tell the operator what is missing and stop.
- Filter audio in NumPy, not SciPy: a SciPy build that does not match the installed NumPy makes libraries fall back to no-op filters with no error, and the music just turns harsh.
- Download fonts into the project and load them by file path; lookup by family name fails on names with spaces ("Inter Tight").
- Render one video at a time, with one frame worker and ffmpeg `-threads 2`. Easy admits each command against a memory reservation, so heavy commands side by side are stopped even with RAM free. If the memory limit stops a render, lower the resolution or render in chunks.

## Direction

The operator's calls so far. The brand and the brief override them.

- **Look.** Undirected, the drift is always the same: a generic sans, a warm accent on cream, drifting dots. The approved default is editorial into a bold drop: charcoal (`#121216`) with cream text and one warning accent for the problem, letterbox bars (about 13% of the height) and a slow push-in; on the drop a circle wipe and a white flash open the letterbox into a saturated brand colour, then full-screen word pairs slam on the beat, a calm breather, and an end card held at least 1.5 s.
- **Type.** With no brand font: Inter Tight 500/700/900, plus Instrument Serif Italic for one or two accent words a line, about 1.12x the size of its neighbours and in the accent colour. "Characterful" display faces (Cabinet Grotesk, Clash Display, Tanker, Boska, Gambarino) were rejected as silly: a novelty font does not fix an AI look. At 1080p nothing goes under 20 px, and line gaps stay at least 0.3x the font size, pulsing frames included.
- **Text motion.** Each word rises from behind its own baseline, clipped, on a cubic ease-out over about 0.7 s, 40 to 50 ms after the word before. Never an exponential ease-out: its tail crawls the last pixel while glyphs snap to whole pixels, and the operator saw the text wobble in every renderer. Render each word once to an RGBA tile, place it at fractional positions with a bilinear affine shift, and measure its centroid per frame to prove it moves every frame, then stops dead.
- **Restraint.** Beat pulse on the peak scene only, zoom at most 0.8% and shake at most 1.5 px (more was "a bit much and goes on too long"). Grain about 1%: half-resolution noise scaled up, weighted to mid-tones, new every second frame (3% fresh each frame was "overwhelming" and bloated the file). Glow from a quarter-resolution blur, never enough to wash out a saturated background. No freeze frame before a drop: only the music stops. Two or three transition types, repeated.
- **Show, then tell.** A scene of the product in use (a UI, a phone, an order moving) did more than any line of copy. Put it before the slogans, with the pulse calmed so it reads.
- **Readability.** Text holds at least 0.5 s per word plus 0.5 s. Keep 6% clear at the edges on 16:9; on 9:16 keep clear of the top 12% and the bottom 20%.

## The loop

- **Every frame is a function of time.** `frame(t)` depends on nothing but `t`, with any randomness seeded, so any moment renders on its own. That is what makes checking cheap.
- **Music first.** Synthesise it in NumPy, write the WAV and take the tempo from it: scenes change on bar lines, slams land on beats. With a voiceover, record it before timing any text.
- **Look before the full render.** Render a still from each scene at full visibility, plus one mid-transition and one on a beat pulse, tile them into one grid and `read` it: it shows you the pixels. Fix with small edits and look again; render the whole video only when the grid is clean. Iterations cost far more than rendering, and the grid caught real bugs every time.
- **Encode for the browser.** Pipe raw RGB frames to ffmpeg's stdin. H.264 at CRF 19 to 20 with `-pix_fmt yuv420p` and `-movflags +faststart` so it plays in the preview pane and on phones, AAC 192k (CRF 17 with heavy grain made 350 MB for 30 s). Normalise the mix to about −14 LUFS (`loudnorm=I=-14:TP=-1`) and confirm with `volumedetect`, since you cannot hear it.

## Voiceover

- Read the provider's current prompting guide for the exact model first (for eleven_v3, elevenlabs.io/docs/best-practices/prompting/eleven-v3): syntax differs by model and changes, and guessing cost about eight rejected takes. So far: `[emphasized]` is not a v3 tag and left audible gaps, invented tags can knock an accented voice off its accent, and several ellipses in a short line sound choppy. Add new lessons to this skill's NOTES.md.
- By ear, eleven_v3 clearly beat eleven_multilingual_v2, and flash sounded flat.
- `voice_setup` `get_voice` lists a voice's verified languages and models, but not as the final word: an accented clone not listed for v3 kept its accent across a blind A/B. Try one short line first; if the accent goes, use eleven_multilingual_v2 (SSML `<break>` for pauses) or change one voice setting at a time.
- You cannot hear the result, so the operator judges delivery: offer short test lines before a full script, and label A/B takes blind.
- Record with `audio_say` and `model: "narration"`. One call takes up to 4,000 characters and 30 seconds, so render a long script a section at a time with the same model and voice settings throughout. The result echoes `model` and `voiceSettings` (`{}` means the voice's stored settings): once the operator approves a read, pass those back on every call.
- A line that reads wrong is re-worded or re-tagged and rendered again; pitch-shifting, stretching or boosting a word was rejected as "a hack".
- Cut the take at its pauses (`silencedetect` at −35 dB, 0.18 s) and place each phrase on the scene it describes. Duck the music about 12 dB under speech with about 0.2 s smoothing, back up between lines, full for the drop and the ending.
- Time text to the voice, not the beat grid: transcribe the final mix with word timestamps (ElevenLabs speech-to-text, `scribe_v1`, word granularity, key through `vault-use`) and bring each line in about 0.05 s before its first word. Show the three or four load-bearing words, not subtitles, with the word the voice stresses in the accent colour and heaviest weight as it is spoken.
- `plan_limit` and `out_of_credits` from `audio_say` are the account's limits, not a login failure: tell the operator.

## Done

The MP4 is in the workspace, open beside the chat with `workspace_preview`, and your reply says in a line or two what is in it and offers two or three concrete changes.

## Limits

This makes motion graphics: type, shapes, colour, charts, synthesised music, a voiceover. Say so up front when the ask needs realistic footage, real people or sung vocals; a prompt for an AI video model is `video-production-router`'s job. Draw original marks and write original music; a real brand's logo comes from the operator's files, never from memory.
