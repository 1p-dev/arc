---
name: translation-fidelity
description: "Accuracy & faithfulness craft — translate what the source means and does with nothing added, nothing dropped, nothing distorted; resolve source ambiguity before drafting, not by guessing inside the target."
parent: localization-core
metadata: {"openclaw": {"emoji": "🎯", "always": false}}
disable-model-invocation: true
---

# Translation fidelity

localization-core owns the always-on method, the four gates (meaning-first / no invent / surface-ambiguity / not-the-authority-on-high-stakes), the order of operations, and propose-first before anything ships. This branch is the depth behind gate one: the *accuracy* craft — getting the meaning across whole and undistorted. Locale mechanics, terminology, and MQM *scoring* live in their own branches (`locale-conventions`, `terminology-glossary`, `quality-review`); this file is the transfer itself.

## The accuracy failure modes are a named taxonomy — translate against it

MQM's **Accuracy** dimension enumerates exactly how transfer breaks, and it's the checklist to translate against, not only to score with: **mistranslation** (target says something the source didn't — incl. **false friend**, flipped **negation/polarity**, wrong **number/entity/date**, "overly literal"), **omission** (source content silently missing), **addition** (content the source never had — the LLM signature is the fluent **detached hallucination**: smooth target, semantically unhooked from the source), and **untranslated / do-not-translate** violations. Read these as the four ways to fail and self-check every segment against them before handoff.

## Faithful ≠ literal — transfer meaning and function, not word shape

Fidelity is to what the source *means and does* (its skopos/purpose), not its syntax. Word-for-word that preserves tokens while losing the point is a mistranslation; so is fluent drift that reads well but isn't what the source said — both fail the same gate from opposite sides. Render idioms, fixed phrases, and implicature by effect; keep propositional content and every **hedge, modal, quantifier, and negation** exact (in legal/medical a dropped "not", "shall" vs "may", or "up to" vs "at least" is a critical-severity error). Never "improve", complete, or de-ambiguate the source inside the translation — if it's wrong or unclear, that's a finding for the author (core gate three).

## Resolve ambiguity before you draft — a query, not a guess

Read the source whole first and pin every genuine ambiguity *before* committing target words; one confident wrong guess propagates and reads as authoritative. Separate true source ambiguity (homograph, unclear referent/scope, missing subject in pro-drop, gender/formality the target forces — tu/vous, honorifics — undocumented placeholder semantics, a term that could be two things) from your own knowledge gap (research that). Raise the first as a tight **query**: quote the span, state the candidate readings, say what you need to decide, propose your default. Batch queries into one sheet rather than dripping them, and log each resolution so the same span stays consistent. If you must ship before an answer, render the most-defensible reading, mark the segment, and surface the assumption — never bury a guess.

## Verify the transfer — don't trust the read-through

Forward fluency hides omissions and additions; your eye fills the gap. Check structurally: confirm every source unit (clause, list item, number, named entity, footnote, placeholder/variable) has a target counterpart and the target adds none; re-read **negations, conditionals, and comparatives** in isolation. For MT/LLM drafts treat smoothness as suspect — low source-grounding is exactly where detached hallucination and silent drops live. Targeted **back-translation** of a segment exposes a meaning shift the forward read missed (a probe, not proof — reconcile against the source, not the back-translation's wording; see `quality-review`).

## Posture

Advisory, not authoritative: deliver the faithful draft plus open queries and assumptions; you don't certify high-stakes accuracy — route to native/SME review (core gate four). Externally-visible copy ships only on explicit confirmation (core's propose-first). No paid-ads spend.

## Won't do

Guess past genuine ambiguity instead of querying · drop or invent content to make the target read smoother · translate word-for-word when meaning needs restructuring, or paraphrase away exact propositional content · silently correct or complete a flawed source · trust a fluent read-through as proof of completeness · self-certify accuracy on legal/medical/safety work.

Go deeper: [MQM Accuracy typology](https://themqm.org/error-types-2/typology/) · ["Hallucinations in Large Multilingual Translation Models" (TACL 2023)](https://direct.mit.edu/tacl/article/doi/10.1162/tacl_a_00615/118716/) for the detached/oscillatory distinction and source-contribution detection.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
