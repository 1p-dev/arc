---
date: 2026-11-12
topic: Decision Models page polish after roll 27 (the name in the catalogue rows, the Test result line's room, the duplicated "Usable now" list), catalogue revision 209
---

# Decision Models polish (roll 27 findings)

The Test button works live on dev-host (OpenAI `gpt-6-luna · 2481ms · Said yes (100%)`, TypeSafe `jev-1.13.0 · 244ms · Said yes (99%)`, no key in the output). Three small things from the roll:

- **The name.** The older decision model rows still said "Judgement Models" (the OpenAI Luna row and the four Vercel AI Gateway decision rows), and TypeSafe's Jev row said "judgments" in its tagline and description. They now say Decision Models, and Jev's tagline reads "Typed decisions with probabilities". Catalogue revision 209 (lock and compiled copy rewritten). The pending news item (revision 208's, not yet published: the live index is at revision 197) had one "Judgement Models" bullet; it reads Decision Models now, so no `--replace-news` is needed. The runbook's page list says Decision Models, in menu order.
  - **Left alone on purpose:** internal identifiers (`judgement` grade and role, `judgementModel`, `JudgementAdapter`, `judgement-contract.ts`), the legacy `/admin/judgement-models` redirect, the skills' own "formerly called judgement models" notes, and the `decide` tool's descriptions in the tool catalogues (`tool-catalog.ts`, `tools/registry/catalog.ts`, `player-one-tools.ts`, `agent-tool-groups.ts`, `docs/technical/reference/tools.md`), which still say "judgment model" and are model-facing and pinned by tests: a separate change if wanted.
- **The Test result line was cut short.** It sat beside the button, so the button took part of the card's width and `truncate` cut `Said yes (100%)` at "(10…" with room left on the card. It now has a row of its own under the button, as the Providers page's Test result does, so it is cut only when it overflows the whole card. A failure still wraps.
- **"Usable now" listed a model twice.** The refusal for a pin the judge cannot use joined the chain's usable models and the opt-ins, and a model can be in both (OpenAI's `gpt-6-luna` is the provider's fallback row and a `limited` opt-in). The list is now de-duplicated (`pinNotUsable` in `judge/service.ts`).
