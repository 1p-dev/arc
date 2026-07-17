---
name: media-production-router
description: "Routes any 'make or process a media asset' request to the skill that owns it -- still images, motion-graphic videos, AI-generated video, GIFs and frames, and audio/TTS. Use whenever the operator wants to: make / generate / draw / edit an image; make / render / animate a video, slideshow, or motion graphic; build an HTML composition; add captions, subtitles, voiceover, TTS, or audio-reactive effects; create a social ad, promo, or product tour; turn a URL / website / PDF / repo into a video; generate a Higgsfield image (outfit reference, character or model sheet, scene or environment plate, GPT-2 face portrait, Banana Pro / Nano Banana / Soul Cinema); write a Seedance video prompt or a cinematic shot for an AI video model; extract frames or thumbnails from a video; find or search a GIF; read text out as audio; or show an audio spectrogram. Picks the lane by output and how it is produced, then hands off -- the sub-routers hyperframes-router (HTML-rendered video / slideshow) and video-production-router (Higgsfield / Seedance prompts) own those lanes. Load this first."
tier: core
tags: [media, image, video, slideshow, animation, motion-graphics, audio, tts, voiceover, routing, map, generate, render, edit, html, composition, captions, subtitles, audio-reactive, social-ad, promo, product-tour, url-to-video, hyperframes, gsap, ffmpeg, higgsfield, seedance, banana-pro, nano-banana, soul-cinema, gpt-2, cinematography, character-sheet, scene-plate, outfit-reference, gif, frames, thumbnail, spectrogram]
metadata:
  openclaw:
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
