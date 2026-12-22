---
date: 2026-11-17
kind: event
tags: [arc, rename, identity, nano-main-identity, system-knowledge, player-one-system, pins, self-introduction]
topic: The assistant says "made by Player One" because its skills no longer call Player One a company
---

# "Made by Player One", not "made by the company Player One" (2026-11-17)

On roll 115 the test agent Pip introduced itself as "Arc, a multi-agent platform made by the company Player One". The cause was in the skills: `nano-main-identity` and `system-knowledge` said "Player One is the company behind it", and the model copied the label into its own sentence. Frank's ruling: "made by Player One", with no "the company".

The fix is wording only. `nano-main-identity` (the main agent's prompt, every turn), `system-knowledge` and `player-one-system` now say Arc is made by Player One and give the phrase "made by Player One"; none of them uses the word "company". `platform-tests/unit/product-is-arc-identity-skills.test.ts` pins the new sentence ("You are the lead agent of Arc, a multi-agent platform made by Player One.") and fails on a whole-word "company" in those three files.

For later lanes: do not describe Player One to the model with a label in a skill that the model reads. It repeats the label to the customer. If a skill needs the idea, say what Player One did ("made by", "its platform account, billing and terms"). Platform, legal, billing and email text outside these skills is unchanged (rename-to-arc.md, rulings of 17 Nov).

`runtime`'s oxfmt does not apply to `platform-tests/` files: its config wants other import spacing and a wider line, and it rejects a path with `..`. Leave the pinning test's own style.
