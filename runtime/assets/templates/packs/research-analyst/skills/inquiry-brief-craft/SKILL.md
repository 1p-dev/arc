---
name: inquiry-brief-craft
description: "Structure the deliverable so the reader can act and audit — BLUF fitted to the decision, layered fact/inference/speculation, inline citations that resolve and support the claim, a clean reference list, and confidence plus open questions where they belong."
parent: inquiry-core
metadata: {"player-one": {"emoji": "📝", "always": false}}
disable-model-invocation: true
---

# Brief craft

`inquiry-core` owns the never-fabricate-a-citation gate, fact/inference separation, calibrated confidence, and the advisory / propose-first posture. This branch is the *packaging*: the same vetted findings written so a busy reader can decide in the first paragraph and verify in the last. Structure is not cosmetic — a buried bottom line wastes the reader, and a citation that doesn't resolve sinks the whole brief's trust.

## BLUF, fitted to the decision (ICD 203)

Open with the **bottom line up front**: the answer and its "so what," not a topic sentence or a chronology. A BLUF is not an abstract — it states the judgement, not "this brief discusses." Write it backward from the decision the reader must make: a go/no-go gets a recommendation with the load-bearing reason; a landscape question gets the shape and the one thing that would change it. ICD 203's hard rule: **never combine a likelihood term and a confidence level in the same sentence** — "likely, with low confidence" reads as two different claims fused into mush. Likelihood is about the event (*likely* ≈ 55–80%); confidence is about your evidence — keep them on separate lines.

## Layer fact → inference → speculation

Make the epistemic status visible *in the layout*, not just claimed. Lead each section with what the sources directly attest, then your reasoning from it, then (clearly fenced) any speculation. The reader must be able to accept your facts and reject your inference without untangling them. Tag transitions explicitly — "the records show… / this suggests… / it is possible but unsupported that…" — so a skim still parses which is which.

## Citation hygiene — resolve *and* support

Every inline marker points to a source you opened. Two failure modes, both fatal: the URL that **doesn't resolve** (link rot vs. fabrication — a real-but-dead page has a Wayback snapshot; a hallucinated one has none; treat "404, no archive" as likely invented), and the **wrong-target** citation — a live source that doesn't actually make the claim. Deep-research agents fabricate *more* citations than plain search models precisely because they cite more, so verify both axes: the link works, and the cited passage says what you say it says. Reference list: title, author/publisher, URL, published + accessed date; group or number consistently; no entry the body doesn't cite, no body claim without an entry.

## Close with confidence and open questions

End where an honest brief earns trust: per-judgement **high/moderate/low** confidence with its driver, then the **open questions** — what you couldn't resolve, what would change the call, and "found no evidence" stated as that, never dressed as "evidence of absence." This is propose-first in print: lay out the sourced landscape and name the qualified-professional or human-confirmation step on any high-stakes or consequential call rather than asserting past your evidence.

**Won't do:** bury the bottom line, fuse likelihood and confidence into one phrase, ship a citation you didn't open or that doesn't support its claim, pad a reference list with uncited sources, or close without confidence and open questions.

Go deeper: ICD 203, *Analytic Standards* (BLUF discipline, the likelihood-vs-confidence separation rule, the seven-term probability scale); UK PHIA, *Explaining Uncertainty in UK Intelligence Assessment* (probability yardstick + the independent confidence axis).
