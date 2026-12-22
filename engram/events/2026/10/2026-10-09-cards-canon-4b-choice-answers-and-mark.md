> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A one-tap question, a Choose under each column, a row's detail and the Mark (lane cards-canon-4b, 2026-10-09)

DECISIONS 67 approved seven canon additions the v3 demo needs; this lane did four: three on ChoiceCards (`autoSubmit`, `layout: "columns"`, `detail`) and a new generic component, `Mark`. Lane file: an internal plan (props, measurements against the demo, evidence paths, open items). Branch `lane/cards-canon-4b`, commits `b148c144a` (Mark), `b3b217cfb` (one-tap), `a38600a5f` (columns), `0680d6f7f` (`tel:` links), `464f5969a` (detail), `8640bc6bd` (the fill interplay). Lane cards-canon-4a did the other three (Stepper, Tabs, FormFlow).

## What an agent writes now

- `{ "component": "Mark", "code": "LH", "tone": "brand", "image": "https://…/logo.png" }`: a 40 px rounded square (34 on a phone) with one to three characters, in a tone, the logo drawn in place of the letters once it loads. For carriers, brands, people, sites. `readMarkCode` in the canon is the one reading of a bound code (one line, three grapheme clusters), shared by the view and Telegram, which reads a Mark as its code. The flights recipe leads each row with one (`carrier`, `carrierTone` in its data).
- `"autoSubmit": true` on a single-pick ChoiceCards with an action: the tap answers, no footer (ruling 28 amended). The canon refuses it on a multi-pick, inside a FormFlow and beside another input; the question recipe uses it. It is a prop, not a rule read off the card's shape, because flights, stays and places are single picks with no other input and keep their footers in the demo.
- `"layout": "columns", "columns": 4` on a ChoiceCards closing a table List: a Choose button under each of the table's columns (the options in the last of `columns`, which counts the label column). A press answers. The compare recipe uses it.
- `"detail": { "componentId": "place-detail", "path": "/rows" }` on a ChoiceCards drawn as rows (`columns: 1`): the picked row's detail unfolds under its words (270 ms, no bounce, whole pixels, instant under reduced motion), folds when another is picked or the row is pressed again, and stays open once answered (ruling 41). The places recipe shows hours with Menu, Map and Call.
- A Link may now open `tel:` (a phone number only, no words, no extension); Telegram reads a call as its label and number.

## Gotchas a future lane will meet

- A recipe used to read (ruling 68's fill with `finalActions: []`) deletes its pick's `action`. A canon rule that needs the action must let a choice without one stand: `autoSubmit` is then inert and `layout: "columns"` draws no buttons (its table row folds away).
- A one-tap answer needs no new door: the pick writes the bound value through the engine's setter, then raises the footer's own event, and `UiSurface` reads the value from the data model at press time, so the `uiResponse` is the footer's. Pinned twice: the chat mount test (`chat/UiCardEntry.test.tsx`) and the acceptor test (`runtime/src/ui-cards/accept.test.ts`) both pin `{ action: "choose", values: { selection: "pro" } }` for the question recipe.
- A template prop not named `children` works through the engine as is (the registry turns every `children`-kind prop into a reference list), but the canon's graph check (`childReferences`), `countRenderedNodes` and the Telegram projection read `child`, `children` and `tabs` by name and must be taught the new one. The media walk iterates every `children`-kind prop and needs nothing.
- `ui/src/components/ui-cards/styles/cards.test.ts` pins every selector matching `\.uc-(choice|tab)\b…:hover` to keep the selection ring; a class `uc-choice-detail` matched it, so the detail's classes are `uc-detail` and `uc-detail-inner`.
- The measured height reveal (spring, whole pixels, `auto` at rest, `collapsed` for `visibility: hidden`) is one hook now, `components/reveal.ts`, used by Disclosure (300 ms) and the row detail (270 ms); a new expander should use it rather than copy it.
- Rebasing a lane whose CSS block is appended to `components.css` after another lane appended its own: git sees one conflict at the file's end and gives the shared last `}` to one side; keep both blocks and put the closing brace back on the first.
- After any rebase that touches the skill template, regenerate `runtime/assets/skills/ui-cards/SKILL.md` (`pnpm ui-cards:skill:gen`) rather than resolving it by hand; `:check` must say up to date.
- Live proof by replacing a card's `ui.cards.get` answer and holding back its `uiResponse` (`.local/cards-shots/canon-4b/tools/live-canon-4b.mjs`): the chat replays a held-back press on every reload until it is acknowledged, so later cards in the same run see the first card's press. Prove each card's press on a fresh copy of the profile.

## Numbers

- Chunk: 74,343 B gzip before (`main` at `52212edd1`), 75,188 B after (+845), gate 76,800 B, 1,612 B left.
- Against the demo at 1280 and 390, light and dark: the Mark 40 by 40 at 10 px with the route 70 px from the row's edge (62 on a phone); the question's frame 243.75 px at 1280 with no footer, as the demo's; each Choose 77 by 30 at its column's value's x, 10 px under the hairline; a place's detail 10 px down, hours at the name's x, pills 28 px, 6 px apart, 12 px over the row's bottom.
- Tests: runtime 100 files, 2,045 tests; UI 76 files, 839; platform prompt bytes 67; the nano is 2,273 bytes with Mark among the component names.

## Current retrieval

- an internal note
- an internal note
