# UI cards

A UI card is something an agent draws inside a chat: a choice, a form, a confirmation, a list of places, a comparison, a plan, a live status, a quiz question. The agent writes the card as data; Player One validates it, stores it, draws it with its own components and sends a press back to the agent as the operator's next message. This page explains each of those steps for an engineer working on them.

The whole round trip, in four steps:

1. The agent calls `ui_show`. The runtime validates the card against the canon catalogue, stores it in the `ui_instances` table and returns `{ uiId, status }`.
2. The chat sees the `ui_show` tool call, reads the stored card with `ui.cards.get` and draws it from a lazily loaded chunk.
3. A press sends a `uiResponse` envelope beside the ordinary `agent` or `chat.queue.enqueue` parameters. The runtime checks it, takes the card's answer lock and writes the user message itself.
4. When that message lands in the transcript the card is answered, the values are written into its data model, and the agent reads the answer on its next turn.

## What a card is

A card is A2UI v0.9.1, an open standard for UI that agents write as data: a flat list of components joined by id, exactly one of them with the id `root`, plus a data model the components bind to. Each component is flat, its type the string value of `component` and its props beside it:

```json
{
  "components": [
    { "id": "root", "component": "Column", "children": ["title", "items"] },
    { "id": "title", "component": "Text", "text": "Three stays", "variant": "h3" },
    { "id": "items", "component": "List", "children": { "componentId": "item", "path": "/items" } },
    { "id": "item", "component": "Text", "text": { "path": "name" } }
  ],
  "data": { "items": [{ "name": "Harbour House" }, { "name": "The Old Mill" }] }
}
```

The nested `{ "component": { "Text": { ... } } }` spelling is v0.8. It is refused, as are `surfaceUpdate`, `beginRendering` and `explicitList`, each with a hint naming the v0.9.1 form, because the model fluency study found version leakage to be the commonest mistake.

### The canon owns the catalogue

Every fact about what a card may contain lives in one module, `runtime/src/canon/a2ui-chat-catalogue.mjs`, with its types in `a2ui-chat-catalogue.d.mts` (see [The canon](../runtime/canon.md)). It has zero imports, so that three very different consumers can load the same file: the runtime's `ui_show` and `ui_update`, the web UI's renderer (through the `@canon` alias, imported only by `ui/src/components/ui-cards/host/canon.ts`), and the generator that writes the `ui-cards` skill. The Telegram projection reads its tables and readers too. `a2ui-chat-catalogue.one-owner.test.ts` sweeps `runtime/src` and `ui/src` for any module that restates one of its facts.

The catalogue is `player-one-chat`, version 1 (`CATALOGUE_ID`, `CATALOGUE_VERSION`), with 35 components:

| Group | Components |
|---|---|
| Standard A2UI, with Player One's changes | `Text`, `Icon`, `Row`, `Column`, `List`, `Card`, `Divider`, `Button`, `TextField`, `CheckBox`, `ChoicePicker`, `Slider`, `DateTimeInput` |
| Player One's own | `Badge`, `ChoiceCards`, `Stepper`, `Grid`, `FactList`, `Link`, `ConfirmField`, `KeyValueField`, `VaultField`, `FormFlow` |
| Added after the demo reviews | `Disclosure`, `SortableList`, `CardStack`, `Tabs`, `Image`, `AudioPlayer`, `Segmented` |
| Added when a recipe could not be composed | `Route`, `Rating`, `Mark`, `Table`, `Chart` |

`COMPONENTS` gives each prop a kind (`string`, `number`, `boolean`, `enum`, `binding`, `child`, `children`, `action`, `checks`, `object`), whether it is required, whether a `{ "path": ... }` binding may stand in for a literal, its enum and its cap. Beside it the canon owns the 49 lucide icons a card may name (`ICONS`), the icons reserved for Player One's own chrome (`RESERVED_ICONS`: locks, keys, shields and payment marks, so a card cannot imitate the vault badge), the six tones, the twelve pure functions the engine registers (`FUNCTIONS`: the basic catalogue's set without `regex` and `openUrl`), the id and action-name patterns, the reserved actions (`ui_response`, `dismiss`, `reopen` and any name starting `__`), the vault path pattern and the protocols a link (`https:`, `mailto:`, `tel:`, or a Player One path such as `/chat/...`) and a picture or sound (`https:` only, never SVG) may use.

The caps every card is held to, `LIMITS`:

| Limit | Value |
|---|---|
| `maxComponents` | 120 |
| `maxDepth` | 12 |
| `maxRenderedNodes` (after lists are expanded against the data) | 400 |
| `maxListItems` | 100 |
| `maxVaultFields` | 8 |
| `maxActionNames` | 20 |
| `maxDataBytes` | 262,144 |
| `maxTextChars` | 100,000 |
| `maxLabelChars` (buttons, badges, options, tabs, the card title) | 80 |
| `maxFieldLabelChars` (an input's question) | 400 |

Some components carry caps of their own: 12 options on a `ChoiceCards`, 8 tabs, 20 steps, 8 segments, 8 table columns, and 12 points on a bar chart or 60 on a line (`CHART_MAX_POINTS`).

### Validation, and refusal rather than truncation

`validateCardStructure(input)` returns `{ ok: true, card }` with the card normalised, or `{ ok: false, errors }` with at most eight errors, each a JSON pointer into what the caller sent, a message and usually a hint (a nearest-match suggestion for an unknown component, prop or icon). It never throws: a card is untrusted model output, and a validator that throws on a structure bomb takes the tool down with it. It fixes a few slips silently: the `Button` `label`, `icon` and `iconEnd` shorthand is compiled into a child, an icon-only button gets an accessibility label from its icon, `theme` is stripped, `validationRegexp` and any check calling `regex` are dropped, a function call's `returnType` is filled in, and the version string is set. Everything else that is wrong is refused.

Nothing is cut to fit. A list in the data longer than the component that reads it takes is refused at its pointer (`/data/items`) with the count, the cap and a way to show it instead (`checkBoundLists`); a card that would draw more than 400 nodes once its lists are expanded is refused at the longest list (`checkRenderedNodes`); a chart with too many points, a table row that is not a record and a question whose pick is already in the data are refused the same way. `ui_show` and a recipe fill run all of these checks; `ui_update` runs the list and node caps over the patched data and lets the agent set a question's pick, which must then be one of its options.

`ui_show` also runs ajv over the vendored A2UI schemas in `runtime/src/canon/a2ui/`, but only over the message envelope and each component's shell (an object with a string `id` and a `component` the canon knows). `runtime/src/ui-cards/catalogue-schema.ts` builds that shell catalogue from `COMPONENT_NAMES`: handing ajv the official basic catalogue refused every Player One component on the first live run.

## The agent's side

### The Cards section of the prompt

An agent that holds `ui_show` in any tier gets a `## Cards` section in its system prompt on a turn a card can be seen on; any other agent or turn gets nothing and pays nothing. A card can be seen on a turn read in the web chat; on any turn of a chat whose own surface is the web chat (a web chat, the main chat, and a helper's chat once a person has written in it), a live call, a timer or a relayed result there included; on a turn from a channel cards are projected to (see Channels); and in a chat another instance opened. A turn in a helper's, a job's or an Arc worker's chat no person has written in, and a turn from a channel that cannot draw a card, carry none. `turnShowsCards` decides it from the surface `runtime/src/routing/turn-surface.ts` resolves for the turn, the same surface the channel skill follows, which a chat keeps across its turns so the section moves only when the chat does. `buildUiCardsSection` in `runtime/src/agents/prompt/ui-cards-section.ts` builds it on every turn, and `runtime/src/agents/prompt/builder-hook.ts` puts it in the terminal block straight after the `## Available Tools` table, never in the shared cached prefix, because which agents hold the tool differs by role. See [Prompt assembly](../runtime/prompt-assembly.md).

The section is the nano layer (`UI_CARDS_NANO`: when a reply should be a card and when words serve better, then the three layout paragraphs of `UI_CARDS_LAYOUT_LINE`, then how to start from a recipe) followed by one `Recipes:` line naming each recipe with its hint, grouped by the shape of the data in the order `RECIPE_SHAPE_GROUPS` gives. A sandboxed agent gets `UI_CARDS_NANO_SANDBOXED`, two short lines, and only the recipes that ask. Nothing is snapshotted per session: the recipes are bundled assets that change only with a release, so the same bytes ride every turn and the prompt cache holds. The recipes the chat's project saved (see Saved recipes) follow the bundled ones as the line's last group; they change only when an agent of that project saves one, and a project that saved none carries the bundled bytes alone. The prompt build looks the chat's project up once, by its primary key, and only for an agent that holds `ui_show` and is not sandboxed; a sandboxed agent never sees a saved recipe. If the recipe files cannot be read the section falls back to the nano layer alone and logs a warning; saved recipes that cannot be read leave the bundled list as it is.

The bytes are pinned by `ui-cards-section.test.ts`: the full section is 3,891 bytes, held under 4,000, the `Recipes:` line 980 bytes, the layout paragraphs 1,123 bytes, and the sandboxed section 422 bytes. Any change to the wording or to a recipe's name or hint moves a pin, which is the point. A project that saves recipes may take the section past 4,000: each save result gives the agent the section's size and asks it to stay under 6,000 bytes, and 50 saved recipes is the hard stop.

### Who holds the tools

Both tools are force-loaded on every ordinary agent's turn beside `todo` and `timer` (`getEffectiveToolsConfig` in `runtime/src/agents/prompt-config/config.ts`), because a discoverable card tool was found by `tools_search` and then passed over on the first live run. A sandboxed agent holds `ui_show` alone: it is in `SANDBOX_BUILTINS` and the jail floor ([Sandboxed agents](sandbox.md)). The support group's exclusive allow list carries `ui_show` and not `ui_update`. Passthrough and engram agents get neither, and a turn on a public link withholds `ui_show` (`OPEN_TURN_WITHHELD_TOOLS`), since nothing on the other end can draw it.

`runtime/src/agents/tools/core-tools-install.ts` registers both through `createUiShowTool` and `createUiUpdateTool`, which exist before the boot install so the registrar and `tools_search` see them, and answer `ui_unavailable` until `installUiCardsAtBoot` (`runtime/src/ui-cards/boot.ts`) has run.

### `ui_show`

`ui_show { recipe?, title?, summary?, components?, data?, wait?, finalActions?, placement?, tabId?, save? }` (`runtime/src/agents/tools/ui-show.ts`). The schema requires nothing; the call's shape decides what it does.

| Call | What happens |
|---|---|
| `recipe` without `data` or `components` | Returns the recipe and shows nothing: a line saying when it fits, a line saying what to vary, an instruction, then the card as one JSON object (`status: "recipe"`, its title, summary, components, data and final actions) on the last line. |
| `recipe` and `data` | The recipe used as it is: its components over the agent's data (see the fill, below). It draws the recipe whatever else is sent: `components` beside them are ignored, and the result's `hint` says so, shown or refused. The rebuild reads the call by the same test (`isRecipeFill`). |
| `title` and `components`, no `recipe` | The agent's own card, with `data`, `summary`, `wait` and `finalActions` as given: a custom layout. |
| `recipe` and `components`, no `data` | The adapt path: the agent fetched the recipe and sends its components back changed. The components are drawn as the agent's own card and the recipe's name is dropped, so the record carries no `recipe`; the rebuild draws the same. |
| Neither `recipe` nor `components` | Refused at `/components`, with recipes to start from. A call from the template phase (`template` and `data`, never released) is one of these: `template` is no argument of `ui_show`. |

**Where it shows** (private-repo/1p/plans/panels/ phase 3, ruling 45). `placement: "chat"`, the default, draws the card in the reply. `placement: "tab"` draws it in a tab beside the web chat (a panels tab of kind `card`, `source: { uiId }`), for something the person works through while the conversation goes on (a quiz, flashcards, a long form); `tabId`, from an earlier result, shows the card in that card tab instead of opening another, the next question of a quiz. The card is built, stored, checked against the one waiting card a turn and answered exactly as in the chat; only where it draws differs. The result gains `tabId` and says the chat points to it, and the transcript's `ui_show` entry draws a one-line pointer with a button that brings the tab forward or opens it again (`components/panels/CardTabPointer.tsx`), while the tab draws the card with the chat's own mount. On the chat page the person can move a card from the reply to a tab and back, by the icon on it (`ui/src/components/chat-items/`): while a tab holds the card, the reply shows the same one-line pointer, and closing the tab puts the card back. The same icon shows it in a browser window of its own (`pages/ItemWindowPage.tsx`, at `/items/window/card/<uiId>?chat=<chat>`), where it is answered as in the chat. The browser alone knows of that window, by a lock it holds (`chat-items/item-windows.ts`), so another device draws the card in the reply; what is typed there is passed to the chat's pages (`ui-cards/chat/kept-typing.ts`), a secret never. A card shown with `placement: "tab"` has only its pointer in the reply, so it is not offered a place in the reply. A channel turn and a sandboxed run have no tabs: the card draws in the chat as before and the result's hint says so. A tab only ever shows a card its own chat showed (`panels/card-owner.ts`, registered by the cards install), and a `tabId` that is not one of the chat's card tabs opens a new tab. The builder and the rebuild read neither argument.

A card is built by `createCardBuilder` in `runtime/src/ui-cards/build.ts`, the pure half that the transcript rebuild also runs. The title is required and at most 80 characters, the summary at most 100,000, every name in `finalActions` must be an action the card declares, and `wait` defaults to true when there are final actions. A shown card returns:

```json
{ "uiId": "ui_abcdefghij234567klmn", "status": "waiting", "actions": [], "final": ["choose"], "message": "Card shown. The answer arrives as the next user message. End your turn now." }
```

`status` is `waiting` for a card that waits for an answer, whose message tells the agent to end its turn, and `shown` for a display card, whose message says to carry on. `actions` are the card's repeatable actions and `final` the ones that answer it once.

The refusals:

- `ui_invalid`: at most eight `{ path, message, hint? }` errors and a hint to fix them and call again in the same turn. The hint points at the `ui-cards` skill, or, for a sandboxed agent, back at the recipe's components.
- `ui_unsupported_channel`: the turn's replies go to a channel that cannot show the card (see Channels).
- `ui_card_waiting`, with `waitingFor`: one waiting card per turn. A second card that waits is refused while the first card this run showed is still open, so an agent cannot ask the next quiz question before the answer to this one. A display card beside it is allowed, and so is the next waiting card once the first is answered, closed or dismissed, or on the next turn. The turn is the run id; the last 512 turns are remembered.
- `ui_store_unavailable`: the card was valid but could not be stored.

A recipe's old name (see Recipes) is accepted for one release and answered under its new name, with a hint saying so; a retired recipe's name is refused with the one to use instead. A `recipe` is looked up in the bundled set first, the skills' recipes included, then in the chat's project's saved recipes, and a refusal for an unknown name lists the saved names too.

**`save: { name, hint }`** beside a card keeps the card, once shown, as a recipe of the chat's project (see Saved recipes). The save comes after the card is stored, so a refused save never stops the card; the result's `save` line says it was saved or why not, followed by the Cards section's size for the project and the advice to keep it under 6,000 bytes and save only what the project will reuse.

### `ui_update`

`ui_update { uiId, patches?, close?, reset? }` (`runtime/src/agents/tools/ui-update.ts`, planned by `planCardUpdate` in `build.ts`) changes a card in place, from the chat that showed it only.

- `patches` are up to 50 `{ op: "set" | "merge" | "delete", path, value? }` applied in order to the data model the card binds, by JSON pointer, never under `/__vault`. The patched data is held to the same rules `ui_show` applies: the byte cap, the list caps, the node cap, a question's pick being one of its options, and the media checks.
- `close: true` closes a card that waits for an answer. A display card has nothing to close: the call leaves it as it is and says so, so the agent never tells the person a card was removed.
- `reset: true` opens the card again; an answered card moves to its next round.

Every change bumps the revision, so a press prepared against the old card is refused as stale. The result is `{ uiId, state, round, revision }`, and the refusals are `ui_unknown`, `ui_not_owner`, `ui_invalid` (with errors located in the call's own patches, `/patches/2/value/1/image`) and `ui_conflict` when the card moved while the update ran.

### Recipes

A recipe is a finished card to start from: one JSON file per recipe under `runtime/assets/ui-cards/recipes/`, `{ name, skill?, hint, when, vary, title, summary?, components, data?, finalActions? }`, loaded once through the bundled-content resolver and looked up by name in the loaded set, so a name an agent passes never becomes a path (`runtime/src/ui-cards/recipes/index.ts`). Recipes are named by the shape of the card rather than the kind of thing it shows, because a kind name pigeonholed the recipe and a shape name generalises; the `hint` (at most 49 characters) names the kinds. `when` and `vary` are one line each, at most 280 characters.

| Group | Recipe (hint) | Answers with |
|---|---|---|
| Things with a picture, facts and a page | `picture-tiles` (two to six to pick, a picture each) | `choose` |
| | `tabbed-detail` (a tab each, in depth: hotels, venues) | display |
| | `rows-that-open` (detail under a picked row) | `choose` |
| | `product-tiles` (products to look over, a picture each) | display |
| | `linked-rows` (a row per page: web results, articles) | display |
| Fares | `route-rows` (route, times, price) | `choose` |
| Rows of figures | `spec-table` (two to four compared, a row per spec) | `choose` |
| | `table-rows` (a row per record: standings, a statement, scores) | display |
| Figures and charts | `figures` (numbers by category) | display |
| | `bar-chart` (a few values to compare: spending, votes) | display |
| | `line-chart` (a trend over time: prices, scores, year on year) | display |
| Phases | `progress` (phases, states, figures) | display |
| Methods and sections | `checklist` (an ordered method) | `submit` |
| | `method-card` (a dish to cook) | display |
| | `sections` (rows under headings) | display |
| Days | `time-slots` (days of timed entries, to show or pick) | `choose` |
| Pictures and one thing | `pictures` (photos) | display |
| | `one-thing` (picture, facts, link) | `choose` |
| Asking | `pick-one` (a few plain choices) | `choose` |
| | `one-tap` (a single pick, no footer) | `choose` |
| | `yes-or-no` (before you send, pay or delete) | `confirm`, `cancel` |
| | `fields` (several answers or a secret) | `submit` |
| | `plan-to-approve` (a plan by week) | `approve`, `revise` |
| The quiz skill's | `flip-cards`, `pick-and-reveal`, `score-review` | `done`; `answer`; `retry`, `more` |
| The email-draft skill's (a child of `email-send`) | `email-draft` (an email to check and edit before it goes) | `send`, `revise` |

`table-rows` draws a `Table` and `bar-chart` and `line-chart` a `Chart`, so an agent picking from the `Recipes:` line meets the two components. A Table's headings are written in its `columns` (the canon refuses a binding there), so a fill keeps the sample's columns: a league fills as it is, its places as pills where the sample has them, and other records (a statement, scores) send the components with the columns changed. `line-chart` binds a second series (`compare`) under the first's labels, and its legend's names (`series`, "This year" and "Last year") are written too: a fill leaves `compare` out for one line, and another pair of names changes `series` in the components.

A sandboxed agent may start only from `fields`, `one-tap`, `pick-one` and `yes-or-no` (`SANDBOX_RECIPES`). A recipe with a `skill` belongs to that skill: it is left out of the `Recipes:` line and listed in the skill's own text instead, and `ui_show` fetches and fills it like any other. Today those are the three quiz recipes and `email-draft`, owned by the `email-draft` child skill in `skill-data` that `email-send` loads before a send from the web chat; its `send` carries the edited `to`, `cc`, `bcc`, `subject` and Markdown `body`. A skill that owns recipes may be searchable (`skills/`) or a child under another skill (`skill-data/`).

The names recipes had before they were named by shape (`stays`, `flights`, `confirm`, `form` and the rest) live in one table, `runtime/src/ui-cards/recipes/renames.json`. Migration `2026-10-10-ui-cards-recipe-shapes` renamed the stored cards by it, `ui_show` takes an old name for one release, and the store and the rebuild read an old name as its new one. The same file lists retired recipes: `fanned-cards`, and `deck` before it, now point to `pictures`; the `CardStack` component itself stays in the catalogue.

**The fill.** `ui_show { recipe, data }` draws the recipe's own components over the agent's data, and any components sent beside them are ignored, so the designed layout reaches the person intact (`fillRecipe` in `runtime/src/ui-cards/recipes/fill.ts`). The data is checked against the recipe's sample: an object where the sample has one, a list where it has a list (any length up to the cap of the component that draws it), a text or a number where it has one, and no key the sample lacks; each refusal is at a pointer into `data` with the sample's keys as the hint. A list longer than the component that draws it takes is refused with the way out (another recipe, or the components adapted), since the data cannot fix a count the recipe's components hold; every other refusal of the data (a Table's row, a Chart's point, a quiz's reveal) keeps the canon's own hint, which says how to fix the data, and `ui_show` asks for the fill again. A value left out draws nothing, except what the card cannot be drawn without: a pick's value and title, a fact's label, a tab's title, a button's words. The head is the agent's title, else the recipe's, and the recipe's summary only when the title is the recipe's too. The final actions are the recipe's unless the agent passes its own; an empty list makes a display card, a selector whose action is dropped loses its footer, and a button whose action is dropped leaves the card. A tab drawn per item draws one per item given, up to the recipe's own number. Before the check the fill takes out any answer the agent seeded where the sample has none (`withoutAnswers`), and it gives a page link with no words "See the page" and a row's disclosure with something behind it "Details" (`withNeutralLabels`). The filled card then goes through the same build as a components call. It is stored with `recipe: { name, filled: true }`, and the result's details keep the card as shown under `fill` so that a rebuild draws the card as it was, not as a later release's recipe would. A fill of a saved recipe also keeps that recipe's sample there (`fill.sample`), which the rebuild reads before the bundled set, so a card stays as shown after the project replaces its recipe.

**Saved recipes** (DECISIONS 100, `runtime/src/ui-cards/recipes/saved.ts`). An agent saves a card it composed as a recipe of its chat's project with `ui_show`'s `save: { name, hint }`; there is no tool of its own. The recipe is a bundled recipe file's shape with no `skill`: the shown card's title, summary, components, data without `__vault` and final actions, `when` taken from the hint and `vary` naming the sample's keys as a bundled recipe's fill line does, cut with an ellipsis to fit. A refused save costs the agent another card, so what it gives is made to fit rather than refused: the name becomes a slug and the hint is cut at a word, each the card's title when missing. It is checked as a bundled recipe is (`recipeProblems`, then a fill with its own data that builds; the card itself was just built), at most 64 KiB, and refused under a bundled recipe's name, a skill recipe's, an old name in `renames.json` or a retired one; names starting `saved-` are kept (below). Such a refusal ends by telling the agent to add `save` to the next card like this one. Saving over a name replaces it; 50 per project is the hard stop, counted in the write's own transaction. There are no versions, history, sharing, owner or delete in this stage, and no screen for them. A sandboxed agent cannot save and a turn whose sender is not the owner (`senderIsOwner === false`: a channel stranger, a peer on another instance) cannot either; a plain fill is a recipe already. Anyone else saves without approval.

The rows live in `ui_recipes` in `1p.db`, keyed by project and name, each referencing `projects(id) ON DELETE CASCADE` so they go with their project; migration `2026-10-14-ui-recipes` creates the table and `saved.ts` owns the DDL. Every read binds the project, which `ui_show` and the prompt build take from the chat, never from a tool's arguments. Each project's set is held in a map in memory, loaded with one SELECT on first use and dropped when a save in that project commits; a row that does not parse or check is skipped with a warning. A bundled recipe wins its name: when a later release ships (or renames, or retires) a name a project saved, that saved recipe is listed as `saved-<name>` and fetched by it, and the bare name never answers with the saved row. A set that cannot be read is empty, with a warning, in that one place. A full backup carries the table (census owner `instance`).

### The skills

Both card skills are on-demand: `tier: deferred`, `disable-model-invocation: true`, loaded with `skills_load` when the agent decides it needs them ([Skills mechanism](../runtime/skills.md)).

- `ui-cards` (`runtime/assets/skills/ui-cards/SKILL.md`) is for composing a card from components when no recipe is close, or after `ui_invalid`. It is generated: `runtime/scripts/generate-ui-cards-skill.ts` fills the hand-written `runtime/scripts/ui-cards-skill.prose.md.tmpl` with every component, prop, enum, cap, icon, function, pattern and limit from the canon and with the two tools' schemas, so the skill cannot drift from what the validator accepts. Run `pnpm ui-cards:skill:gen` in `runtime/` after a canon change; `pnpm ui-cards:skill:check` and `ui-cards-skill.generated.test.ts` fail when the committed file differs byte for byte, and `ui-cards-skill.parity.test.ts` checks what it says against the canon and the real tools. Its "Building from components" section opens with the same three layout paragraphs as the nano layer.
- `quiz` (`runtime/assets/skills/quiz/SKILL.md`) runs a quiz, flashcards or a short lesson. The nano layer routes to it in one sentence ("To teach, test, practise or revise, load the `quiz` skill"). The agent runs the lesson itself, one card a turn, keeping the score and the pace; the only quiz logic in a card is a question's reveal (right or wrong with a note, drawn once the person picks) and a flashcard deck's marks (knew it or not yet). The skill is written by hand, and `quiz-skill.test.ts` pins its `Recipes` lines to the recipe files and its bindings to the question recipe's.

## The store and the round trip

### The stored record

A shown card is one `CardRecord` (`runtime/src/ui-cards/types.ts`) and one row of `ui_instances` in `1p.db` (`runtime/src/ui-cards/store.ts`, which owns the DDL; migration `2026-10-07-ui-instances` runs it at boot).

| Field | What it holds |
|---|---|
| `uiId` | `ui_` and 20 lowercase base32 characters (`ids.ts`), so it survives a channel that folds case |
| `version`, `catalogue` | `v0.9.1` and `player-one-chat@1` |
| `sessionKey`, `projectId`, `ownerAgentId` | Where it was shown and by whom |
| `title`, `summary` | The card's head |
| `spec`, `data` | The normalised components and the data model they bind |
| `recipe` | `{ name, filled: true }` for a fill; absent for a composed card. A row migration `2026-10-09-ui-cards-recipes` froze from the template phase holds `{ name }`. Nothing reads a card differently by it. |
| `finalActions`, `wait` | What answers it, and whether it waits |
| `round`, `revision` | The round moves on a reopen; the revision moves on every change |
| `state` | `open`, `pending`, `answered` or `closed` |
| `allowedSenders` | Who may answer it from a channel; null for the web chat alone |
| `answeredEntryId` | The transcript entry that answered it |
| `chatPending`, `notes` | Reserved, not used yet |

The row adds lock bookkeeping the record does not expose: the transcript path, the press key holding the lock, when the press began and a stale flag. A backup does not carry the table (`runtime/src/backup/census.ts`, owner `rebuild`): the row is a cache and a lock, never the truth, and is rebuilt from the transcript.

The states move like this:

| From | To | By |
|---|---|---|
| `open` | `pending` | A final action's press takes the lock |
| `pending` | `answered` | The answering row lands in the transcript |
| `pending` | `open` | The turn carrying the press was dropped, two minutes passed with no row (`PENDING_PRESS_TTL_MS`), or an answer that waited in the chat's queue was removed or refused |
| `open` | `closed` | A dismiss, or `ui_update { close }` |
| `answered` | `open` | The operator's reopen, or `ui_update { reset }`, at the next round |
| `closed` | `open` | `ui_update { reset }`, or a dismiss whose turn was dropped |

### Rebuilt from the transcript

The transcript is the truth. The assistant entry holding the `ui_show` call (its arguments) and the tool result (its `uiId`) are enough to build the card again, deterministically, and `runtime/src/ui-cards/rebuild.ts` does so: it walks the active branch of a session's transcript and replays every `ui_show` through the same builder, every `ui_update` through the same plan, and every answering entry through the same marker parser. A `tools_load` that carried one of those calls (the shape the progressive guard writes when an agent calls a card tool before loading it) is replayed as that call, read by `readToolsLoadCall`, so a card shown that way survives a rebuild; a load whose call did not run is not replayed. A filled card is rebuilt from the card its result's details kept. A call whose arguments do not build is left out with its updates and answers; that includes every call from the template phase, which sent no components, so a rebuild drops those rows and the chat draws nothing in their place (ruling 76: templates were never released, nothing from them is carried).

The watcher in `runtime/src/ui-cards/watch.ts` subscribes to the transcript's append certificates. A rewind, a reset, a truncation or a replaced file marks that transcript's rows stale, except the cut that takes back the runtime's own pause line before a compaction or a mid-turn model switch, which changes no card; deleting a session and restoring one from the trash call `markUiCardsSessionStale`. The read RPCs rebuild a stale session, or one whose row has gone, before they answer, and a rebuild keeps a press still in flight.

### Reading a card

`ui.cards.get { uiId, sessionKey? }` and `ui.cards.list { sessionKey }` (`runtime/src/ui-cards/rpc.ts`) are READ scope. Before answering they give back any lock held past its two minutes, unless its answer still waits in the chat's queue. A card the runtime does not know is `{ card: null }`, not an error, and the chat draws nothing in its place. Media handles are resolved for the reader on the way out, and the owner's own chat also receives the vault capture tickets for an open card's secret fields (see Security). A card goes out as the store reads it, its `recipe` included; the chat heads and frames every card by its components and never by its recipe.

Every move the store makes is published in process (`runtime/src/ui-cards/events.ts`) and sent as `ui.cards.changed { uiId, sessionKey, state, round, revision }` to the connections subscribed to that chat only (`runtime/src/gateway/server/ui-cards-events.ts`). The event carries the numbers, never the card: an open page compares them with what it drew and reads the card again once.

### A press

The browser sends a press through the same call as text: the `agent` method when the chat is idle, `chat.queue.enqueue` while a run is going (`chat.send` in a chat with an agent on another installation), with the ordinary parameters and one more:

```
uiResponse: { uiId, round, revision, action, values?, context?, idempotencyKey }
```

`values` are keyed by the bound path without its leading slash (a field bound to `/answers/email` is `answers/email`). `context` is the pressed control's declared context, resolved against the row it sits in, which is how the agent learns which row's button was pressed. The door overrides `idempotencyKey` with the request's own key, which becomes the user row's `clientMessageId`.

`acceptUiResponseAtDoor` in `runtime/src/ui-cards/index.ts` hands the press to the acceptor (`runtime/src/ui-cards/accept.ts`), which checks, in order:

1. The envelope is well formed and the `uiId` is a card id.
2. The connection is the operator's own chat UI, decided from what the gateway established at connect, or the runtime's own dispatch of a channel press for that card.
3. The card exists and belongs to the request's session.
4. The action is one the card declares, or `dismiss` or `reopen`.
5. Each value is a field the card binds, of the type its seeded data has, within the size caps, and among the declared options where the field has them; a deck's marks name only its own cards. A form's skip passes only where the `FormFlow` offers it.
6. Each context key is one the card declared on that action; a key the card wrote literally must carry what it wrote, and a computed key is the surface's to fill. A dismiss and a reopen carry no context.
7. A final answer would leave the data model within its byte cap once its values are written in.
8. The round and the revision match the card's.
9. The card is open (answered, for a reopen).

A refused press changes nothing and reaches the browser as `INVALID_REQUEST` with the reason in `details.reason` (`not_operator`, `wrong_session`, `unknown_action`, `invalid_values`, `stale_round`, `stale_revision`, `not_open` and the others `UiResponseRefusalReason` lists). A final action then takes the lock, `open` to `pending` in one conditional update, so of two presses exactly one wins. A non-final action does not lock, is repeatable and is limited to 30 presses a minute per card. A dismiss closes the card at once. If the turn carrying an accepted press is dropped, the door calls the acceptance's `release`, which gives the lock back so the answer is not lost.

**One action opens a window instead of answering.** A button whose action is `open_add_account` (`OPEN_ADD_ACCOUNT_ACTION`) opens the Add account window over the chat and sends nothing; a context written on it is ignored. The page draws the button only on a connection that may add accounts, and Telegram gets a line of plain words in its place. The agent hears of a connected account as a `connection-status` entry (`runtime/src/platform/own-account-connected.ts`).

**A press while a reply runs** waits in the chat's queue. The door judges it as it is queued, on the connection that sends it, and stamps the row (`cardPressAccepted`), which nobody can edit afterwards. An answer holds the card's lock for as long as its row is in the queue, past the two minutes and past a restart. When the chat is free the queue sends it on through the `agent` method, and the door makes every check again: the answer passes the lock it holds itself, by its key, and is refused when the card was changed, closed or answered meanwhile. A refused answer is dropped without pausing the queue, and a line in the chat names the card, says why and shows the person what they had answered (`ui-cards/undelivered-press.ts`); the agent's history has the line without that answer. After a Stop, or when a paused queue goes on, an answer goes in its place before what other sessions have waiting, as soon as the chat is free (`resumedRows`, `session-input/service.ts`). An answer that still fails after its tries is held alone in the queue: what comes after it goes on, its card stays locked, *Try again* sends it once more, and removing it opens the card. While an answer waits, `ui.cards.get` says so (`answerWaits`) and the card shows it. `ui-cards/queued-presses.ts` gives the lock back when the row goes without the answer reaching the chat. A dismiss, a reopen and a repeatable action are checked when they are queued and do their work when they are sent on. An answer that carries a secret does not wait: it is refused before anything is stored.

The runtime, never the browser, writes the user message (`composeUiResponseText` in `runtime/src/ui-cards/compose.ts`): the card's title and the action, a `key: value` line per value and per context key the values do not already say, a blank line, then one HTML comment marker the agent correlates by.

```
Pick a stay: choose
selection: harbour-house

<!-- ui_response:ui_abcdefghij234567klmn {"action":"choose","round":1,"revision":1,"values":{"selection":"harbour-house"}} -->
```

The readable lines carry no English framing, only the operator's own words and data. A `<` in a value is escaped, newlines are folded, and `-->` inside the JSON is written as `--\u003e`, so nothing typed into a field can open a second marker or close this one early. The marker gains `"context"` only when the press had one, so every press without context composes exactly as before. The door sends this text in place of the message with inline directive parsing off, and stamps the press on the user entry as metadata (`uiResponse = { uiId, round, revision, action }`, read on the wire as `__player_one.uiResponse`). When the row lands, the watcher matches its `clientMessageId` to the pending press, moves the card to `answered` and writes the values into the data model, so a reload, a second tab and `ui.cards.get` show what was chosen.

In the chat the answer is drawn as a chip (`ui/src/components/ui-cards/chat/UiResponseCard.tsx`, its words from `chat/answerSummary.ts`): one answer is one line, the words of the pressed control and what was chosen ("Book · Harbour House"); two or more answers are a receipt, the card's title and then one field per line, its short label and its value. A field's label is the component's `label`, never its `description`, kept to its own words (up to its first colon, spaced dash or sentence end, without a long bracketed aside, at most 40 characters); a value shows its first line, at most 200 characters. A vault field reads only as "Saved to vault" behind the lock (operator ruling, 2026-10-20), and the marker is never shown. The answered card reads its own fields back by the same label rule (`chat/readBack.ts`, read by `components/field.tsx`): each field's short label over its answer, stacked so the answer has the card's whole width, and a vault field as the same lock and "secret" (`chat/SecretAnswer.tsx`). The card shows each answer whole, its own line breaks kept; only the receipt folds a value to its first line.

### Reopen and Start over

The operator can change an answer: the round × beside an answered card's tag sends the reserved `reopen` action, bound to the round and revision the answer was made on. It applies only to an answered card, moves it to `open` at the next round and revision in one statement, keeps the previous answer chosen in the data model, and carries no values. The agent receives `<title>: reopen` with a marker naming the withdrawn answer's round and revision; the `ui-cards` skill tells it to drop the earlier answer and wait for the new one, which arrives as a revision. A question whose answer the card has already revealed cannot be reopened: the person has seen the answer, so asking again is a new card. `ui_update { reset }` is the agent's own reopen.

A flashcard deck's Start over, after the deck is finished, is the one reopen that carries values: the deck's marks cleared, `{ marks: {} }`, which the acceptor writes into the record in the same move (`startOverData`), so a reload draws the new round. Any other value on a reopen is refused. If the reopen's turn is dropped, `release` puts the card back as it was, answer and marks included.

## Media

A picture or a sound can appear in `Image.url`, `AudioPlayer.url`, a `ChoiceCards` option's `image` and a `Mark`'s `image`. A literal must be an https address. A value bound from the data may also be a handle (`runtime/src/ui-cards/media.ts`):

| Value | Meaning |
|---|---|
| `"https://..."` or `{ "src": "https://..." }` | A picture on the web; `{ src }` is what `web_search` and `web_fetch` hand out |
| `{ "workspace": "media/photo.png" }` | A file in the card session's project workspace |
| `{ "avatar": "<agent id>" }` | That agent's current face |

`checkMediaSource` is the one check of one value. It refuses every scheme but https, raw IP addresses and names that only mean something on a local network, credentials in an address, hidden and direction characters, SVG by name, query or encoding, a workspace path that is absolute, steps out or names a hidden file, a workspace file that is not one of the listed image or audio types, and a malformed agent id. `checkCardMedia` runs it over everything a card can draw at `ui_show` and `ui_update`, at most 100 pictures and sounds per card, so a bad handle is refused before it is stored.

Handles are resolved when a card is read, never stored resolved. `resolveCardsForReader`, called by both read RPCs, leaves an https address as it is, turns an avatar into the avatar route (`/__avatars__/<agent id>`) and a workspace file into the workspace file route signed for the reader's own paired device, as the browser signs it (a signature stable for a week and valid for two, ended by revoking the device). A value that cannot be drawn, because there is no public https origin, no workspace or no device key, becomes null, which draws the card's placeholder. The UI therefore only ever sees https addresses, and keeps its own `isAllowedMediaUrl` guard over them.

**Pictures the web tools found.** Search thumbnails often answer 403 to a browser and a page's own picture is whatever its metadata says, so a card built from research used to draw nothing. The fetched-picture store (`runtime/src/web-pictures/`) fetches each picture `web_search` and `web_fetch` would hand the agent once, server side: the address is checked with `checkMediaSource` before any network, the fetch goes through the web tools' strict network guard (every hop resolved and pinned, private addresses refused), and the bytes are kept only when the answer is a JPEG, PNG, GIF or WebP within 2 MB, in 5 seconds and 3 redirects. Nothing is decoded or re-encoded. The agent is handed this instance's own address instead, `https://<origin>/__avatars__/web/<key>/<name>.<ext>`, where the key is a keyed hash of the source address (so the public route tells nobody what the instance fetched) and the name is the source's file name in lower-case words. The route reads without sign-in, because the address is stored in the transcript and the card and a signed address never is. A picture that will not fetch is left out of the tool result rather than handed on dead. The files live in `<state dir>/cache/web-pictures`, live a week from last use, are bounded by a 256 MB folder ceiling and a budget of 40 new pictures and 40 site icons per turn, and are left out of backups. Without a public https origin (`PLAYER_ONE_GATEWAY_PUBLIC_URL`, else `PLAYER_ONE_PUBLIC_URL`) the store is off and the tools hand addresses on as before.

## Lists of files

A `ChoicePicker` with `displayStyle: "files"` shows the files an agent prepared for the person to check before they go, as Gmail's compose shows an email's attachments: a chip per file with a file icon, its name and its size, and a close button. A long name is cut in its middle with its extension always shown, the size gives way first, and the whole name and size are what a screen reader hears. Pressing a chip's name opens the file in a tab beside the chat; its × takes the file off, and Undo puts the last one back. The person can only take files off. Adding a file is asking the agent in the chat, which offers it on a new card or `ui_update`s both lists. Once shown, the kept list is the person's: `ui_update` may offer another file (adding it to both lists in one update) but never keeps or drops a file for them, never takes back a file once offered (taken back, it could come back kept over the person's removal), and changes nothing in the list of an answered card (`checkFileListUpdate`); a different set of files is a new card. The chat keeps the files the person took off in the tab's session storage by card and round (`host/removed-files.ts`), so a remount, a reload and the agent's revisions keep them, and says when the agent added a file.

Each option is a file: `value` is its path relative to the workspace the agent's file tools write to when a call names none, `label` is the last part of that path, and `description` is its size as text. `value` binds the kept list, which starts as every path. The canon holds the shape (`checkFileChips`, `fileChipsInData`, `checkFilesStartKept`): `variant: "multipleSelection"`, no `allowCustom`, `filterable` or `max`, the kept list bound at an absolute path, options written or bound at an absolute path, none to `FILE_CHIPS_MAX` (10) files (every other ChoicePicker offers at least one option), each label the path's own file name (so a chip cannot show one name over another file), no character in a path that draws as nothing or as space (`FILE_NAME_HIDDEN`: control, format and separator characters, default-ignorable code points, the braille blank, a run of spaces), a description that is only a size (`FILE_SIZE`, at most 12 characters), no two names alike once NFKC-normalised and case-folded, no path offered twice, the list only where the person always sees it (`checkFileChipsInSight`: never inside a tab, a disclosure, a deck, a choice or a form's later step, and never a list no part of the card draws, since every file starts kept), every file kept when shown, and the kept list only ever holding offered paths. The runtime holds the paths at `ui_show` and `ui_update` (`runtime/src/ui-cards/file-chips-check.ts`) with the one rule a workspace picture's path is held to (`checkWorkspaceRelativePath` in `media.ts`), written exactly as the workspace tools write it, in Unicode's composed form, and never naming a credential or key store by name (the backup's `isSecretPath`).

The press carries the kept list like any choice, and the acceptor takes it only when every path is offered, so a press can never add a file. The chat leaves a list's kept list out of a press until the list has drawn its chips (they load in a chunk of their own), and the door refuses a final press that carries no kept list for a list that offers files, in words the person reads, so a list still loading, or failed to load, sends nothing unseen. Both lines write each path as a JSON string, so a path holding ", " reads as one path, and the kept list is bound at a plain pointer (`FILE_KEPT_PATH`), so no key can read as another line. The composer writes the paths taken off on a line after the kept list's (`compose.ts`, `REMOVED_FILES_WORD`), with no such line when none were. A list that offered no files (an email with nothing attached) draws nothing at all, not even its label, in every state, as Gmail shows no attachments row; it holds no form back, its press carries an empty kept list, and the composer writes no line for it. The marker is unchanged. The line is an addition to the locked S5 seam's readable lines, ruled in by the operator on 2026-11-06 (the agent must know what was kept and what was removed); what a press may carry is unchanged:

```
Email to Sam: send
attachments/kept: ["outbox/notes.txt"]
attachments/kept removed: ["outbox/q3.pdf", "outbox/budget.xlsx"]

<!-- ui_response:ui_abcdefghij234567klmn {"action":"send","round":1,"revision":1,"values":{"attachments/kept":["outbox/notes.txt"]}} -->
```

`ui.cards.get` names the workspace the files are in as `filesWorkspaceId`, resolved when the card is read (`file-chips-workspace.ts`): the workspace of the project the card was shown in (its `projectId`, recorded in the `ui_show` result's details so a rebuild after a rewind or a restore keeps it, and a chat moved to another project later never points the chips at that project's files), none when that project is gone or has no workspace now, and the agent's own only for a card shown with no project, and only when the card's agent may use it (`requireWorkspaceAccess`) and the chat is not one closed to the operator's side (`chatRefusingSecrets`), and the chat mount opens a chip's file through the thread's own opener (`onWorkspaceOpen`), as a workspace link in a reply does. A card drawn in a tab beside the chat (`placement: "tab"`) gets the same opener from `PanelHost`, so the file opens in a tab of its own beside the card; a card whose workspace is unknown draws the names without a press. Telegram shows the files as text lines and points to the web card.

## A compose window

A card can be drawn as a mail client draws its compose window, so a message's body has the room (operator, 2026-11-07, on the email draft). Three props, each literal and held by the canon (`checkComposeFields`):

- `hideTitle: true` on the root `Column`: the chat draws the card's head without its title (`chat/head.ts`), only the summary. The title stays in the record, so it still names the card's tab beside the chat, its answer line (`Email to Sam: send`) and its Telegram message. Refused on any other Column.
- `labelStyle` on a `TextField`: `"above"` (the default), `"inline"` (the label inside the field's box before the text, in the muted tone, as Gmail's To; only on a field of one line, `shortText` or `number`) or `"hidden"` (for screen readers alone, as a message's body under its To and Subject). The label is the field's accessible name in every style (`components/field.tsx`), and an answered form reads it back as any other.
- `collapsed: true` on a `TextField`: the field starts closed behind a link inside the box of the field before it, at the box's end, as Gmail's Cc and Bcc sit in its To line (operator, 2026-11-07, choosing it over a line of links under the box). In a Column, its link sits in the nearest one-line `TextField` before it that is not collapsed (`shortText` or `number`), with only collapsed fields between; the canon and the renderer read that through one function, `readCollapsedFields`. The typed text stops short of the links, never running under them, and a link goes once its field is open. A press on a link opens its field and moves focus into it; a field that holds text starts open; an opened field stays open while the card is on the page (`components/collapsed-fields.ts`, state held by `UiSurface`). A collapsed field is never required, its label is written in the card (the link says it, its accessible name "Add Cc"), its label is never hidden, and it is never repeated per item. On a card that is answered or read only no link is drawn and a closed field with no text stays closed.

None of this changes what a card answers: every field's value is in the press, open or not, and the channel projection draws each field as before.

## Edits reach the agent

After editing an email card on mai and pressing "Ask for changes" (2026-11-07): the press reached the agent, but nothing on the card said it had changed, and the agent could not see the edits until a button was pressed. Two parts, for every card with fields, in the chat and in a tab (private-repo task card-edits-reach-the-agent):

- **A button that says the card changed.** `Button.changedLabel` (a literal word or two, one line, as `doneLabel`; refused on a card with no field the person can change) is what the button reads as once any input field holds something other than what the card drew: "Review changes" in place of "Ask for changes". Changed is measured against the drawn value with `sameFieldValue` (nothing, an empty text and an empty list are one empty value), so typing and undoing reads as unchanged. The press is the same action with the same values, and the answer row in the chat names it by the words pressed (`chat/answerSummary.ts`, through `chat/changed.ts`, the chat's copy of the canon's two readings).
- **Notes on a press.** `Button.notes` names a TextField of the card (`"/notes"`) that holds the person's notes on that button's press (operator, 2026-11-07, the email card's "Suggest changes"). What is written there is no change for `changedLabel` or the press's `changed` stamp, so notes alone leave "Suggest changes" as it is. With none of the card's other input fields changed, the press needs the notes written: the chat holds it back, marks the notes field Required and moves focus into it, as a form holds its submit, and the door refuses such a press itself (`missingNotes`, `invalid_values` at the notes' path). The canon holds the path to one a TextField of the card binds, one per action (`checkNotesFields`, `readNotesFields`).
- **The fields saved as the person types.** About two seconds after the last change the chat sends every input field's value (`ui.cards.saveValues { sessionKey, uiId, round, revision, values }`, WRITE) to the card's server copy, a row of `ui_card_edits` beside `ui_instances` (`ui-cards/card-edits-store.ts`), never into the data the card drew. The fields are the canon's `readEditableFieldPaths`: the absolute `value` an input, a choice or a segmented control binds, never a vault field, read alike by the canon, the runtime and the browser (`host/live-sync.ts`). The agent is told by a `card-edit` system entry which fields of which card changed since it last saw them, never the values: passive (it joins a running turn or is recorded with none, as `panel-event` is), hidden from the chat, and rolled up so only the latest per card reaches the model; a run of saves to the same fields is told once. The agent reads the values with `ui_update { uiId, read: true }`, which changes nothing and returns `{ values, edited }`; what it read is what it has seen, so the next note names only what changed after it. A read rides on `ui_update` rather than a tool of its own, so every agent holding the card tools carries one more parameter, not one more tool, and the read has the update's own gate.

A save is refused (`card-edits.ts`, in this order) unless the request is well formed, the connection is the operator's own chat UI, the card is the request's chat's (a card of another chat and a card that does not exist get the same answer, word for word, whatever the other card's state), the card is open (answered, closed and in-flight cards take no edits), the save is for the card's round and revision, it is within 30 saves a minute for the card, and every value is for one of the card's own input fields, typed, sized and among its options as a press's values are (`card-values.ts`, shared with the acceptor; a field cleared to nothing is saved as null), with the card's data still within `maxDataBytes` once they are laid over it. What was typed on an earlier round or revision reads as no edits. A refusal is an answer (`{ ok: false, code }`), not an error frame.

A failed save loses nothing: what was typed stays in the surface and its draft, goes with the answer, and the card says quietly, under it, "Your changes are not saved yet. They stay on this page and go with your answer." A save that did not reach the runtime is tried again ten seconds later; one refused for what was typed, with the next change; a card that moved on (answered elsewhere, changed by the agent, gone) is not tried again. The chat saves only where the runtime advertises the method, and only the chat that owns the card, while it can be answered there.

## The renderer

Everything on the UI side is under `ui/src/components/ui-cards/`.

**The lazy chunk.** The chat mount loads the renderer with a dynamic import of `host/cards-chunk.ts`, so the engine, the surface and the views stay out of the entry and the chat page's eager graph (`host/eager-graph.test.ts` fails if they creep back). `host/gates/measure-chunk.mjs`, run on a finished `vite build`, is the chunk's byte gate: at most 75 KB gzip for the chunk and any chunk only it imports, and no Lit, `eval`, `new Function`, `.innerHTML =`, `document.write` or `unsafeHTML` in it, with a positive control proving the Lit patterns match. Views few cards draw load in chunks of their own the first time one does, each holding its room meanwhile: a list of files' chips (`components/FileChips.tsx`), the audio player (`components/audio-lazy.tsx`), the sortable list with Motion's Reorder (`components/sortable-lazy.tsx`, its items drawn in order meanwhile), the long vault field and the viewer's zoom. `chunk-breakdown.mjs` lists what the chunk is made of, and `csp-and-screenshot.mjs` loads a served build under the runtime's CSP, expects no violations, and checks the sample card fits 320 px with nothing scrolling sideways.

**The host adapter.** `host/engine.ts` is the only module in `ui/` that imports `@a2ui/web_core`, pinned at 0.12.0, and only its catalogue-agnostic subpaths: the versioned subpaths carry Lit and an `unsafeHTML` markdown directive. It applies the four messages a card needs straight onto the engine's surface model, with the engine's own payload validator, instead of using `MessageProcessor`, which would bring the v0.8 and v1.0 adapters and the RPC handler into the chunk. `host/binding.tsx` is the React binding, adapted from `@a2ui/react` 0.12.0 (Apache 2.0) without its styled catalogue; it unwraps resolved bindings, turns a `value` binding's setter into `onChange`, and checks a bound link or picture with the canon's `isAllowedLinkHref` and `isAllowedMediaUrl` before drawing it. `host/registry.ts` builds the engine's catalogue from the canon's `COMPONENTS`, kind by kind, and merges the views from `components/registry-a.ts` and `registry-b.ts`; a card naming a component with no view draws a local diagnostic rather than failing.

**`UiSurface`.** `UiSurface.tsx` is a pure surface: it takes `{ card, onAction, captureSecret, openLink, readOnly, density, live }` plus the host's answered and sending state, and imports no gateway, router or store. `readOnly` defaults to true. It keeps one engine per card and spec, so a new revision changes the card in place without drawing a view again, and a form keeps its step. What a person types into an open card is kept as a draft in the tab's session storage (`host/draft.ts`), so a remount or a reload brings it back; a secret typed into a `VaultField` never reaches the data model and is never in the draft. A press ends the draft and puts it aside (`chat/sent-draft.ts`) until the card is answered or closed, so a card whose answer was refused, or whose turn was dropped, still holds what was typed when it is drawn again. A press reaches the host as the declared event plus the declared fields' current values.

**The component contract.** Each component is a React component at `components/<Name>.tsx`, default-exported under its catalogue name, receiving `ComponentProps<P>` (`components/contract.ts`): bound values already resolved, children already rendered, `onChange(value)` for an input, an action as the `{ event }` the card declared with `onAction(event)` to raise it, and the host's `readOnly`, `density`, `live`, `answered` and `sending`. No component imports the engine, the gateway, the router or a store.

**The chat mount.** `chat/UiCardEntry.tsx` is registered for the `ui_show` tool call in the assistant message's segments. It reads the `uiId` from the tool result, fetches the record once per card per page through a shared cache (`chat/cardRecords.ts`) that reads again only on `ui.cards.changed` or after a reconnect, and reserves the card's height before the record arrives, from the height it last drew at in this browser (`chat/heights.ts`), so nothing below moves. `chat/frame.ts` decides from the card itself whether it gets a framed surface (a question, a confirm, a form, an input with a submit) or sits bare in the reply (lists, decks, tabs, tables, compares, displays). A card new to the person enters with one 240 ms opacity and rise move; one already in the transcript at load, and every card under reduced motion, is drawn at rest. Only the chat whose session owns the card may answer it; everywhere else it is read-only. An answered or closed card that waited carries its tag top right, and the button that answered it shows Done. The card's head keeps the tag's own room: an unseen copy of the tag floated at its top end (`chat/CardHead.tsx`), so the title, or the summary under a hidden title, wraps before the tag at any width and with any word. A final action's button may name what its answer reads as (`Button.doneLabel`, a word or two such as "Sent"): the button shows that word in place of Done and the tag in place of Answered, and the footer says it. The canon holds it to one line and one word per action (`checkDoneLabels`, read through `readDoneLabels` by the canon, the door and the chat alike), and the door refuses it on a button whose action is not one of the card's final actions.

**Motion and surfaces.** Card styles are one stylesheet family under `styles/`: `tokens.css` defines every colour, shadow, radius and easing as a `--uc-*` custom property on the `.ui-card` root, derived from the app's own tokens so a tenant's accent and the dark theme flow through. The prefix exists because the demo's names (`--primary`, `--card`) collide with the app's. Surfaces use shadows rather than borders. `tokens.css`, `surfaces.css` and `chat.css` load with the chat page, `components.css` and `motion.css` with the chunk. Moves with momentum are `framer-motion` springs, run on the compositor through the Web Animations API where they can be; simple state changes are CSS. Only transform and opacity move, reduced motion makes every move instant, and nothing loops at idle except a busy badge or spinner while it is busy. The short form of these rules is in `ui/AGENTS.md`.

**Hit areas.** On a coarse pointer every control smaller than 44 px gets an invisible press layer reaching 44 by 44 px, and `components/hit-areas.ts` fits each layer to its neighbours, measured on the card's own boxes, so no point is two controls' presses and a tap near a link never presses the button beside it.

**The phone strip.** In a window narrower than 700 px an opened `CardStack` is a horizontal strip rather than a fan: one card wide with the next peeking, swiped by touch or stepped with the arrows and keys, snapping to each card, with the place and a flashcard deck's counts in its bar (`components/CardStack.tsx`). The desktop fan is unchanged.

**The viewer.** Any picture in a card opens full screen in `components/Lightbox.tsx`: it grows from the thumbnail's own drawing, never opens smaller than the card drew it, zooms with pinch, the wheel or a double tap, moves between the item's pictures with arrows, keys or a swipe, and closes on Esc or the close button. While open it owns the keyboard and focus, so Esc closes the viewer and never stops the agent's reply. Focus returns to the picture that opened it, and reduced motion opens and closes at once.

## Channels

A card shown in a turn whose replies go to Telegram is also sent there, as one message (`runtime/src/ui-cards/channels/`). Telegram is the only channel cards are projected to (`CARD_PROJECTION_CHANNELS`, `runtime/src/ui-cards/channels/projection-channels.ts`, which the prompt build reads as well). The route needs a channel account that draws buttons; who may answer is stored on the card as `allowedSenders`: the operator, and in a direct chat the chat's own peer, whose press runs as an external user.

`projection.ts` reads a card in one of three shapes. A waiting card with final actions and nothing to type becomes text with buttons: one per option of a single choice, or one per final action of a confirm, at most 12. A display card becomes its readable text with no buttons. Anything a channel cannot answer reliably (a secret, a form, a multiple choice, a field left empty) becomes its text and a pointer to the web card. The text is Markdown in the channel skills' safe subset, within the channel's message limit. A button carries `crd:<uiId>:<revision>:<index>`, never option text, checked against Telegram's 64-byte `callback_data` limit (`values.ts`).

A press arrives through the `crd` interactive handler (`press-entry.ts`), is checked against the card's delivery, its allowed senders, its revision and its state, is mapped back to the card's own action and value, and is answered through the `agent` door with the same acceptor and lock as a web press. Every move the store makes keeps the messages in step: an answered or closed card settles its messages (buttons gone, a mark and the answer added), and a card changed while open shows its new revision. So the first answer wins across surfaces. Where each card went is kept in `ui_card_deliveries` in `1p.db` for 30 days and left out of backups. See [Channels and communication](channels.md) for the operator channel machinery this builds on.

Any other channel (WhatsApp, email, Slack, Discord and the rest) gets no card: `ui_show` answers `ui_unsupported_channel`, telling the agent to ask in words and, for a form or a secret, to ask the person to answer in Player One. The web chat draws every card as usual.

## Security

Cards carry model output into the operator's admin UI, so each layer refuses rather than trusts. The hostile cases are pinned by `a2ui-chat-catalogue.hostile.test.ts`, `media.test.ts`, `accept.test.ts` and the vault field's tests.

- **The canon** refuses `javascript:`, `data:`, `vbscript:`, `file:`, `http:`, protocol-relative and bare addresses in a link, a Player One path that a browser would read as another site (a backslash, or a `//` anywhere in the path), a `tel:` that is not a phone number, a picture that is not https or is SVG, `openUrl` and every `functionCall` action, `regex` checks, any prop the component does not declare (`style`, `className`, `onClick`, `innerHTML` and the like), a reserved icon or action name, a binding path that is not a plain pointer (an empty segment, a trailing `/`, a `~` escape, a space: the canon, the runtime and the browser read such a path differently, so every path is read by the canon's `resolveBindingPath`, and parity tests pin the browser's engine to it), prototype keys anywhere, ids and names that carry prompt text or markers, and structure bombs: cycles, self-reference, deep chains, oversized lists and long strings. A `TextField` with `variant: "obscured"` is refused, because a secret typed there would reach the model.
- **The data model** may not seed `__vault`, holds plain JSON only and nests at most 32 deep; `ui_update` may not patch under `/__vault`.
- **Media** is held to `checkMediaSource`, above, before storage and again on read.
- **The acceptor** takes a press only from the operator's own chat connection, or the runtime's own dispatch of a checked channel press, for a card in that session, with a declared action, declared fields of the right type and size, declared options and declared context, on the current round and revision, while the card is open. The server composes the text, so the browser cannot choose what the agent reads.
- **Markers.** A `ui_response` marker typed by anyone, or arriving through any other door (a peer, a channel message, a harness), is never an answer. `neutraliseUiResponseMarkersForModel`, called where history becomes model context (`runtime/src/agents/pi-embedded-runner/google.ts`), escapes every marker on a user message that was not an accepted press, and the rebuild settles cards only from entries the operator's web chat wrote or from a drained mid-turn steer.
- **The vault field.** A `VaultField` must sit inside a `FormFlow`, its `value` may only bind `/__vault/<name>`, and a card has at most eight. The owner's chat receives a capture ticket per field from `ui.cards.get`; the browser stages the secret with it on the capture route, nothing reaches the vault until the press is accepted, and the agent's message carries only the vault reference. The full flow is on [Vault](vault.md#getting-a-secret-in), and the code is `runtime/src/ui-cards/vault-tickets.ts` and `vault-promote.ts`. A secret of several lines (a private key, a certificate, a credential file) is a `VaultField` in the long shape, because a one-line password input drops the line breaks of what is pasted into it: `variant: "longText"`, or no variant and the field's own `kind` one of `private-key`, `certificate` and `credential-bundle` (the canon's `vaultFieldTakesLongText`; `variant: "shortText"` keeps such a field on one line). A connection's setup form asks for it with `variant` on the secret field, as Google Workspace's OAuth client JSON does. A hosted A2A chat or a jailed agent's chat takes no secret at all (operator ruling, 2026-10-20; `runtime/src/ui-cards/secret-chats.ts`): a card there is worded by a stranger or an agent a stranger steers, so `ui.cards.get` issues no ticket and marks the card `secretsRefused`, the field draws no control and says secrets can't be entered in this chat, an optional one lets the card be answered without it, and a press carrying a vault key is refused (`vault_refused`, `secrets_refused`). That field takes the text by paste, by a drop or from a chosen file (UTF-8 text only, at most 256 KB), never draws it, shows only its lines, its characters and a PEM file's type ("PRIVATE KEY · 28 lines · 1,704 characters") with Clear, and hands it to the same capture byte for byte. Its view, `components/vault-block.tsx` with `secret-text.ts`, is a chunk of its own that VaultField loads the first time it draws one, outside the cards chunk's gate.
- **The formatted text field.** A `TextField` with `variant: "markdown"` is edited as formatted text: the app's own Markdown editor (Plate, `ui/src/components/MarkdownEditor.tsx`) with a toolbar of bold, italic, underline, strikethrough and the two lists. Markdown has no underline, so the editor writes it as `<u>text</u>`. Its value is Markdown, written, bound and answered as Markdown, so a recipe fills it as it fills a `longText`. The editor is about 1.7 MB before minification, so `components/RichTextField.tsx` is a chunk of its own that TextField loads the first time it draws one, showing a read-only textarea of the same text until then, outside the cards chunk's gate. The email draft's Message is one.
- **Channel presses** carry an index, never a value, and are checked against the card's delivery and allowed senders; a secret is never asked on a channel.

## Testing

| Suite | Where | What it covers |
|---|---|---|
| The canon | `runtime/src/canon/a2ui-chat-catalogue*.test.ts` | Every component, prop and cap, the hostile cases, the list caps, the one-owner sweep, and one file per later ruling |
| The cards runtime | `runtime/src/ui-cards/**/*.test.ts` | Store, build, acceptor, composer, watcher, rebuild, RPCs, media, recipes and the fill, saved recipes (`recipes/saved.test.ts`, `saved-recipes.wiring.test.ts`), channels, vault tickets and promotion |
| End to end | `runtime/src/ui-cards/*.e2e.gateway.test.ts`, `channels/channels.e2e.gateway.test.ts`, `recipes/fill.e2e.gateway.test.ts` | The round trip through the real gateway handler, store, validator and session manager, with only the model run stubbed |
| Tools, prompt and skills | `runtime/src/agents/tools/ui-show.test.ts`, `runtime/src/agents/prompt/ui-cards-section.test.ts`, `runtime/src/agents/skills/ui-cards-skill.*.test.ts`, `quiz-skill.test.ts` | The tool shapes and refusals, the section's bytes, the generated skill and its parity |
| The renderer | `ui/src/components/ui-cards/**/*.test.ts(x)`, `ui/src/test/eager-graph.test.ts` | Each component's behaviour and accessibility with Testing Library, the host, the chat mount, the chunk's place in the graph |
| The harness | `scripts/probes/ui-cards-fluency/*.test.mjs` | The fluency harness's prompts, tasks, grading and token hygiene |

The runtime's card suites, run from `runtime/` under the test-runner lock as the card lanes ran them:

```
scripts/lock.sh run test-runner "<who> cards" -- pnpm -C runtime exec vitest run --maxWorkers=2 src/canon src/ui-cards src/agents/tools/ui-show.test.ts src/agents/prompt/ui-cards-section.test.ts src/agents/skills/ui-cards-skill.generated.test.ts src/agents/skills/ui-cards-skill.parity.test.ts src/agents/skills/quiz-skill.test.ts
```

and the UI's with `npx vitest run --maxWorkers=2 src/components/ui-cards src/test/eager-graph.test.ts` from `ui/`. Type-check both first: vitest does not ([Testing](../develop/testing.md)).

**Byte pins.** Several things are pinned to the byte so a change cannot slip through: the Cards section and the `Recipes:` line (`ui-cards-section.test.ts`), the generated skill (`ui-cards-skill.generated.test.ts`), the marker's key order and a press without context composing as before (`accept.test.ts`, `compose.test.ts`), every recipe passing the canon and `ui_show`'s own build (`recipes.test.ts`), the fluency harness's recipe prompts against the nano layer, and the cards chunk against its 75 KB gate.

**Galleries and shooters.** Visual work is checked on gallery pages in `ui/dev-cards/`, outside the app's entry graph: `gallery-<lane>.html` with its `.tsx`, served by vite from `ui/` on a port of its own, and a `gallery-<lane>.shoot.mjs` that drives a keyring-free Chrome through Playwright to shoot and measure each section at a desktop and a phone width, light and dark, usually beside the approved demo (`private-repo/1p/plans/ui-cards/details/demo/easy-cards-v2.html`). Shots go under the gitignored `.local/cards-shots/<lane>/`. `vite.gallery.config.ts` builds one gallery in production mode when a motion has to be measured at the app's real cost.

**The fluency harness.** `scripts/probes/ui-cards-fluency/` asks real models to build cards and judges each reply the way Player One would: the official schemas for the bare A2UI set, `ui_show`'s own builder wired as boot wires it for the Player One sets, the fill first for the recipe and quiz sets, plus a fit verdict per task (the expected components, the picture layout, links, whole text). It reads the skill sections, the nano layer and the recipes from where they ship, so a teaching change shows up as a new prompt hash. It runs against mai's model passthrough only, read-only; `run.mjs --smoke` runs one task per set per model, and the full matrix is 249 cells. Its README has the flags, the costs and the exit codes.

**A live check on mai.** mai is the development instance the card build is deployed to and checked on; a check never deploys, and no other instance is touched. A live check drives real chats in mai's dedicated live-test project through a Playwright driver kept in the gitignored `.local/cards-shots/live-check/` (`lc.mjs`): it starts a new chat whose first message begins "Live check:", sends asks, waits for the reply, shoots each card at a width and theme, presses and types, records frame traces and reads the card records through the page's own gateway client. It answers any approval card No and never Always, and writes only inside the repository. Each group of checks is run by its own agent with the driver, a second agent re-reads every group's evidence as a skeptic, and the results go into `private-repo/1p/plans/ui-cards/<date>.md` with a pass, fail or unproven verdict per check.

## Where to change what

| To | Change | Then |
|---|---|---|
| Add a component | An entry in the canon's `COMPONENTS` (and `RECORD_FIELDS` for a list of records), the `ComponentName` union in the `.d.mts`; a view at `ui/src/components/ui-cards/components/<Name>.tsx` registered in `registry-a.ts` or `registry-b.ts`; its reading in `runtime/src/ui-cards/channels/projection.ts` | `pnpm ui-cards:skill:gen`; a gallery and shots against the demo; the canon, registry, skill and projection tests; the chunk gate |
| Add a recipe | `runtime/assets/ui-cards/recipes/<name>.json`, its `name` equal to the file name; its place in `RECIPE_SHAPE_GROUPS`, or a `skill` when a skill owns it | The byte pins in `ui-cards-section.test.ts`; `recipes.test.ts`; a recipe task for the fluency harness. Renaming one goes through `renames.json` and a migration |
| Change the prompt section | `UI_CARDS_NANO`, `UI_CARDS_LAYOUT_LINE` or `UI_CARDS_NANO_SANDBOXED` in `runtime/src/agents/prompt/ui-cards-section.ts` | Its byte pins; the layout paragraphs also in `ui-cards-skill.prose.md.tmpl` and `ui-cards-skill.parity.test.ts`; the fluency harness's prompt hashes move |
| Change a cap | `LIMITS`, a prop's `max` or a constant such as `CHART_MAX_POINTS` in the canon, with the literal types in the `.d.mts` | `pnpm ui-cards:skill:gen`, since the skill states the limits; the canon tests. The per-card media cap follows `maxListItems` |
| Change what a press may carry | `accept.ts` and `compose.ts` | The S5 seam in `private-repo/1p/plans/ui-cards/details/build-seams.md` is locked: agree the change first |

## Known gaps

- Telegram is the only channel cards are projected to; WhatsApp and email get nothing yet.
- `chatPending` and `notes` on the record are reserved and unused.
- A saved recipe cannot be deleted, and there is no screen for a project's saved recipes yet; saving over a name is the only change.

## History

The design, its rulings and the build are in `private-repo/1p/plans/ui-cards/`: `README.md` indexes it, `DECISIONS.md` holds every operator ruling in order with its reasoning, `DESIGN.md` the stage-1 design, `BUILD.md` the locked seams S1 to S10 and their amendments, `IMPORTANT.md` the short list of facts that changed the design, `AGENT-TEACHING.md`, `MOTION-AND-SURFACES.md`, `MEDIA.md`, `CHANNELS.md` and `MODEL-FLUENCY.md` the parts their names say, and `lanes/` one file per build lane with what landed and what was learnt. Where a planning file and the code disagree, the code is right.

## Related

- [Vault](vault.md), for the secret field's capture and promotion
- [Channels and communication](channels.md), for the operator channel the Telegram projection builds on
- [Sandboxed agents](sandbox.md), for the jail floor that carries `ui_show`
- [The canon](../runtime/canon.md), [Prompt assembly](../runtime/prompt-assembly.md), [Skills mechanism](../runtime/skills.md) and [Tools and tool policy](../runtime/tools.md)
- [Tools and toolsets](../reference/tools.md), for the two tools' rows
- [Web UI architecture](../ui/README.md)
