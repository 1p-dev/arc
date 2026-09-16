---
name: media-production-router
description: "Router for making or processing any media asset: generate, draw or edit an image; render or animate a video, slideshow or motion graphic; captions, subtitles, voiceover, TTS, audio-reactive effects; social ads, promos, product tours; a URL, PDF or repo turned into video; Higgsfield images and Seedance video prompts; frames, thumbnails, GIFs, spectrograms. Picks the lane and hands off."
tier: core
tags: [media, image, video, slideshow, animation, motion-graphics, audio, tts, voiceover, routing, map, generate, render, edit, html, composition, captions, subtitles, audio-reactive, social-ad, promo, product-tour, url-to-video, hyperframes, gsap, ffmpeg, higgsfield, seedance, banana-pro, nano-banana, soul-cinema, gpt-2, cinematography, character-sheet, scene-plate, outfit-reference, gif, frames, thumbnail, spectrogram]
metadata:
  easy:
    emoji: "🎬"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The map for making or processing media (image / video / slideshow / audio). Load-on-demand router (not force-loaded), reached from nano-common-router.
---

# Media Production Router

A thin map for making or processing any media asset -- image, video, motion graphic, or audio. Route by the **output** and **how it is produced**, then load the named skill with `skills_load` and stop here. Some lanes are sub-routers: load them and follow their own table; do not reach past them to their children.

## The two forks that matter

- **Two kinds of "image."** Everyday text-to-image -> `image-generation`. A locked photoreal Higgsfield asset (outfit reference, character / model sheet, scene plate, GPT-2 portrait) -> `video-production-router` (it owns `banana-pro-director`).
- **Two kinds of "video."** An mp4 you **render deterministically from HTML you author** (slideshows, compositions, captions synced to audio, motion FX, baked voiceover, URL -> video) -> `hyperframes-router`. A **prompt for an external AI model** (Seedance / Higgsfield cinema shot, multi-shot sequence) -> `video-production-router` (it owns `cinema-worldbuilder`). "Make me a video" is genuinely ambiguous -- ask which if it is not clear.

## Dispatch table

| The request | Load |
|---|---|
| Generate or draw an image from a text prompt | `image-generation` |
| Photoreal Higgsfield still (character sheet, outfit ref, scene plate, portrait) | `video-production-router` -> banana-pro-director |
| Make a video, slideshow, promo, or motion graphic from HTML you author (captions, transitions, animated text, URL -> video) | `hyperframes-router` |
| Write an AI video prompt (Seedance / Higgsfield cinema shot) | `video-production-router` -> cinema-worldbuilder |
| Extract frames / clips / thumbnails from a video file | `video-frames` |
| Find a GIF or pull stills from one | `gifgrep` |
| Speak text as inline audio in chat | `audio-respond` |
| Offline / local text-to-speech file | `sherpa-onnx-tts` |
| Visualise audio as a spectrogram image | `songsee` |

The two sub-routers (`hyperframes-router`, `video-production-router`) own their own hidden child skills -- load the sub-router and follow its table.

**Not this:** PDFs and presentation decks are document work, not media. Route them through `pdf` or `presentations`; route collaborative prose through `editing-documents`.
