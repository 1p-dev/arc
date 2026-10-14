---
name: edit-ai-video
parent: edit-core
description: "AI-video prompt design for Veo/Sora/Runway/Kling: per-model mental models, the reference-not-seed continuity truth, lens/physics language, and the burned-in-subtitle trap."
metadata: {"player-one": {"emoji": "🤖", "always": false}}
disable-model-invocation: true
---

# AI-video prompt design

edit-core says we spec, the tool builds — here that spec is the shot prompt. One clip per prompt; name the camera move, lighting, and aspect every time. That's table stakes. Below is what actually moves the needle on 2025-2026 models.

## Continuity: reference images, not seeds

The seed-locks-the-character belief is wrong and wastes generations. Seeds are **not deterministic across model versions** — the Veo 3→3.1 bump changed the noise schedule and silently invalidated every old seed. **High guidance/detail overrides the seed too**: a dense prompt dominates the noise init, so the same seed barely moves the output. A seed only re-runs a near-identical take *within one model version and one prompt*. The real continuity lever is **reference/ingredient images**:
- **Runway Gen-4 References** — upload up to 3 refs, tag them (`@John`), prompt `@John plays guitar`. Entity-level locking that survives new angles and lighting. This, not seeds, is how you hold a face across clips.
- **Veo ingredients** — same idea, but a hard gotcha: an ingredient is **ignored unless you name it in the text prompt**. Uploading it isn't enough.
- Within a sequence, still reuse the **exact same subject phrasing** in every prompt — paraphrase re-rolls the look. Refs cut drift; identical wording closes the gap.

## Each model wants a different mental model

Generic prompting underperforms badly — match the model's nature:
- **Sora 2 = physics simulator.** Describe *why* an action happens (force, fulcrum, surface tension), not just what's seen. Keep interactions simple: **2-object beats 5-object** — complex multi-object scenes glitch into morphing/teleporting. Cameo for a consistent synthetic actor; "timeline prompting" for multi-shot in one gen.
- **Veo 3.1 = data renderer.** Prose with sensory detail per DeepMind's own guide — the JSON-prompt hype is mostly third-party folklore; structure aids multi-scene control but isn't magic. Strong native audio and lip-sync; ingredients + first/last-frame interpolation are its edge.
- **Runway Gen-4.x = kinetic sculptor.** Stop describing looks, describe **forces**: weight words (dense, hollow, weighted), interaction verbs (impacts, crumples, recoils), Director-Mode tokens (`truck left`, `dolly in`). Failure mode: weightless or morphing motion.
- **Kling 2.5+ = choreographer.** Time-coded beats with synced audio cues; **keep each dialogue line 3-5s max** — long monologues and overlapping speech desync. Elements for character carry; Motion Control to transfer a reference video's exact movement.

## The Veo subtitle trap (the gotcha that burns hours)

Veo bakes **garbled subtitles into the pixels** whenever it detects dialogue — not a toggleable track, and it ignores "no subtitles" alone. Defuse it:
- Use the colon form: `She says: "we leave at dawn"` — the colon before the line suppresses the caption far more reliably than the bare form.
- Drop quotation marks and contractions in non-spoken text ("I am" not "I'm") so the model doesn't read it as a line to caption.
- Still append a negative block: `no subtitles, no captions, no on-screen text`.
Caught late, the only fixes are re-rolling (costs credits) or cropping.

## Language and length

Camera/optics terms land ("85mm, f/1.4, low-angle, slow dolly in"); mood adjectives ("dreamy cinematic") don't. But **over-prompting fails as hard as under-prompting** — past a point, extra clauses fight each other and confidence drops. One concrete subject, one move, one lighting note, physics where it matters; stop there.

## Won't do / pitfalls

Won't: lean on seeds for cross-clip identity · cram a 5-object physics scene into one Sora prompt · paraphrase the subject between clips · ship Veo dialogue without the colon + negative block. Pitfalls: unnamed Veo ingredient (silently ignored); >5s Kling dialogue lines (desync); describing Runway by appearance instead of force; assuming a seed survives a model-version bump.

Go deeper: Google DeepMind, "Veo prompt guide" (primary; prose + `Audio:` + dialogue-in-quotes); MIT Technology Review, "Veo 3 has a subtitles problem" (the burned-in-caption failure and why).
