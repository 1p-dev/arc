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

- `status: "waiting"`: **end your turn now**. The answer arrives as the next user message: `<title>: <action>`, a `key: value` line per bound field (its path without the slash), then a `<!-- ui_response:<uiId> {...} -->` marker. A `reopen` answer means the operator unlocked the card to change the answer: do not act on the earlier one; end your turn and wait for the new answer. A `dismiss` answer closes the card without an answer.
- `status: "shown"`: carry on.
- `{ error: "ui_invalid", errors: [{ path, message, hint? }], hint }`: at most 8 errors, each at a JSON pointer into what you sent. Fix them and call again in the same turn.
- `ui_unsupported_channel`: cards show only in the web chat; ask in words or with `user_prompt`.

`ui_update { uiId, patches?, close?, reset? }`, from the chat that showed the card. `patches`: up to 50 `{ op: "set" | "merge" | "delete", path, value? }` into the `data` you gave `ui_show`, in order, never under `/__vault`; a template card is filled again from it, so a picture, price or row you add appears. `close: true` closes it; `reset: true` reopens it for another answer. Returns `{ uiId, state, round, revision }`; each change is a new revision, and a press made on the old one is refused.

On a channel such as Telegram the runtime projects a card as a message with native buttons; never hand-build buttons for a card.

## Templates

| Template | Use for | Data |
| --- | --- | --- |
| `choice-cards` | Pick one or several of 2 to 12 rich options with picture and price. | `{title?, options: [{value, title, description?, image?, price?}], multiple?}` |
| `compare` | 2 to 4 options side by side, best per row marked, verdict. | `{options: [{name, image?, price?}], attributes: [{name, values, best?}], verdict?, choose?}` |
| `confirm` | A yes or no before you act: delete, pay, send, deploy. Optional message preview the user can edit. | `{title, body?, message?, confirmLabel?, cancelLabel?}` |
| `detail` | One thing in depth: facts, verdict, pros, cons, offers. | `{name, image?, description?, facts?: [{label, value}], verdict?, pros?, cons?, offers?}` |
| `events` | Events to attend or choose: date, venue, price, tickets. | `{events: [{name, startDate, endDate?, location?, image?, price?, url?}], choose?}` |
| `flights` | Flights as rows with times, stops, price; picks one to book. | `{flights: [{departureTime, arrivalTime, departureAirport, arrivalAirport, stops?, price}]}` |
| `form` | Several answers at once; types text, choice, multi-choice, confirm, secret, key-value. | `{fields: [{type, id, label, options?, required?}], title?, skippable?}` |
| `gallery` | One to twelve pictures with captions. | `{images: [{image, alt?, caption?}]}` |
| `hotels` | Stays: total for the stay large, nightly small; picks one to book. | `{hotels: [{name, image?, address?, ratingValue?, totalPrice, nightlyPrice?}], nights?}` |
| `items` | Things to show or pick; one is a detail view, 3 to 8 with pictures a deck. | `{items: [{name, image?, description?, price?, url?}], choose?}` |
| `menu` | A menu in sections: dishes, prices, diet marks. Up to 40 dishes. | `{sections: [{name, items: [{name, price?, description?, diet?: [V, GF]}]}], note?}` |
| `option-list` | A plain list of short options to pick one or several from. | `{options: [{value, label}], multiple?, min?, max?, chooseLabel?}` |
| `people` | People or organisations: face, role, contact; choose picks. | `{people: [{name, image?, jobTitle?, worksFor?, email?, url?}], choose?}` |
| `places` | Places with rating, hours, distance, map; choose picks one. | `{places: [{name, image?, category?, ratingValue?, distance?, openingHours?, hasMap?}], choose?}` |
| `plan-review` | A plan to approve: weeks as tabs, ideas to keep per week. | `{steps?, current?, weeks: [{name, headline?, status?, ideas: [{name, meta?}]}]}` |
| `recipe` | A recipe: picture, times, ingredients, then the method. | `{title?, image?, recipeYield?, totalTime?, ingredients: [text], steps: [{name?, text}]}` |
| `restaurants` | Restaurants: cuisine, price, rating, hours; choose books one. | `{restaurants: [{name, image?, servesCuisine?, priceRange?, ratingValue?, distance?}]}` |
| `results` | Web results, sources, news; mode findings for an audit. | `{results: [{title, url?, description?, siteName?, published?, thumbnail?}], mode?}` |
| `schedule` | A plan by day, or by week as tabs: trip, workout, agenda. | `{days: [{name, items: [{time?, name, location?}]}] or weeks: [{name, days}], approve?}` |
| `stats` | Key numbers with their change: KPIs, spend, prices. | `{stats: [{name, value, unit?, change?, changeLabel?, good?: up/down}]}` |
| `status` | A long job updated in place: live state, phases, figures. | `{state: {label, tone?, busy?}, steps?: [text], current?, stats?: [{name, value, note?}]}` |
| `steps` | How-to steps or a checklist; submit waits for Done. | `{steps: [{name?, text?, image?, duration?}], checklist?, submit?}` |
| `user-prompt` | The user_prompt form as a card: text, choice, multi-choice, confirm, secret and key-value fields. | `{title?, description?, fields: [{type, id, label, description?, required?, options?}], skippable?, submitLabel?}` |

## Building from components

`components` is a flat list of `{ "id": "title", "component": "Text", "text": "Hello" }`: the type is the string value of `component`, the props sit beside it, and exactly one component has the id `root`. A component nested under its name, `surfaceUpdate`, `beginRendering` and `explicitList` are v0.8 and refused.

- Children: `["a", "b"]`, or one component repeated per item, `{ "componentId": "row", "path": "/items" }`; inside it, `{ "path": "name" }` (no slash) is relative to the item.
- Bindings: most props take `{ "path": "/plan" }` for a literal; enums are literal, except a `Badge` tone. An input writes back to its path, and the answer carries those paths.
- Actions: `{ "event": { "name": "approve", "context": { "week": 2 } } }`.
- Checks: `[{ "condition": { "call": "required", "args": { "value": { "path": "/email" } } }, "message": "Add an email" }]`. Functions: required, length, numeric, email, formatString, formatNumber, formatCurrency, formatDate, pluralize, and, or, not.

`*` required, `a|b` the values allowed, `≤N` the most items. Every component also takes `accessibility` (`{ label?, description? }`) and `weight`.

- `Text` text*, variant h1|h2|h3|h4|h5|caption|body|overline, tone, maxLines
- `Icon` name*
- `Row` `Column` children*, justify start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align start|center|end|stretch
- `List` children*, direction vertical|horizontal, align start|center|end|stretch
- `Card` child*
- `Divider` axis horizontal|vertical
- `Button` action*, child (an id, or write label, icon and iconEnd instead), variant default|primary|borderless, checks, tone, busy, label, icon, iconEnd
- `TextField` label*, description, required, placeholder, value, variant shortText|longText|number, checks
- `CheckBox` label*, value*, description, required, checks
- `ChoicePicker` options* ≤100 ([{label, value, description?}]), value* ≤100 (a list), label, description, required, variant multipleSelection|mutuallyExclusive, displayStyle checkbox|chips, filterable, allowCustom, min, max, checks
- `Slider` max*, value*, label, description, required, min, checks
- `DateTimeInput` value*, label, description, required, enableDate, enableTime, min, max, checks
- `Badge` label*, tone, busy, icon
- `ChoiceCards` options* ≤12 ([{value, title, description?, image?, alt?, badge?, tone?, price?, meta?, icon?}]), label, value ≤12, variant multipleSelection|mutuallyExclusive, columns, readOnly, action, chooseLabel, min, max
- `Stepper` steps* ≤20 ([{label, state?, description?}], state todo, current, done or error), current
- `Grid` children*, columns
- `FactList` facts* ≤100 ([{label, value, icon?, tone?}]), columns
- `Link` href*, label, icon
- `ConfirmField` label*, description, required, value, confirmLabel, denyLabel, checks
- `KeyValueField` label*, description, required, placeholder, value ≤100, keys ≤100, allowCustomKeys, checks
- `VaultField` label*, value*, kind secret-text|secure-note|api-key|private-key|certificate|password|oauth-bundle|credential-bundle, description, required, placeholder, disablePasswordManager, persist ({name, kind?, title?, description?, label?, default?, tags?, aliases?})
- `FormFlow` children*, action*, title, description, submitLabel, skipLabel, allowSkip, autoSubmit
- `Disclosure` summary*, child*, open
- `SortableList` children*, value ≤100, readOnly, label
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
- **Steps**: a multi-step form is a `FormFlow` with one child per step; `Tabs` switch between views of one thing (weeks, sections), never a form's steps.
- **Icon-only buttons** need `accessibility: { "label": "Share this idea" }`, saying what the press does.
- **Ids**: a letter, then letters, digits, `_` or `-`, at most 64 characters.
- **Action names**: a lowercase letter, then letters, digits, `_` or `-`, at most 40 characters. `ui_response`, `dismiss`, `reopen` and names starting `__` are reserved.
- **Reserved icons**: the lock, key, shield, credit-card, wallet and banknote families are Easy's security marks; a card never draws them.
- **Links**: only `Link`, with an `https:` or `mailto:` href.
- **Pictures and sounds**: `https:` only, never SVG. For a workspace file or an agent's face, bind the picture to data holding `{ "workspace": "media/photo.png" }` or `{ "avatar": "<agent id>" }`.
- **Limits**: 120 components, 12 levels deep, 400 rendered nodes, 100 list items, 8 vault fields, 20 action names, 32768 bytes of data, 4000 characters of text, 80 per label, 400 per field label.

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
