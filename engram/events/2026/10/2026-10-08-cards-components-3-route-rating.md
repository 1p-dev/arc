> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Route and Rating joined the card catalogue, and how a component is added (lane cards-components-3, 2026-10-08)

DECISIONS 61: a component is added only when a recipe cannot be composed from what exists, and it is generic. The first two, both missing against the v3 demo: Route (a journey line: flights, trains, ferries, deliveries) and Rating (stars). Lane file: an internal plan (props tables, measurements, evidence paths, open items). Branch `lane/cards-components-3`, commits `a2f15f1c0` (Route) and `7307c6c0d` (Rating).

## The recipe for adding a component, as it was done

- Canon (`runtime/src/canon/a2ui-chat-catalogue.mjs`): the entry in `COMPONENTS` with kinds, `required`, `bindable`, `max`; an object prop's shape in `OBJECT_SHAPES`; a hint for the usual wrong use in `PROP_HINTS` (attached when the kind check fails with no hint of its own, and to a missing required prop); literal range checks beside the Link and Image checks in `checkProps`; the name in `ComponentName` in the `.d.mts`. The tool schema (`ui-cards/catalogue-schema.ts`) and the engine's per-prop schemas (`ui/.../host/registry.ts`) follow from `COMPONENTS` with no edit.
- Tests that count the catalogue: `a2ui-chat-catalogue.test.ts` (the names list and `toHaveLength`), `a2ui-chat-catalogue.one-owner.test.ts` (the Player One-only names the sweep looks for), `registry-a.test.ts` (the exact name list).
- View under `ui/src/components/ui-cards/components/<Name>.tsx`, registered in `registry-a.ts` (display) or `registry-b.ts`; anything it needs from the canon is re-exported through `host/canon.ts` (the eager-graph test allows `@canon` there only, tests included).
- Rules in `styles/components.css` on `--uc-*` tokens only; `styles/cards.test.ts` bites on raw hex, an unprefixed app token, `corner-shape` outside `.uc-round` (draw a circle with the `uc-round` class), a transition outside `motion.css`, a class no `.tsx` draws as a literal, and a repeated block of five declarations.
- Telegram: a branch in `renderComponent` of `runtime/src/ui-cards/channels/projection.ts`; marks and numbers, never words the card did not send.
- Skill: a prop note in `runtime/scripts/ui-cards-skill.prose.md.tmpl`, then `pnpm ui-cards:skill:gen`; a note that writes a `{...}` shape needs a card factory and sample values in `ui-cards-skill.generated.test.ts`.
- Chunk: `ui/src/components/ui-cards/host/gates/measure-chunk.mjs` on a `vite build`. Two components cost 839 B gzip (71,150 to 71,989 against 76,800).

## Gotchas

- The engine resolves a bound prop, or a field its zod schema marks dynamic; a `{ path }` inside a literal object prop (`prop.value()`) is drawn as a literal object. Route's ends therefore bind whole (`"from": { "path": "from" }` over a list item holding `{ label, sublabel }`), and the canon refuses a binding on a field inside an end.
- The engine validates literal props against the catalogue's zod schema, so a prop cannot be "a number or a string" on the wire. Route's `stops` is a string kind; the canon stores a literal count as its digits, and `readRouteStops` (the one owner) reads a number, digits alone, or a label that starts with its count, for the view and the projection alike.
- No card writes words of its own: a count of stops draws dots on the line and `●` marks on Telegram, never "Direct" or "1 stop"; the agent writes the label in the reader's language.
- `ICONS` has `plane` but no train, ship, lorry or car (open with the coordinator); Route draws those journeys without a vehicle icon.
- Telegram reads a ChoiceCards selector by its options, not its row template, so a Route inside a selector's rows does not reach Telegram (open).
- The app's Inter has character variants and -0.176 px tracking the demo's plain Inter does not: glyph runs measure under a pixel narrower than the demo's; pair on gaps and line boxes.
- A card's draft (`host/draft.ts`, sessionStorage per tab) carries a local selection across `page.goto` in one Playwright context: shots after a pick in the same context show it.

## Verification recipe

- Gallery: `ui/dev-cards/gallery-components-3.html` (cards stored through the real `validateCardStructure` first), `VITE_NO_HTTPS=1 npx vite --port 3317 --strictPort --host 127.0.0.1` from `ui/`, then `scripts/lock.sh run browser-dev-host-live ... -- node ui/dev-cards/gallery-components-3.shoot.mjs http://127.0.0.1:3317 <out> 1280,390 light,dark`: demo and gallery shots, pairs and `measure.json`.
- Live on dev-host before the runtime has a new component: a local build with dev-host's `VITE_*` values served by Playwright routes, and the first card of a live-test chat replaced in a `routeWebSocket` with the composed card as this branch's canon stores it; hold back any `uiResponse` frame. `.local/cards-shots/components-3/tools/live-components-3.mjs`.

## Current retrieval

- an internal note
- an internal note
