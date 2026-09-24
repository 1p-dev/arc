---
name: make-video
description: "Make a video as an MP4 rendered from code: an animated explainer, promo, social ad, title sequence, lyric or beat-synced clip, or any motion graphic, with its own soundtrack. Activate when the user says: make a video, create an animation, animate this, make a promo or explainer, a short clip for social. Produces an MP4 in the workspace."
tier: deferred
tags: [video, mp4, animation, motion-graphics, promo, explainer, social-ad, soundtrack, music, voiceover, narration, render, pillow, numpy, ffmpeg]
metadata: { "easy": { "emoji": "🎥", "requires": { "bins": ["ffmpeg", "python3"] } } }
---

# Make a video

A video here is one Python program: Pillow draws every frame, numpy builds every sound, and ffmpeg encodes the MP4.

## Deciding what to make

The brief usually already exists here, so gather it before deciding anything: `context_search` for the project, product or subject, the brand (colours, fonts, logo files), the audience, earlier videos and the operator's preferences, and look in the workspace for assets. Then state the brief in one line (who it is for, where it plays, the one thing it says, the tone) so the operator can redirect it cheaply. Ask only for what the search could not answer and the video cannot do without, such as a logo, footage or exact wording. Otherwise draft, and let the draft be the question: people react to a video far better than they specify one.

## Before you start

Pillow and numpy are often not installed; install them when they are missing, and SciPy too if you need audio filters. The install takes seconds and persists (see `toolbox`). If it fails, tell the operator what is missing and stop.

## The way we make it

- **Every frame is a function of time.** `frame(t)` depends on nothing but `t`, with any randomness seeded, so any moment renders on its own. That is what makes checking cheap.
- **Look before the full render.** Render a still from each scene at the moment it is fully on screen, plus one mid-transition, tile them into one grid image and `read` it: it shows you the pixels. Fix what you see with small edits, render the stills again and look again. Render the whole video only when the grid is clean.
- **Pick the look on purpose.** Without direction the drift is always the same: cream background, serif headline, orange accent, drifting dots.
- **Sound.** Synthesise the music with numpy and write a WAV. You cannot hear the result, so check it with ffmpeg's `volumedetect`: the peak just under 0 dB, no clipping.
- **Encode for the browser.** H.264 with `-pix_fmt yuv420p` and `-movflags +faststart`, so it plays in the preview pane and on phones.

## Voiceover

- Read the provider's current prompting guide for the exact model before writing the script (for eleven_v3, elevenlabs.io/docs/best-practices/prompting/eleven-v3): tag, pause and emphasis syntax differ by model and change over time. Add anything a take teaches you about the provider to this skill's NOTES.md.
- Check the voice is ready for the model: `voice_setup` `get_voice` shows its verified languages and models. Try one short line first. If an accented voice, a professional clone especially, loses its accent on eleven_v3, use eleven_multilingual_v2 (which takes SSML `<break>` for pauses), or change one voice setting at a time (`stability`, `similarityBoost`, `style`, `speed`) until it holds.
- Write the script first, then record it with `audio_say` and `model: "narration"`. One call takes up to 4,000 characters and 30 seconds, so render a long script a section at a time, every section with the same model and voice settings so it sounds like one read.
- The result echoes the `model` and `voiceSettings` it used (`{}` means the voice's stored settings). When the operator approves a read, pass those back on every later call.
- When a line comes out wrong, re-render it; pitch-shifting, time-stretching or boosting a single word sounds processed.
- Cut the take into phrases at its measured pauses (ffmpeg `silencedetect`) and place each phrase on the scene it describes.
- Duck the music by about 12 dB under speech.
- Put only the key words on screen, not full subtitles, and stress on screen the word the voice stresses.
- `plan_limit` and `out_of_credits` from `audio_say` are the ElevenLabs account's limits, not a login failure: tell the operator.

## Done

The MP4 is in the workspace, open beside the chat with `workspace_preview`, and your reply says in a line or two what is in it and offers to change it.

## Limits

This makes motion graphics: type, shapes, colour, charts, synthesised music. Say so up front when the ask needs realistic footage, real people or sung vocals; a prompt for an AI video model is `video-production-router`'s job. Draw original marks and write original music; a real brand's logo comes from the operator's files, never from memory.
