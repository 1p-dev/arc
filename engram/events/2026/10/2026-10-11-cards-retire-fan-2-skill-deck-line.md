> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The ui-cards skill's deck line says when a deck fits (rulings 81 and 84, lane cards-retire-fan-2)

2026-10-11. Lane file: an internal plan. Not merged or deployed at the time of writing.

## Why

With the fanned-cards recipe retired (DECISIONS 84), `ui_show` answers a call for it with "for a deck to leaf through, load the ui-cards skill and compose it from components". The skill's one line on the deck is therefore the only place an agent learns when a deck fits. It still said "eight to twenty similar things with a picture each", the count ruling 81 found was linked-rows' moment.

## What a future agent must know

- **The line** (`runtime/scripts/ui-cards-skill.prose.md.tmpl`, under `## The tools`, regenerated into `runtime/assets/skills/ui-cards/SKILL.md` by `pnpm ui-cards:skill:gen`): "Use a deck (`CardStack`) for picture-led things browsed one at a time, where the picture is the content and the facts its caption: photos, artwork, profiles, cards. Never use it for things to compare, since it hides the others; otherwise a list is the default."
- **Pinned** in `runtime/src/agents/skills/ui-cards-skill.parity.test.ts` (exact text, no "eight to twenty", `CardStack` twice in the skill: this line and the component list). Nothing pinned it before; a change to when a deck fits now has to change the test too.
- **Nothing else moves.** `## The tools` is in no fluency-harness prompt set (they include `Building from components`, `Player One's rules` and `Examples`); the skill is loaded on demand, never in the prompt, so the cards section (3,974 bytes) and its pins do not move; the bundled skills index with each skill's md5 is a build artefact, written by `runtime/scripts/build-skills-index.mjs` at build time, not a tracked file.
- **oxlint skips the skill tests.** `runtime/.oxlintrc.json` ignores `skills/`, which matches `src/agents/skills/`, so `oxlint src/agents/skills/<file>` says "No files found to lint"; that is the config, not a broken path.

## Current retrieval

- an internal note
- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
