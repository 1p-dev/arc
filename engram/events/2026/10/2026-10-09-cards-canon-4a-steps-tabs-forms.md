> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A vertical Stepper with a bar, a badge per tab, a title per form step (lane cards-canon-4a, 2026-10-09)

DECISIONS 67 approved seven canon additions the v3 demo needs; this lane did three, each a prop on a component the catalogue already had: Stepper `direction` and `progress` (the demo's status phases with ticks under a thin bar), a `badge` per tab on Tabs (the demo's plan week tiles with a pill each), and `steps` on FormFlow (the demo's form head, "Step 1 of 3 · Account"). Lane file: an internal plan (props, measurements against the demo, evidence paths, open items). Branch `lane/cards-canon-4a`, commits `5f9f3867a` (Stepper), `fdda09f22` (tab badge), `9054beaee` (form steps). Lane cards-canon-4b did the other four (ChoiceCards, compare, places, the question, Mark).

## What an agent writes now

- `{ "component": "Stepper", "steps": [...], "current": 2, "direction": "vertical", "progress": 0.625 }`: a checklist down the card (a green tick for a step done, an info ring round a still dot for the current one, the rest muted) under a 6 px bar. `progress` is a share from 0 to 1 and binds, so `ui_update` moves it; a literal count is refused with its share in the hint ("3 of 4 steps done is 0.75"), never read as a count, because 1 would mean both "all done" and "one done". `readStepProgress` in the canon is the one reading (view and channels).
- `{ "title": "Next week", "child": "w2", "badge": { "label": "Ready for you", "tone": "info" } }` in `Tabs.tabs`: the track's items become the demo's week tiles, the title as an overline over its pill, inside the same segmented track (thumb and colour change unchanged). The badge binds only whole (`"badge": { "path": "/weeks/1/badge" }`); a bare string is its label.
- `{ "component": "FormFlow", "children": ["a", "b"], "steps": [{ "title": "Account" }, { "title": "Keys" }] }`: one literal title per child, in order; the count must match (refused with both counts); bare strings are titles.

## Gotchas a future lane will meet

- A record held inside a record (a tab's badge) binds whole or not at all: the engine resolves a dynamic value, never a field inside a literal object (components-3's Route lesson). Three places make it work: the canon's `checkInlineRecord` (literal fields, a bare string as the label, a whole binding, a field binding refused with a hint), `RecordFieldSpec.fields` carried in `RECORD_FIELDS` (which the skill generator prints as `badge {label, tone?}`), and `host/registry.ts`'s `recordListSchema` mapping an `object` record field to `prop.value()`.
- Older record lists (`Stepper.steps`, `FactList.facts`) still accept a `{ path }` inside a literal record, which the engine then draws as written; not fixed here, noted as open.
- `ui/src/components/ui-cards/styles/cards.test.ts` keeps every `transition` in `motion.css` and `corner-shape` only on `.uc-round`: a lane's own CSS block in `components.css` holds layout and colour; its easing and its reduced-motion line go in `motion.css`, and a circle takes the `uc-round` class.
- A stored card cannot know its work is still running, so a vertical Stepper's current step is a still dot, not the demo's spinner (ui-motion's idle rule); the status recipe's live pill says "Running".
- On dev-host, a form's step is kept in the card's draft (`sessionStorage`, `uc-draft:<uiId>:<revision>`) and a reload reopens it there; a script that moves a form clears it per pass. A staged record carrying `recipe` is read by `chat/head.ts` as a card frozen from a template and gets no head; a card sent as components carries none.
- Live proof before the runtime knows a prop: serve a local `vite build` (dev-host's `VITE_*` values) for `https://<dev-host>` and replace the first card's `ui.cards.get` answer in a `routeWebSocket` with the card as the branch's canon stores it (`.local/cards-shots/canon-4a/tools/live-canon-4a.mjs`, after components-3's and parity's), on a private copy of the paired profile, holding back any `uiResponse`.

## Numbers

- Chunk: `cards-chunk` 72,244 B gzip before, 72,816 after (+572), gate 76,800.
- Against the demo: status pitch 28, mark 20, bar 6 px at radius 6, words 13 px 10 px after the mark, all equal; week tiles 65 against 65.38 px high, padding 10 by 12, pill 22 px with identical tone colours; the form's line identical. Order differs on the status card (head, bar, phases, figures against the demo's head, bar, figures, phases), because the bar is the Stepper's.
- Tests: runtime 97 files, 1,880; UI 72 files, 805; both typechecks clean.

## Current retrieval

- an internal note
- an internal note
