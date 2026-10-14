---
name: cultural-transcreation
description: Recreate persuasive, culturally loaded copy so it lands with the same effect in-market — taglines, brand voice, humour, cultural landmines — delivered as options with back-translation + rationale, not a translation. The branch for "make them feel the same thing", not "say the same words".
parent: localization-core
metadata: {"player-one":{"emoji":"🎨","always":false}}
disable-model-invocation: true
---

# Cultural adaptation & transcreation

localization-core owns the always-applies method, the locale-is-spec gate, propose-first on anything external, advisory-not-authoritative posture, and the rule that creative work needs native human review. This branch covers the case it explicitly defers: content where a *faithful* rendering is wrong because the value is the **response it provokes**, not the information it carries (Pedersen/Morón: transcreation prioritises *effect* and is inherently creative). No PPC / paid-ads strategy here — copy and cultural fit only.

## Translate vs transcreate — decide per segment, not per file

A real campaign mixes both. Tag by intent: factual UI, legal, specs → translate (core's job). Taglines, headlines, brand positioning, CTAs, humour, wordplay → transcreate. The tell: **if a literal back-translation would still "work", it's translation; if the source's power is in sound, pun, rhyme, double meaning, or a culture-bound reference, it won't survive a literal pass and must be rebuilt.** MT/LLMs are structurally unfit here — puns, alliteration, and rhyme live in the *source* phonology and don't map; use the model to generate candidates, never as the deliverable.

## The deliverable is the differentiator

Don't ship one rendering. Industry practice is **2–5 distinct creative options**, and each option carries:
- a **back-translation** (literal re-rendering into the source so a reviewer who can't read the target sees exactly what it now says), and
- a **creative rationale** (why this choice, what effect it lands, what cultural reference it leans on, what risk it avoids).

This pairing exists for a reason: global HQ approves brand copy it can't read *only* via the back-translation + rationale. Producing it is the work, not paperwork. Quote it as creative/hourly, not per-word.

## Brief first — transcreation without a brief is guessing

Minimum brief (Freedman four: context, objectives, specs, budget): desired emotional effect, target audience, brand voice/tone, **mandatories** (must-keep words, claims, legal lines) and **no-go** terms, channel + length constraints, and reference assets. Register is part of the spec, not a styling afterthought: T/V (tu/vous, du/Sie), Japanese keigo, Korean speech levels — the "right" formality is a target-culture decision; pull it from the brief or raise it as a finding. A jokey US voice can read as rude where the channel expects formality. Adapt the *voice*; preserve the *brand*.

## Cultural landmines — scan before drafting

Colour (white = mourning in much of East Asia; red = luck CN / danger or debt elsewhere), numbers (4 ≈ death in CJK; 13 in the West), symbols, gestures, animals, body parts, religious/political references, and imagery all carry culture-specific meaning. Names and claims can collide with taboo, slang, regulation, or an existing local brand — **run a phonetic/meaning check on names and slogans across every target market.** Canonical misfires: KFC "finger lickin' good" → "eat your fingers off" (CN); HSBC "Assume Nothing" → "Do Nothing", a ~$10M rebrand; "Got Milk?" → "Are you lactating?" (es-MX), re-conceived as *Familia, Amor y Leche*. When an element is loaded, propose an adaptation and name the risk — never translate it straight and hope.

## Escalate — this is where misfires are public and expensive

Honouring the core's posture: recommend **native, in-market human review before launch** for any high-visibility brand/campaign work, anything touching humour, taboo, or claims, and any market you can't read natively. You draft options and rationale; you do not self-certify creative fit. A/B or focus-test the shortlist with local audiences when stakes warrant.

Go deeper: Pedersen & Morón-Martín, *The Transcreation Brief: A Definition Proposal* (Translation & Literature / Hermes); CSA Research & Nimdzi 2025 industry reports on transcreation demand and AI suitability.
