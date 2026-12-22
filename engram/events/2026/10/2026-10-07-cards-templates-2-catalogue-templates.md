> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# 2026-10-07 to 10-08: cards-templates-2, the nineteen catalogue card templates

Lane `cards-templates-2` of the UI cards build (an internal plan), branch `lane/cards-templates-2`, commits `9743ad4f1`, `57fa78a8c`, `6dba46f6e` and `180a2a978` (rebased on `sdui-stage1` at `946fe1964`). Full status with file:line references: an internal plan

## What exists now

`runtime/src/ui-cards/templates/catalogue/` holds one module per built-in card template after `confirm`, `choice-cards` and `user-prompt`: items, detail, results, schedule, places, gallery, compare, steps, people, events, stats, menu, hotels, flights, status, option-list, plan-review, and the presets restaurants (over places) and recipe (over steps). Each exports `template`, `schema` and `expand` with the merged `TemplateExpander` signature; `all.ts` exports `CATALOGUE_EXPANDERS` for `expanders/index.ts`. The assets in `runtime/assets/ui-templates/<name>.json` are generated from the modules and pinned; the fixtures are `templates/fixtures/<name>.<case>.json`.

## Things a future agent must know

- Component names and props live in one file, `catalogue/spec.ts`, spelled as the canon's `COMPONENTS` (runtime/src/canon/a2ui-chat-catalogue.mjs) names them, in the flat v0.9.1 shape. When the canon renames a prop, change `spec.ts` and regenerate with `PLAYER_ONE_UPDATE_UI_FIXTURES=1 pnpm test -- src/ui-cards/templates/catalogue/catalogue.test.ts` (that file alone), then read the diff.
- `PENDING_CANON_BINDINGS` in `spec.ts` lists what the templates bind before the canon allows a binding (Badge `tone`). The tests put a literal in a copy before running `validateCardStructure`, and a pin fails once the canon makes it bindable: then empty the list. Until then `ui_show` refuses any card that binds it (status, findings, places with badges, stats with a change, plan-review week status).
- A press reaches the agent as the action name plus the values of the fields the card binds by ABSOLUTE path (`runtime/src/ui-cards/spec-fields.ts` `collectDeclaredFields`, checked in `accept.ts`). An action's `context` is never read, and a path relative to a template item is not a field. So every pick must be a component `value` bound to an absolute path (ChoiceCards, ChoicePicker, CardStack); a per-item button inside a template cannot say which item was pressed. `catalogue.test.ts` holds every fixture to this.
- Lengths are not in the published schemas: `lengthErrors` in `catalogue/data.ts` checks them against `ctx.limits` (the canon's `LIMITS`), telling labels from prose by which schema fragment (`label()` or `prose()`) declared the field. A schema object spread into a new object loses that registration; patch it in place (`Object.assign(label(), { pattern })`) as `people.ts` does for the email field.
- The fixtures are written by the tests as `JSON.stringify(value, null, 2)`; running `oxfmt` over them reformats them away from the merged ones. Format only the `.ts` files.
- The data model is a view model built for the card (display strings, `{ label, tone }` pills, ChoiceCards options under `/options`, the pick at `/selection`), not the agent's data; the agent's arguments stay in the CardRecord's `template.args`. `status` is the exception: its model keeps the agent's shape (`/state`, `/current`, `/steps`, `/stats`) so `ui_update` patches read naturally.
- Until the coordinator registers the expanders, `catalogue/harness.test-helpers.ts` mirrors `expandTemplate` step for step; once registered it delegates to it. `registration.test.ts` rehearses the registration by adding the missing names to the shared `EXPANDERS` map and removing only those after; delete it once the real registration lands.
- Display cards return `finalActions: []` and `wait: false`; the merged `fixtures.test.ts` asserted every successful fixture had a final action, which no display card can meet.
- The quick-list caps live in `runtime/src/canon/ui-cards-quick-list.ts` (row content 160 characters: name plus use-for plus data shape, whitespace collapsed and a pipe escaped). A row over the cap is not clipped: the renderer moves the template to the closing line and warns. Write no pipe or backtick in `useFor` or `dataShape`; `catalogue.test.ts` renders the catalogue through `renderQuickList` and fails on any warning.

## Current retrieval

- an internal note
- an internal note
