---
name: ui-cards
description: "Designing a custom chat card from A2UI components with `ui_show` when no recipe fits: showing results with pictures, facts and links, a comparison, a choice or picker, a form or secret field. Also updating, closing, reopening or reading an open card with `ui_update`, saving a card as a project recipe, and fixing a card refused as `ui_invalid`. A close recipe needs no skill: `ui_show` with only the recipe returns a finished card."
tier: deferred
tags: [cards, card, a2ui, recipe, ui_show, ui_update, ui_invalid, components, widget, form, choice, picker, vault, status, interactive, compose]
metadata:
  player-one:
    tools: [ui_show, ui_update]
    emoji: "\U0001F5C2"
disable-model-invocation: true
---

# Cards from components

Start from an a2ui recipe when one is close: `ui_show` with only `recipe` returns a finished card, and needs no skill; `ui_show` with `recipe` and `data` shaped like its sample shows it as it is. When none is close, compose: invent a nice UI for the person to see what you found, designing the card from components to fit the data you have, with sections, pictures (several per item when you have them), the facts that matter, links to go on with and a verdict. Every field you know belongs on it; a plain list of names is the wrong answer when you know more. Cards are A2UI v0.9.1 drawn from Arc's own catalogue: write exactly the shapes below.

## The tools

`ui_show { recipe?, title?, summary?, components?, data?, wait?, finalActions?, placement?, tabId?, save? }`. With only `recipe` it returns that recipe (when it fits, what to vary, its title, summary, components, data and final actions) and shows nothing. With `recipe` and `data` it shows the recipe as it is, whatever else you send: its components over your data, shaped like its sample data; your `title` and `summary`, else the recipe's; its final actions unless you pass `finalActions` (`[]` makes a display card and drops the pick). To show a card of your own, pass `title` and `components` without `recipe`: `data` is the model they bind, and `finalActions` names the actions that answer the card: then it waits. Without final actions it is a display card. When a card you compose is one this project will want again, add `save: { name, hint }` to the call that shows it: it becomes one of the project's recipes, listed after the others.

- `status: "waiting"`: **end your turn now**. The answer arrives as the next user message: `<title>: <action>`, a `key: value` line per bound field (its path without the slash), then a `<!-- ui_response:<uiId> {...} -->` marker. A `reopen` answer means the operator unlocked the card to change the answer: do not act on the earlier one; end your turn and wait for the new answer. A `dismiss` answer closes the card without an answer.
- `status: "shown"`: carry on.
- `status: "recipe"`: nothing is shown yet. Call `ui_show` with `recipe` and your data shaped like its data to show it as it is, or adapt it and call `ui_show` with your own title, summary, components, data and finalActions.
- `{ error: "ui_invalid", errors: [{ path, message, hint? }], hint }`: at most 8 errors, each at a JSON pointer into what you sent. Fix them and call again in the same turn.
- `ui_unsupported_channel`: this channel cannot show the card; ask in words, and for a form or a secret ask the person to answer in Arc.

**Adapt a recipe, never abandon it.** First choice: use it as it is, `ui_show` with `recipe` and `data` shaped like its sample, any number of items, a value you do not have left out; it is the quickest call and it draws as designed. A recipe is the shape for its kind of thing; when the layout must change, keep that shape and change what does not fit. Its actions are yours to change: for a "show me" ask drop the pick action (no finalActions) and keep the rows; for a pick keep it. What it lacks you add inside its rows or cards: a `Link` to the item's site, an `Image`, a `Rating`, a fact in the `FactList`. Never trade a fitting layout (route-rows' route and times, a hotel's picture and facts) for a plainer card because the plainer one already had a field; add the field.

`ui_update { uiId, patches?, close?, reset?, read? }`, from the chat that showed the card. `patches`: up to 50 `{ op: "set" | "merge" | "delete", path, value? }` into the `data` you gave `ui_show`, in order, never under `/__vault`. `close: true` closes it; `reset: true` reopens it for another answer. Returns `{ uiId, state, round, revision }`; each change is a new revision, and a press made on the old one is refused. `read: true`, sent alone, changes nothing and returns `{ uiId, state, round, revision, values, edited }`: every field as the person has it now, since what they type into an open card is saved as they type, and which differ from what you drew. A hidden note tells you which fields of which card changed since you last saw them, never the values; read before you redraw the card or rely on a field.

On a channel such as Telegram the runtime projects a card as a message with native buttons; never hand-build buttons for a card.

Use a deck (`CardStack`) for picture-led things browsed one at a time, where the picture is the content and the facts its caption: photos, artwork, profiles, cards. Never use it for things to compare, since it hides the others; otherwise a list is the default.
A sentence about an item goes in `description`; a badge is two or three words; a category is one.
An input's `label` names the field in a few words ("Application ID", "Private key"); how to fill it in goes in its `description` ("Paste the whole .pem file, including the BEGIN and END lines"). The label is what the answer's receipt shows.
A ChoiceCards with `columns: 1` draws its options as rows.

## Building from components

Design the card around the decision the person is making. Identify what they need to notice first, what they need to compare, and what action they can take next. Use a presentation familiar to that category, but adapt it to the number of results and the data actually available.

Let the content determine the layout. When appearance or atmosphere affects the choice, give each item a strong, relevant image above its details. When facts matter more, favour a scannable list; past six items, a row each with a medium image. Keep the deciding facts visible and comparable across items; put supporting detail behind a disclosure or in a secondary view rather than cramming everything in.

Design for the narrow chat pane: readable text, clear hierarchy, no columns of prose inside small cards. Use tabs only when they clarify distinct views, not to hide options people need to compare. Give images useful descriptions, make the next action obvious, and never invent missing facts or use decoration in place of information. A value you do not have is left out, never a placeholder in its slot; say the gap once in the summary.

`components` is a flat list of `{ "id": "title", "component": "Text", "text": "Hello" }`: the type is the string value of `component`, the props sit beside it, and exactly one component has the id `root`. A component nested under its name, `surfaceUpdate`, `beginRendering` and `explicitList` are v0.8 and refused.

- Children: `["a", "b"]`, or one component repeated per item, `{ "componentId": "row", "path": "/items" }`; inside it, `{ "path": "name" }` (no slash) is relative to the item.
- Bindings: most props take `{ "path": "/plan" }` for a literal; enums are literal, except a `Badge` tone, a `Mark` tone, a `Chart` tone and a `Meter` tone. A path is plain segments (letters, digits, `_`, `-`, `.`; no space, no empty segment): name data keys that way. An input writes back to its path, and the answer carries those paths.
- Actions: `{ "event": { "name": "approve", "context": { "week": 2 } } }`.
- Checks: `[{ "condition": { "call": "required", "args": { "value": { "path": "/email" } } }, "message": "Add an email" }]`. Functions: required, length, numeric, email, formatString, formatNumber, formatCurrency, formatDate, pluralize, and, or, not.

A card of several things (stays, places, products, people) takes the shapes the recipes draw:

- **Head**: every card has one. `title` says what the card is in a few words ("Three nights in Valletta"); `summary` is the line under it, the one fact that frames the rest: dates, place, how many ("Fri 13 to Mon 16 Nov · 2 adults · 2 stays"). The chat draws the two as the card's head and a channel such as Telegram sends them first, so no `Text` repeats them at the top or the foot, and a caveat goes in your reply, not in the summary. A card whose own fields say what it is (an email's To and Subject) sets `hideTitle: true` on its root `Column`: the chat draws only the summary, and the title still names the card's tab and its answer.
- **Strip**: a thing's other pictures, three to six, go in a strip under its name: a `List` with `direction: "horizontal"` of `Image`s with `variant: "smallFeature"`, repeated from the item's own list of pictures.
- **Pictures**: products, places, stays, food, venues and travel carry a picture per item; take it from the fetched page's preview when you have one, never invent one; a status, a list of articles or a set of figures needs none.
- **One thing** shown on its own may have one large picture above its facts (`variant: "header"`); its other pictures still go in a strip.
- **Shape**: a tile's picture is square; `aspect: "wide"` (16:9) or `"tall"` (3:4) on the `Image` changes it, as `"square"` does anywhere else. Wide suits a view or a room, tall a person or a bottle.
- **Tables**: records with a figure per column (standings, scores, timetables by row, statements) are a `Table`: a short heading per column, a row per record with each value under its column's key. Never prose: a sentence belongs in a list of rows. The first text column names the row (a league's team, a payee, a train's destination), figures read to the end, `width: "fill"` gives a column the room left, and on a phone a row that does not fit becomes a block under its name. More rows or columns than its `≤N`: split it by group, a `Table` under each heading.
- **Charts**: a few values to compare at a glance (spending by category, votes in a poll, scores by topic) are a `Chart` with `kind: "bar"`, at most 12 bars; a trend over ordered points (a price over weeks, quiz scores over sessions) is `kind: "line"`, at most 60 points, oldest first. Each point is a short label and a plain number; the unit goes in `unit` (a currency sign, `"%"`, `"kg"`, `"votes"`), never in the value. `highlight` names the point the story is about (this month, the latest score), and `caption` says where the figures come from. Two series to compare over the same points (this year against last, two people's scores) are one line chart: the first in `points`, the second in `compare` under the same labels in the same order (leave out a label it has no value for), and `series` names the two for the legend, the first's name first, a word or two each. Compare 2 to 4 series by category with `kind: "groupedBar"` (up to 8 categories, `{ label, values }`, `null` for gaps) or 100% shares across 2 to 5 non-negative series with `kind: "stackedBar"` (up to 12 categories), naming `series` in order. A mini trend inside a metric tile is `kind: "sparkline"` (up to 30 points, numbers or `{ label, value }`, tinted via `tone`). When the exact figures matter more than the shape, use a `Table`; one or two figures are words. No pie chart: bars compare more readably.
- **Meters**: progress against a quota or target is a `Meter`. `value` may exceed `max` (marks `max` with a threshold tick); `target` adds a benchmark tick.
- **Org charts**: a top-down tree (reporting lines, teams, ownership) is an `OrgChart` with nested `root`; root is accented by default (`tone: "neutral"` opts out).
- **Flows**: stages joined by labelled arrows are a `Flow` with `nodes` and explicit `edges` (even `[]`). Cycles draw as dashed return arrows; `lr` stacks on narrow panes.
- **Timelines**: horizontal time bars and milestones are a `Timeline`. Use ISO dates (`YYYY-MM-DD`) or non-negative numbers with `unit` consistently, never mixed.
- **Long lists**: a `ChoiceCards` holds no more options than its `≤N`. For a longer list (a packing list, a long checklist) use a list of rows with a tick each (a `ChoicePicker` with `displayStyle: "checkbox"`), sections (a heading per group with its rows under it), or a pick split by group (a `ChoiceCards` per day or kind).
- **Files**: files you prepared for the person to check before they go (an email's attachments) are a `ChoicePicker` with `displayStyle: "files"` and `variant: "multipleSelection"`, none to 10 files (with none, the chat draws nothing for it). Each option is a file: `value` its path in the workspace your file tools write to when you name none (`outbox/q3.pdf`), `label` the last part of that path (`q3.pdf`), `description` its size, a figure and a unit (`240 KB`); no two files share a name. Bind `options` to the files in `data` and `value` to the kept list at a plain path (`/attachments/kept`), seeded with every path. Put it where the person always sees it, the card's own column or a form's first step, never inside tabs, a disclosure, a deck, a choice or a later step. The person sees a chip per file, opens one beside the chat, or takes it off with its ×; they never add one, and ask you instead: offer it on a new card, or `ui_update` both lists in one update. Once shown, the kept list is theirs: an update never keeps or drops a file for them, a file once offered stays offered, and an answered card's list does not change; a different set of files is a new card. The answer's line for the kept list names the paths kept as a JSON list, and a `<key> removed: [<paths>]` line after it the ones taken off (no such line when none were, and no line at all for a list that offered none); the marker's `values` hold the kept list too.
- **Compose**: an email has its card already: load `email-send`, which shows the `email-draft` recipe. Any other message to check before it goes reads as a mail client's compose window, so its body has the room: `hideTitle` on the root `Column`, the label inside each one-line field (`labelStyle: "inline"`: "To", "Subject"), the fields most leave empty (Cc, Bcc) `collapsed: true` straight after the field whose links open them, and the body's label for screen readers alone (`labelStyle: "hidden"`). The answer carries every field, open or not. Its buttons name what the answer reads as: Send with `doneLabel: "Sent"`, Suggest changes with `doneLabel: "Review requested"` and `changedLabel: "Review changes"`, which it reads as once the person has edited a field.
- **Answered**: once a final action answers a card, its button reads "Done" and the card's head "Answered"; a button's `doneLabel` names the word for its action instead ("Sent", "Booked", "Connected"), a word or two.

`*` required, `a|b` the values allowed, `≤N` the most items, written in the card or bound to `data`: a longer list is refused, never cut. Every component also takes `accessibility` (`{ label?, description? }`) and `weight`.

- `Text` text*, variant h1|h2|h3|h4|h5|caption|body|overline, tone, maxLines
- `Icon` name*
- `Row` children*, justify start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align start|center|end|stretch
- `Column` children*, justify start|center|end|spaceBetween|spaceAround|spaceEvenly|stretch, align start|center|end|stretch, hideTitle (the root's only: the chat draws the card's head without its title, which still names the card's tab and its answer)
- `List` children*, direction vertical|horizontal, align start|center|end|stretch
- `Card` child*, href (the page a display card is about, such as a hotel, a product, a place, a fare or an article: the whole card opens it and its picture still opens the viewer; keep its Link too; never on a choice's option or a card with an input)
- `Divider` axis horizontal|vertical
- `Button` action*, child (an id, or write label, icon and iconEnd instead), variant default|primary|borderless, checks, tone, busy, doneLabel (what the card reads as once this button's press answers it, on the button in place of "Done" and in the head in place of "Answered"; only on a button whose action is one of finalActions, and every button raising that action names the same word), changedLabel (what the button reads as once the person has changed any field from what you drew ("Review changes"), its own label again when every field is back; the press is the same), notes (the path of a TextField for the person's notes on this press ("/notes"): writing there is no change for changedLabel, and while no other field changed the press needs the notes written (a "Suggest changes" says what to change)), label, icon, iconEnd
- `TextField` label*, description, required, placeholder, value, variant shortText|longText|markdown|number, labelStyle above|inline|hidden (inline draws the label inside the box before the text, on a field of one line; hidden keeps it for screen readers alone; it names the field either way), collapsed (starts closed behind a link inside the box of the one-line TextField before it in its Column, at the box's end (Cc and Bcc in the To line), and opens on the link's press or when it holds text; never required, its label written in the card), checks
- `CheckBox` label*, value*, description, required, checks
- `ChoicePicker` options* ≤100 ([{label, value, description?}]), value* ≤100 (a list), label, description, required, variant multipleSelection|mutuallyExclusive, displayStyle checkbox|chips|files, filterable, allowCustom, min, max, checks
- `Slider` max*, value*, label, description, required, min, checks
- `DateTimeInput` value*, label, description, required, enableDate, enableTime, min, max, checks
- `Badge` label*, tone, busy, icon
- `ChoiceCards` options* ≤12 ([{value, title, description?, image?, alt?, badge?, tone?, price?, meta?, icon?}]), label, value ≤12, variant multipleSelection|mutuallyExclusive, columns, readOnly, action, autoSubmit (true answers on the tap with no footer, for one pick on a card with no other input; a multi-pick or a card with other inputs keeps the footer), layout columns ("columns" draws a button under each column of the table above, the options in the last of `columns` (the table's own count, its label column among them); a press answers), chooseLabel, prompt, min, max, children, detail (one component repeated per option as children is (a componentId and the options' list path), unfolding under the picked row: a place's hours with its menu, map and call; rows and one pick only, with the footer), reveal ({answer, note?}, the right option's value (a list with multipleSelection) and one line on why; drawn once the person picks, never before; bind the whole reveal; needs an action and a bound value with nothing seeded)
- `Stepper` steps* ≤20 ([{label, state?, description?}], state todo, current, done or error), current, direction horizontal|vertical (vertical draws the steps down the card as a checklist, a tick for each one done), progress (the share done from 0 to 1, 0.75 for 3 of 4 steps, drawn as a bar above the steps)
- `Grid` children*, columns
- `FactList` facts* ≤100 ([{label, value, icon?, tone?}]), columns
- `Link` href*, label, icon
- `ConfirmField` label*, description, required, value, confirmLabel, denyLabel, checks
- `KeyValueField` label*, description, required, placeholder, value ≤100, keys ≤100, allowCustomKeys, checks
- `VaultField` label*, value*, kind secret-text|secure-note|api-key|private-key|certificate|password|oauth-bundle|credential-bundle, description, required, placeholder, variant shortText|longText (longText for a secret of several lines, pasted or chosen as a file and kept line for line, and the default for kind private-key, certificate and credential-bundle; shortText, the default otherwise, is one line), disablePasswordManager, persist ({name, kind?, title?, description?, label?, default?, tags?, aliases?})
- `FormFlow` children*, action*, title, description, submitLabel, skipLabel, allowSkip, autoSubmit, steps ≤20 ([{title}])
- `Disclosure` summary*, child*, open
- `SortableList` children*, value ≤100, readOnly, label
- `CardStack` children*, back (one component repeated per card over the same list as children, the side a tap turns to; with an action and value bound, the person marks each card knew it or not yet), choose, value (with choose, the chosen card's value; on a deck with back, the marks, knew or not-yet by each card's value, carried by the deck's action), action, label
- `Tabs` tabs* ≤8 ([{title, child, badge?}], badge {label, tone?})
- `Image` url*, description, fit contain|cover|fill|none|scaleDown, variant icon|avatar|smallFeature|mediumFeature|largeFeature|header, aspect square|wide|tall
- `AudioPlayer` url*, description
- `Segmented` options* ≤8 ([{label, value}], two or more), value*, label, checks
- `Route` from* ({label, sublabel?}, a time and a place; bind the whole end, not its fields), to* ({label, sublabel?}, as from), duration, stops (a label in the reader's language ("Direct", "1 stop") written under the line, or a count drawn as dots on it; a label that starts with the count draws its dots too), icon
- `Rating` value* (a number on the scale, halves and tenths alike; words ("Excellent") go in label), count, label, scale (the top of the scale, a whole number up to 10; leave it out for five stars)
- `Mark` code* (one to three characters, a carrier's code ("BA") or a brand's or a person's initials; the name goes in a Text beside it), tone, image (a logo drawn in place of the letters once it loads, from your tools as a picture is, never invented)
- `Table` columns* ≤8 ([{label, key, align?, width?}], align start, end or center, width auto or fill), rows* ≤100 (a record per row, each value under its column's key, and bound rows may carry more, such as a link; a cell is a short text or a number, or {value, tone?, mark?} for a pill in a tone or a mark before it; null where nobody has the value), caption
- `Chart` kind* bar|line|groupedBar|stackedBar|sparkline, points* ≤60 ([{label, value}]), compare ≤60 ([{label, value}]), series ≤5 (legend names in order: 2 for line with compare, 2 to 4 for groupedBar, 2 to 5 for stackedBar), tone (sparkline only; defaults to brand), unit (drawn with every value: a currency sign before the figures, anything else after them), highlight (one point or category label, drawn at full strength with the rest fainter (bars) or dotted with its value (a line); not on sparkline), caption
- `OrgChart` root* ({title, subtitle?, note?, badge?, tone?, children?}, up to 4 levels, 30 nodes and 12 children per parent), caption
- `Flow` nodes* ≤16 ([{id, label, sublabel?, tone?, status?, icon?}], status todo, active, done, error or skipped), edges* ≤28 ([{from, to, label?, tone?, style?}], style solid or dashed), direction lr|tb, caption
- `Timeline` rows* ≤24 ([{label, sublabel?, group?, start, end?, progress?, tone?, milestone?}]), milestones ≤8 ([{label, at, tone?}]), today (ISO date/datetime or number >= 0, matching rows), todayLabel, unit (axis unit for numeric rows ("Week", "Sprint"); omit for ISO dates), caption
- `Meter` value* (0 or more; may exceed max for over-quota), max*, target (greater than 0; draws a benchmark tick), tone, label, targetLabel (right footer text beside label ("Target £8k", "118%"))

Tones: neutral, brand, success, warning, danger, info.

Icons, lucide names only: arrow-left, arrow-right, arrow-up, arrow-down, chevron-left, chevron-right, chevron-down, external-link, check, x, plus, minus, search, refresh-cw, copy, download, share-2, send, trash-2, pencil, settings, filter, info, circle-alert, triangle-alert, circle-check, clock, bell, star, heart, sparkles, thumbs-up, thumbs-down, flag, calendar, map-pin, mail, phone, user, users, home, globe, file-text, image, tag, shopping-cart, plane, bed, utensils.

## Arc's rules

These are what cards fail on.

- **Secrets** go only in a `VaultField` whose `value` binds `/__vault/<name>` (letters, digits, `.`, `-`, `_`), inside a `FormFlow`, which owns the submit. The data never seeds `__vault`, nothing else binds there, and no text, label or default carries a secret. `persist: { "name": "stripe-api-key", "kind": "api-key" }` offers to keep it. A secret of several lines (a private key, a certificate, a service-account or OAuth client JSON file) is a `VaultField` whose own `kind` (not only `persist`'s) is `private-key`, `certificate` or `credential-bundle`, which takes it in the long shape: the person pastes it or chooses its file, and it reaches the vault exactly as written. Any other secret of several lines takes `variant: "longText"`. In a one-line field a pasted key loses its line breaks, which runs its BEGIN and END lines into the body and usually breaks it.
- **Steps**: a multi-step form is a `FormFlow` with one child per step, and `steps` names them in the same order (`[{ "title": "Account" }, { "title": "Keys" }]`, drawn as "Step 1 of 2 · Account"); `Tabs` switch between views of one thing (weeks, sections), never a form's steps.
- **Icon-only buttons** need `accessibility: { "label": "Share this idea" }`, saying what the press does.
- **Ids**: a letter, then letters, digits, `_` or `-`, at most 64 characters.
- **Action names**: a lowercase letter, then letters, digits, `_` or `-`, at most 40 characters. `ui_response`, `dismiss`, `reopen` and names starting `__` are reserved.
- **Reserved icons**: the lock, key, shield, credit-card, wallet and banknote families are Arc's security marks; a card never draws them.
- **Links**: a `Link`, with an `https:` or `mailto:` or `tel:` href, or a page in Arc as a root-relative path (`/chat/...`, `/jobs/...`) that opens in the same tab; copy such routes from the `web-ui-pages` skill, never guess them. A display card about one thing with a page also sets that page as its `Card`'s `href`, so the whole card opens it.
- **Pictures and sounds**: `https:` only, never SVG. A picture from the web is the handle your tools returned (web_fetch's `preview`, web_search's `thumbnail` or `logo`), bound as given; do not scrape pages for one. For a workspace file or an agent's face, bind the picture to data holding `{ "workspace": "media/photo.png" }` or `{ "avatar": "<agent id>" }`.
- **Unknown values** stay off the card. A price, rating or date you could not check gets no row, fact or field, never a word in its place ("Not verified", "Check dates", "N/A"); your reply says so once ("live prices could not be checked").
- **Limits**: 120 components, 12 levels deep, 400 rendered nodes, 100 list items, 8 vault fields, 20 action names, 262144 bytes of data, 100000 characters of text, 80 per label, 1024 per option value, 400 per field label.

## Examples

A choice card; the answer reads `Pick a plan: choose`, `billing: yearly`, `plan: team`.

```json
{"title": "Pick a plan", "summary": "Three plans · monthly or yearly", "finalActions": ["choose"], "data": {"billing": "monthly"}, "components": [
  {"id": "root", "component": "Column", "children": ["billing", "plans"]},
  {"id": "billing", "component": "Segmented", "value": {"path": "/billing"}, "options": [{"label": "Monthly", "value": "monthly"}, {"label": "Yearly", "value": "yearly"}]},
  {"id": "plans", "component": "ChoiceCards", "value": {"path": "/plan"}, "action": {"event": {"name": "choose"}}, "chooseLabel": "Start trial", "options": [
    {"value": "starter", "title": "Starter", "price": "£9", "description": "One seat"},
    {"value": "team", "title": "Team", "price": "£29", "badge": "Popular", "tone": "brand"}]}]}
```

Two stays to read, as tiles under the head. The Rosselli's other pictures are its strip; nobody could check the Phoenicia's price, so its tile simply has none.

```json
{"title": "Three nights in Valletta", "summary": "Fri 13 to Mon 16 Nov · 2 adults · 2 stays", "data": {"stays": [
  {"name": "Rosselli", "area": "Merchant Street, in the centre", "perk": "Rooftop pool", "image": "https://images.example.com/rosselli-pool.jpg", "alt": "The rooftop pool", "url": "https://www.rosselli.example/", "facts": [{"label": "Rating", "value": "4.8 (512)"}, {"label": "Total", "value": "€1,240"}],
   "images": [{"image": "https://images.example.com/rosselli-suite.jpg", "alt": "A suite"}, {"image": "https://images.example.com/rosselli-bar.jpg", "alt": "The bar"}, {"image": "https://images.example.com/rosselli-street.jpg", "alt": "Merchant Street"}]},
  {"name": "The Phoenicia", "area": "Floriana, by the city gate", "perk": "Gardens", "image": "https://images.example.com/phoenicia-garden.jpg", "alt": "The gardens", "url": "https://www.phoenicia.example/", "facts": [{"label": "Rating", "value": "4.6 (3,900)"}]}]}, "components": [
  {"id": "root", "component": "Grid", "columns": 2, "children": {"componentId": "stay", "path": "/stays"}},
  {"id": "stay", "component": "Card", "child": "stay-body"},
  {"id": "stay-body", "component": "Column", "children": ["stay-image", "stay-head", "stay-area", "stay-facts", "stay-strip", "stay-link"]},
  {"id": "stay-image", "component": "Image", "url": {"path": "image"}, "description": {"path": "alt"}},
  {"id": "stay-head", "component": "Row", "justify": "spaceBetween", "align": "center", "children": ["stay-name", "stay-perk"]},
  {"id": "stay-name", "component": "Text", "variant": "h4", "text": {"path": "name"}},
  {"id": "stay-perk", "component": "Badge", "label": {"path": "perk"}, "tone": "success"},
  {"id": "stay-area", "component": "Text", "variant": "caption", "text": {"path": "area"}},
  {"id": "stay-facts", "component": "FactList", "facts": {"path": "facts"}},
  {"id": "stay-strip", "component": "List", "direction": "horizontal", "children": {"componentId": "stay-shot", "path": "images"}},
  {"id": "stay-shot", "component": "Image", "url": {"path": "image"}, "description": {"path": "alt"}, "variant": "smallFeature"},
  {"id": "stay-link", "component": "Link", "href": {"path": "url"}, "label": "See rooms", "icon": "external-link"}]}
```
