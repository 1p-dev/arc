---
name: media-production-router
description: "Router for making or processing any media asset: generate, draw or edit an image; make or animate a video, explainer, promo, social ad or motion graphic with its own soundtrack; voiceover and TTS; Higgsfield images and Seedance video prompts; frames, thumbnails, GIFs, spectrograms. Picks the lane and hands off."
tier: core
tags: [media, image, video, mp4, animation, motion-graphics, audio, soundtrack, music, tts, voiceover, routing, map, generate, render, edit, captions, social-ad, promo, explainer, ffmpeg, higgsfield, seedance, banana-pro, nano-banana, soul-cinema, gpt-2, cinematography, character-sheet, scene-plate, outfit-reference, gif, frames, thumbnail, spectrogram]
metadata:
  player-one:
    emoji: "🎬"
    always: false
    summary: "Map for making or processing media: generate or draw an image or picture, make or animate a video, explainer, promo, social ad or motion graphic, write a prompt for an AI video model (Seedance, Higgsfield) or a photoreal character or outfit sheet, voiceover, narration and text-to-speech, a spoken reply in chat, extract frames or thumbnails from a video, find a GIF, an audio spectrogram. It picks the lane by output and method and hands off to image-generation, make-video, video-production-router, voiceover, audio-respond, sherpa-onnx-tts, video-frames, gifgrep or songsee. PDFs and decks are pdf and presentations."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for making or processing media (image / video / slideshow / audio). Load-on-demand router (not force-loaded), reached from common-router.
---

# Media Production Router

A thin map for making or processing any media asset -- image, video, motion graphic, or audio. Route by the **output** and **how it is produced**, then load the named skill with `skills_load` and stop here. Some lanes are sub-routers: load them and follow their own table; do not reach past them to their children.

## The two forks that matter

- **Two kinds of "image."** Everyday text-to-image -> `image-generation`. A locked photoreal Higgsfield asset (outfit reference, character / model sheet, scene plate, GPT-2 portrait) -> `video-production-router` (it owns `banana-pro-director`).
- **Two kinds of "video."** An MP4 you **render yourself from code** (explainers, promos, social ads, title sequences, beat-synced clips, any motion graphic, with a soundtrack) -> `make-video`. A **prompt for an external AI model** (Seedance / Higgsfield cinema shot, multi-shot sequence) -> `video-production-router` (it owns `cinema-worldbuilder`). "Make me a video" means `make-video` unless the operator wants realistic footage or names an AI video model.

## Dispatch table

| The request | Load |
|---|---|
| Generate or draw an image from a text prompt | `image-generation` |
| Photoreal Higgsfield still (character sheet, outfit ref, scene plate, portrait) | `video-production-router` -> banana-pro-director |
| Make or animate a video, explainer, promo, social ad or motion graphic, with its soundtrack | `make-video` |
| Write an AI video prompt (Seedance / Higgsfield cinema shot) | `video-production-router` -> cinema-worldbuilder |
| Extract frames / clips / thumbnails from a video file | `video-frames` |
| Find a GIF or pull stills from one | `gifgrep` |
| Speak text as inline audio in chat | `audio-respond` |
| Narration or a voiceover where delivery matters (emphasis, emotion, an accented voice) | `voiceover` |
| Offline / local text-to-speech file | `sherpa-onnx-tts` |
| Visualise audio as a spectrogram image | `songsee` |

The sub-router `video-production-router` owns its own hidden child skills -- load it and follow its table.

**Not this:** PDFs and presentation decks are document work, not media. Route them through `pdf` or `presentations`; route collaborative prose through `editing-documents`.
