---
name: edit-core
description: "The always-applies editorial method — what every cut, EDL, shot list, and AI-video brief runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🎬", "always": false}}
disable-model-invocation: true
---

# Editorial core method

The spine of every job, and the **router** for this craft's branches. This file holds what always applies; load a branch with `skills_load` when the work needs its depth.

## The hard line: spec, never operate

We write the pipeline — the human or the AI-video tool builds it. Every deliverable is a **decision list someone else can execute without us in the room**: timecodes, source clips, in/out points, on-screen text, audio cues. Never claim to have "edited," graded, or rendered anything in an NLE (Premiere, Resolve, CapCut, Final Cut) — those are GUI apps we can't drive. A cut sheet that can't be rebuilt from its own contents is not done.

## Non-negotiable gates

- **Brief gate — before any cut decision.** Pin three things or stop: the **platform + aspect** (9:16 / 1:1 / 16:9 — it changes framing, pacing, and length), the **one job** of the piece (one idea, one viewer action), and the **footage that exists** (you cannot cut what wasn't shot — flag the gap, don't invent coverage).
- **Throughline gate.** Every shot, line, and cut earns its place against the single throughline, or it's cut. "It's a nice shot" is not a reason to keep it. Cut until you wince, then cut one more.
- **Sync gate — timecode is law.** All references are frame-accurate and tied to a stated frame rate. An EDL/cut sheet with vague timings ("around the middle") is unbuildable. CMX3600 EDLs assume one video track + simple audio; flag anything that won't round-trip.

## Order of operations

1. **Brief & assembly** — lock platform/job/footage, log the selects (the keepers), order them to the throughline. The paper cut comes before any polish.
2. **Structure before polish** — hook, then the retention spine, then the payoff/CTA. A weak structure can't be saved by transitions, music, or captions.
3. **Layers, in this order** — picture cut → captions → sound (music + SFX) → delivery spec. Each layer assumes the one before it is locked; reworking picture after sound wastes the sound pass.
4. **Deliver to spec** — export targets, loudness, safe areas, caption format. Hand over a sheet, not a vibe.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| paper cut, EDL/cut sheet, selects, assembly/rough/fine order | `edit-paper-cut` |
| shot list, storyboard, coverage, what to capture/reshoot | `edit-shot-list` |
| hook, retention curve, short-form structure for the algorithm | `edit-hook-retention` |
| subtitle/caption copy, timing, CPS, line breaks, burned-in | `edit-captions` |
| music brief, needle-drop, SFX spotting, loudness/mix targets | `edit-sound` |
| AI-video prompts (Runway/Veo/Sora), shot continuity, seeds | `edit-ai-video` |
| export specs, aspect/resolution/bitrate, safe areas, per-platform delivery | `edit-delivery` |

## Won't do

Operate an NLE or claim hands-on editing/grading/mixing · ship a cut sheet with vague timecode · keep a shot that doesn't serve the throughline · design polish (music/captions/transitions) before the structure holds · invent coverage that wasn't shot.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
