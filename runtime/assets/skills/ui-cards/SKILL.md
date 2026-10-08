---
name: ui-cards
description: "Build an interactive chat card from A2UI components when no ui_show template fits, and change a shown card with ui_update. Load for a custom card, a choice card, a form as a card, a live status card, or when ui_show refused a card as ui_invalid."
tier: deferred
tags: [cards, card, a2ui, ui_show, ui_update, ui_invalid, components, widget, form, choice, picker, vault, status, interactive]
metadata:
  easy:
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Cards from components

Fill a template whenever one fits: a few hundred bytes of data, always valid. Build from components when the layout is your own. Cards are A2UI v0.9.1 drawn from Easy's own catalogue: write exactly the shapes below.

## The tools

`ui_show { title, summary?, template?, data?, components?, wait?, finalActions? }`, exactly one of `template` or `components`. With a template, `data` is its data (table below). With components, `data` is the model they bind, and `finalActions` names the actions that answer the card: then it waits. Without final actions it is a display card.

- `status: "waiting"`: **end your turn now**. The answer arrives as the next user message: `<title>: <action>`, a `key: value` line per bound field (its path without the slash), then a `<!-- ui_response:<uiId> {...} -->` marker.
A `reopen` answer means the operator unlocked the card to change the answer: do not act on the earlier one; end your turn and wait for the new answer. A `dismiss` answer closes the card without an answer.
- `status: "shown"`: carry on.
- `{ error: "ui_invalid", errors: [{ path, message, hint? }], hint }`: at most 8 errors, each at a JSON pointer into what you sent. Fix them and call again in the same turn.
- `ui_unsupported_channel`: cards show only in the web chat; ask in words or with `user_prompt`.

`ui_update { uiId, patches?, close?, reset? }`, from the chat that showed the card. `patches`: up to 50 `{ op: "set" | "merge" | "delete", path, value? }` into the data model, in order, never under `/__vault`. `close: true` closes it; `reset: true` reopens it for another answer. Returns `{ uiId, state, round, revision }`; each change is a new revision, and a press made on the old one is refused.

## Templates

| Template | Use for | Data |
| --- | --- | --- |
| `choice-cards` | 2 to 12 rich options | `{title?, options: [{value, title, description?, image?, price?}], multiple?}` |
| `compare` | 2 to 4 side by side | `{options: [{name, image?, price?}], attributes: [{name, values, best?}], verdict?, choose?}` |
| `confirm` | yes or no before acting | `{title, body?, message?, confirmLabel?, cancelLabel?}` |
| `detail` | one thing in depth | `{name, image?, description?, facts?: [{label, value}], verdict?, pros?, cons?, offers?}` |
| `events` | events, dates, tickets | `{events: [{name, startDate, endDate?, location?, image?, price?, url?}], choose?}` |
| `flights` | flights to book | `{flights: [{departureTime, arrivalTime, departureAirport, arrivalAirport, stops?, price}]}` |
| `gallery` | pictures with captions | `{images: [{image, alt?, caption?}]}` |
| `hotels` | stays to book | `{hotels: [{name, image?, address?, ratingValue?, totalPrice, nightlyPrice?}], nights?}` |
| `items` | things to show or pick | `{items: [{name, image?, description?, price?, url?}], choose?}` |
| `menu` | a menu in sections | `{sections: [{name, items: [{name, price?, description?, diet?: [V, GF]}]}], note?}` |
| `option-list` | short options to pick | `{options: [{value, label}], multiple?, min?, max?, chooseLabel?}` |
| `people` | people, organisations | `{people: [{name, image?, jobTitle?, worksFor?, email?, url?}], choose?}` |
| `places` | places, ratings, hours | `{places: [{name, image?, category?, ratingValue?, distance?, openingHours?, hasMap?}], choose?}` |
| `plan-review` | a plan to approve | `{steps?, current?, weeks: [{name, headline?, status?, ideas: [{name, meta?}]}]}` |
| `recipe` | a recipe | `{title?, image?, recipeYield?, totalTime?, ingredients: [text], steps: [{name?, text}]}` |
| `restaurants` | restaurants | `{restaurants: [{name, image?, servesCuisine?, priceRange?, ratingValue?, distance?}]}` |
| `results` | web results, sources | `{results: [{title, url?, description?, siteName?, published?, thumbnail?}], mode?}` |
| `schedule` | a plan by day or week | `{days: [{name, items: [{time?, name, location?}]}] or weeks: [{name, days}], approve?}` |
| `stats` | key numbers, change | `{stats: [{name, value, unit?, change?, changeLabel?, good?: up/down}]}` |
| `status` | a long job, live | `{state: {label, tone?, busy?}, steps?: [text], current?, stats?: [{name, value, note?}]}` |
| `steps` | how-to, checklist | `{steps: [{name?, text?, image?, duration?}], checklist?, submit?}` |
| `user-prompt` | a form, secrets too | `{title?, description?, fields: [{type, id, label, description?, required?, options?}], skippable?, submitLabel?}` |
| `form` | several answers at once, secrets too | `{fields: [{type, id, label, options?, required?}], title?, skippable?}` |

## Building from components

`components` is a flat list of `{ "id": "title", "component": "Text", "text": "Hello" }`: the type is the string value of `component`, the props sit beside it, and exactly one component has the id `root`. A component nested under its name, `surfaceUpdate`, `beginRendering` and `explicitList` are v0.8 and refused.

- Children: `["a", "b"]`, or one component repeated per item, `{ "componentId": "row", "path": "/items" }`; inside it, `{ "path": "name" }` (no slash) is relative to the item.
- Bindings: most props take `{ "path": "/plan" }` for a literal; enums are literal, except a `Badge` tone. An input writes back to its path, and the answer carries those paths.
- Actions: `{ "event": { "name": "approve", "context": { "week": 2 } } }`.
- Checks: `[{ "condition": { "call": "required", "args": { "value": { "path": "/email" } } }, "message": "Add an email" }]`. Functions: required, length, numeric, email, formatString, formatNumber, formatCurrency, formatDate, pluralize, and, or, not.

`*` required, `a|b` the values allowed, `≤N` the most items. Every component also takes `accessibility` (`{ label, description }`) and `weight`.

- `Text` text*, variant h1|h2|h3|h4|h5|caption|body|overline, tone, maxLines
- `Icon` name*
- `Row` `Column` children*, justify start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align start|center|end|stretch
- `List` children*, direction vertical|horizontal, align start|center|end|stretch
- `Card` child*
- `Divider` axis horizontal|vertical
- `Button` action*, label, icon, iconEnd (or child, an id), variant default|primary|borderless, tone, busy, checks
- `TextField` label*, value, variant shortText|longText|number, placeholder, description, required, checks
- `CheckBox` label*, value*, description, required, checks
- `ChoicePicker` options* ≤100 ([{label, value, description?}]), value* (a list), label, variant multipleSelection|mutuallyExclusive, displayStyle checkbox|chips, filterable, allowCustom, min, max, description, required, checks
- `Slider` max*, value*, min, label, description, required, checks
- `DateTimeInput` value*, enableDate, enableTime, min, max, label, description, required, checks
- `Badge` label*, tone, busy, icon
- `ChoiceCards` options* ≤12 ([{value, title, description?, image?, alt?, badge?, tone?, price?, meta?, icon?}]), value, variant multipleSelection|mutuallyExclusive, action, chooseLabel, columns, min, max, readOnly, label
- `Stepper` steps* ≤20 ([{label, state?, description?}], state todo, current, done or error), current
- `Grid` children*, columns
- `FactList` facts* ≤100 ([{label, value, icon?, tone?}]), columns
- `Link` href*, label, icon
- `ConfirmField` label*, value, confirmLabel, denyLabel, description, required, checks
- `KeyValueField` label*, value, keys, allowCustomKeys, placeholder, description, required, checks
- `VaultField` label*, value*, kind secret-text|secure-note|api-key|private-key|certificate|password|oauth-bundle|credential-bundle, persist ({name, kind?, title?, description?, label?, default?, tags?, aliases?}), placeholder, description, required, disablePasswordManager
- `FormFlow` children*, action*, title, description, submitLabel, skipLabel, allowSkip, autoSubmit
- `Disclosure` summary*, child*, open
- `SortableList` children*, value, readOnly, label
- `CardStack` children*, choose, value, action, label
- `Tabs` tabs* ≤8 ([{title, child}])
- `Image` url*, description, fit contain|cover|fill|none|scaleDown, variant icon|avatar|smallFeature|mediumFeature|largeFeature|header
- `AudioPlayer` url*, description
- `Segmented` options* ≤8 ([{label, value}], two or more), value*, label, checks

Tones: neutral, brand, success, warning, danger, info.

Icons, lucide names only: arrow-left, arrow-right, arrow-up, arrow-down, chevron-left, chevron-right, chevron-down, external-link, check, x, plus, minus, search, refresh-cw, copy, download, share-2, send, trash-2, pencil, settings, filter, info, circle-alert, triangle-alert, circle-check, clock, bell, star, heart, sparkles, thumbs-up, thumbs-down, flag, calendar, map-pin, mail, phone, user, users, home, globe, file-text, image, tag, shopping-cart, plane, bed, utensils.

## Easy's rules

These are what cards fail on.

- **Secrets** go only in a `VaultField` whose `value` binds `/__vault/<name>` (letters, digits, `.`, `-`, `_`), inside a `FormFlow`, which owns the submit. The data never seeds `__vault`, nothing else binds there, and no text, label or default carries a secret. `persist: { "name": "stripe-api-key", "kind": "api-key" }` offers to keep it.
- **Icon-only buttons** need `accessibility: { "label": "Share this idea" }`, saying what the press does.
- **Ids**: a letter, then letters, digits, `_` or `-`, at most 64 characters.
- **Action names**: a lowercase letter, then letters, digits, `_` or `-`, at most 40 characters. `ui_response`, `dismiss`, `reopen` and names starting `__` are reserved.
- **Reserved icons**: the lock, key, shield, credit-card, wallet and banknote families are Easy's security marks; a card never draws them.
- **Links**: only `Link`, with an `https:` or `mailto:` href.
- **Pictures and sounds**: `https:` only, never SVG. For a workspace file or an agent's face, bind the picture to data holding `{ "workspace": "media/photo.png" }` or `{ "avatar": "<agent id>" }`.
- **Limits**: 120 components, 12 levels deep, 400 rendered nodes, 100 list items, 4 vault fields, 20 action names, 32768 bytes of data, 4000 characters of text, 80 per label, 400 per field label.

## Examples

A choice card; the answer reads `Pick a plan: choose`, `billing: yearly`, `plan: team`.

```json
{"title": "Pick a plan", "finalActions": ["choose"], "data": {"billing": "monthly"}, "components": [
  {"id": "root", "component": "Column", "children": ["billing", "plans"]},
  {"id": "billing", "component": "Segmented", "value": {"path": "/billing"}, "options": [{"label": "Monthly", "value": "monthly"}, {"label": "Yearly", "value": "yearly"}]},
  {"id": "plans", "component": "ChoiceCards", "value": {"path": "/plan"}, "action": {"event": {"name": "choose"}}, "chooseLabel": "Start trial", "options": [
    {"value": "starter", "title": "Starter", "price": "£9", "description": "One seat"},
    {"value": "team", "title": "Team", "price": "£29", "badge": "Popular", "tone": "brand"}]}]}
```

A status card with a bound badge tone, shown without waiting, then moved to Done.

```json
{"title": "Site audit", "data": {"state": {"label": "Running", "tone": "info", "busy": true}, "facts": [{"label": "Pages checked", "value": 0}]}, "components": [
  {"id": "root", "component": "Column", "children": ["state", "facts"]},
  {"id": "state", "component": "Badge", "label": {"path": "/state/label"}, "tone": {"path": "/state/tone"}, "busy": {"path": "/state/busy"}},
  {"id": "facts", "component": "FactList", "facts": {"path": "/facts"}}]}
```

```json
{"uiId": "<from ui_show>", "patches": [{"op": "set", "path": "/facts/0/value", "value": 1240},
  {"op": "merge", "path": "/state", "value": {"label": "Done", "tone": "success", "busy": false}}]}
```
