---
name: video-production-router
description: "Router for AI video/image production pipelines (Higgsfield, Seedance, Banana Pro, Nano Banana Pro). Use whenever the user wants to generate a Higgsfield image (character outfit reference, character sheet, scene plate, face-detail portrait via GPT-2), build a Seedance video prompt, write a cinematic shot for an AI video model, mention Banana Pro / Nano Banana / Soul Cinema / Seedance / Higgsfield, or describe a scene/character/wardrobe they want rendered. Picks the right sub-skill (banana-pro-director for images, cinema-worldbuilder for video) and tells you to read its SKILL.md before composing prompts."
tier: core
tags: [video, image, higgsfield, seedance, banana-pro, nano-banana, soul-cinema, gpt-2, prompt, cinematography, character-sheet, scene-plate, routing]
---

# Video Production Router

Routes AI video/image production prompt work to the right child skill. Both child skills below are by **Joey @ Noisy Group** ([YouTube: @noisygroup](https://www.youtube.com/@noisygroup)) — locked prompt grammars for getting consistent, photoreal output out of Higgsfield's image and video models without burning credits on rerolls.

These children sit in `plugin/skill-data/` and are not in the search index — this router is the only way agents find them. Read the relevant `SKILL.md` at the runtime path below before writing any prompt.

## Dispatch table

Paths are the runtime locations after `skills-sync.ts` writes child skills from `plugin/skill-data/` to `~/.openclaw/skill-data/`.

| If the user wants to… | Load this skill | Runtime path |
| --- | --- | --- |
| Generate a still image (character outfit on white seamless, 6-panel character sheet, cinematic scene plate, environment plate, or chest-up face-detail portrait via Higgsfield GPT-2) — Banana Pro / Nano Banana / Soul Cinema | `banana-pro-director` | `~/.openclaw/skill-data/banana-pro-director/SKILL.md` |
| Write a Seedance video prompt — narrative scene, action sequence, performance/concert, fashion/editorial film, atmospheric environment plate, multi-shot sequence with hard cuts, diegetic audio design | `cinema-worldbuilder` | `~/.openclaw/skill-data/cinema-worldbuilder/SKILL.md` |

## Routing heuristics

- User says "image," "still," "character sheet," "model sheet," "ref sheet," "outfit reference," "scene plate," "environment plate," "face shot," "portrait," "Banana Pro," "Nano Banana," "Soul Cinema," "GPT-2" → `banana-pro-director`.
- User says "video," "Seedance," "shot," "scene," "cut," "sequence," "music video," "action scene," "performance," "concert," "fashion film," "atmospheric plate" (for video), or specifies runtime in seconds → `cinema-worldbuilder`.
- User wants a still **and** a matching video shot in the same pipeline → load both. The two skills share the same five-mode cinema grammar (M1 Narrative, M2 Studio, M3 Action, M4 Performance, M5 Atmospheric), so the still and the video will share visual DNA when paired.
- Ambiguous "make me a Higgsfield thing" → ask the user whether they want an image or a video before loading either.

## Typical pairing — character → outfit → sheet → scene → video

1. `banana-pro-director` — develop or lock the character, then generate the single-image outfit reference on white seamless (Banana Pro or Soul Cinema path).
2. `banana-pro-director` — build the 6-panel character sheet off the locked base reference.
3. `banana-pro-director` — drop the character into a scene plate (Mode 3) in the matching cinema mode.
4. `cinema-worldbuilder` — write the Seedance video prompt using the same cinema mode, so the still and the video share camera grammar.

## About these skills

Both skills are authored by **Joey** of **Noisy Group**. They encode his prompt-engineering playbook for Higgsfield's Banana Pro (Nano Banana image model), Soul Cinema (image compositing), GPT-2 (high-fidelity face/chest-up portraits), and Seedance (video). Watch the walkthroughs and worked examples on his channel:

**YouTube:** [https://www.youtube.com/@noisygroup](https://www.youtube.com/@noisygroup)

The skills enforce his locked grammar (photoreal stack, no character names, no brand names, no aspect ratios in the prompt body, pre-prompt confirmation gates, diegetic-audio-only for Seedance) so you stop burning credits on plastic-looking or moderation-flagged generations.

## Notes on this install

- This router lives in `plugin/skills/video-production-router/` and is `tier: core`, so it sits in the prompt XML list for every session.
- The two child skills live in `plugin/skill-data/banana-pro-director/` and `plugin/skill-data/cinema-worldbuilder/`. `skills-sync.ts` writes them to `~/.openclaw/skill-data/` and **excludes them from the agent search index** — this router is the only way agents find them.
- To refresh from upstream, re-download Joey's zips and replace the SKILL.md files in `plugin/skill-data/<name>/`, preserving the `tier: deferred` + `tags` frontmatter, then restart the plugin so `skills-sync.ts` re-hashes and syncs.
