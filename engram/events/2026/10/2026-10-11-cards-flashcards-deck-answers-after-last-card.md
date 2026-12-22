> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Flashcards answer only after the last card; Start over at any point (DECISIONS 93, lane cards-flashcards)

Date: 2026-10-11. Lane file: an internal plan. Branch `lane/cards-flashcards`.

## What the operator saw

A live 12-card honeybee deck (flip-cards recipe, filled by the quiz skill from a pasted passage): the question ran to the card's top-left edge (face padding 8 px) in h2 at 19 px bold; the eleven cards behind the top one showed slivers of their own words; the deck's top card was card 12 while a tap opened card 1; and Done, live in the fan's bar and under the deck after the first mark, ended the deck mid-way when pressed (it answered with five marks and seven cards never reached). On a phone the bar read "6 / 12 [Done] [Fan Grid] [x]", where Done reads as "done with this card".

## What a deck that turns over does now (`ui/src/components/ui-cards/components/CardStack.tsx`)

- Each card carries `data-flip`; its face has the card surface's 18 px padding, and an h1 to h3 on it is Inter 600 at 16 px on the deck, 18 px on the opened card, balanced lines (`styles/components.css`, the flip section).
- The first card not marked is on top of the deck (the last once all are marked), so the card the deck shows is the one a tap opens; the fan keeps the cards' own order. Cards under the top one, and covered cards in the fan, carry `data-behind` and show nothing (a plain edge).
- No press answers until every card is marked. Then the footer reads the result ("Knew 9 of 12") and one press: "Go again on the N I missed", or Done when none was missed. Both send the deck's one action (`done`) with the marks; the quiz skill's flashcards line tells the agent that not-yets mean a smaller set at once. A Done beside the go-again needs a second action prop on CardStack (a canon change), not built.
- Start over: a quiet word (class `uc-restart`, no fill, underlined on hover) in the footer's text and the fan's bar once a card is marked. On an open deck it calls `onChange({})` and goes back to card 1, front up. On an answered deck it calls the host's `reopen`, a new optional host prop (`components/contract.ts`, `host/binding.tsx`, `UiSurface.tsx`) that `chat/UiCardEntry.tsx` lends only for an answered card it owns whose answer is not a revealed question, the same send as the answered tag's round x (`reopen` action, no values, `reopens: true`); once the card is open again the deck clears the marks the answer left in the data model (the runtime's reopen keeps the data).

## Gotchas found

- jsdom's `getComputedStyle` cascades by rule order only, not specificity, and the card rules are scoped under `.ui-card`: a bare component rendered in a test matches none of them until it is wrapped in a `.ui-card` element. Check the real cascade in Chrome (the gallery's `measure.json`).
- `recipes.test.ts` caps a recipe's `when` and `vary` at 280 characters and refuses the word "deck" in any recipe text (the retired fanned cards).
- A fresh worktree lacks `runtime/assets/skills-index.json` (gitignored build output); `platform-tests/unit/legacy-memory-style-skills.test.ts` fails with ENOENT until `node --import tsx scripts/build-skills-index.mjs` is run in `runtime/`.
- A second button beside a footer pill whose label changes (go-again to Done on the answer) slides with the pill's animated width; put a quiet control in the footer's text instead.
- After the last mark the fan focuses the deck's answer with `[data-view="Button"]` in the footer, not the first button (Start over now comes first).

## Numbers

Cards chunk on `fee8e5d27` (after cards-chart): 76,424 B gzip; with this lane 76,669 B (+245), gate 76,800 B, 131 B left. The gallery: `ui/dev-cards/gallery-flashcards.{html,tsx,shoot.mjs}`, shots in `.local/cards-shots/flashcards/{before,after}/`.

## Current retrieval

- an internal note
- [UI cards: picture viewer, deck, fan, phone strip, flashcards and motion](../../../concepts/projects/ui-cards-viewer-deck-and-motion.md)
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
