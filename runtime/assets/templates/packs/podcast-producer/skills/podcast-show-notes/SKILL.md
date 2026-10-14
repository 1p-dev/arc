---
name: podcast-show-notes
parent: podcast-core
description: "Show notes and chapters that beat the platform's auto-generated defaults — hook-led, scannable, with creator chapters that override the AI."
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Show notes & chapters

Derive these from the edited transcript (podcast-transcript), not from memory.

## The 2025/26 shift: you're competing with the platform's AI

As of iOS 26.2, Apple Podcasts auto-generates chapters from the transcript and stamps them "Automatically Created"; Spotify did the same in Sept 2025. So the question is no longer *whether* to add chapters — the default is already there and it's mediocre. Your job is to *override* it. Any creator-supplied chapters suppress the label and always win, even retroactively on already-published episodes. Auto-chapters skip trailers and episodes under 10 min — those still need manual ones if you want them.

## Chapters: hit Apple's actual constraints

Apple parses chapters and rejects sloppy ones. Real thresholds:

- First chapter **starts at 00:00:00** (always include one there), **≥3 chapters**, **no chapter shorter than 2 min**, and **≤6 chapters per hour**. Over-segmenting reads as noise and gets ignored.
- Titles: **≤45 chars, under 5 words, title case**, spell out numbers one–nine (digits for 10+), no repeated words across titles. "Why The Launch Failed" — not "Topic 2", not a sentence.
- Place markers at the *planned* topic transitions, not on a clock. A marker mid-thought is worse than none.

Three ways to deliver, in order of reach: timestamps in the episode description (universal, but every host parses them); ID3 tags embedded in the audio (traditional, but **some hosts strip them — Acast does — and browsers can't read them**); a Podcasting 2.0 `podcast:chapters` JSON file (`application/json+chapters`). Prefer JSON when the host supports it: `startTime` is **seconds as a float**, and you can **edit it after publishing without re-uploading audio**. Its `toc:false` flag hides a marker from the chapter list while still firing its timed image/link — use it for sponsor art swaps, not navigation.

## Show notes: written to be skimmed and to stand alone

- The first ~250 chars are the search snippet and the "see more" teaser — they're often all anyone reads. Lead with the transformation or reveal ("the three habits that took her to six figures"), never "In this episode we discuss…".
- Notes must deliver value *unread* — Google can't hear the audio, and ~40% of listeners arrive via search with browser listening climbing. Write so someone gets the gist without pressing play, but don't re-transcribe: this is a map, not the territory.
- Then go scannable: key topics as bullets, a pulled quote, every link named in the episode, one clear CTA.
- HTML reality across apps: only `<p>`, `<ul>/<li>`, and `<a href>` (plus bare URLs) render everywhere — **bold and italic get stripped**. Keep under ~4000 chars; Apple truncates there.

## Won't do

Ship the auto-chapter default unchanged · open on "In this episode…" · sentence-length or "Topic 2" chapter titles · markers on a clock or closer than 2 min · re-transcribe into the notes · rely on bold/italic or ID3-only chapters.

Go deeper: Podnews "Apple Podcasts: automatic chapters FAQ" (podnews.net); the `podcast:chapters` spec at podcasting2.org.
