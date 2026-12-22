> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# cards-channels: UI cards projected to Telegram and answered from its buttons (2026-10-08)

Lane `cards-channels` of the UI cards build, slice 6 (an internal plan, status section of 2026-10-08; CHANNELS.md; DECISIONS 40), on `lane/cards-channels` from `sdui-stage1` at `bdd3db1a8`. Commits `f023f0412` (the `crd` value, the projection, the delivery rows and their migration), `1a3a5416d` (the projection on `ui_show`, the press through the `agent` door, the settle, the registrar's wiring), `09539ec50` (the skill lines). Not deployed, not verified live.

## What exists now

- `ui_show` in a Telegram turn (the turn's own `messageChannel`, not the session's birthplace) is no longer refused when the account draws buttons: the card is stored with `allowedSenders` (`operator`, and in a direct chat `telegram:<peer id>`; a group gets the operator only), the same list is written to the tool result's `details.channel` so a rebuild keeps it, and the card is sent as one message recorded in `ui_card_deliveries` (1p.db, migration `2026-10-08-ui-card-deliveries`, census `leave`). Every other channel still answers `ui_unsupported_channel`.
- The projection (`runtime/src/ui-cards/channels/projection.ts`, pure): a single-select choice becomes one button per option, a confirm one button per final action (a pre-filled message answered as written), a display card text only, and a secret, a form, a multiple choice or an empty field the text plus a pointer to the web card (`🔐` or `✍️`, then `PLAYER_ONE_PUBLIC_URL` + `/chat/<key>`, or `→ Player One`). Button values are `crd:<uiId>:<revision>:<index>`, ASCII, at most 40 bytes against Telegram's 64. The index is mapped back to the card's own action and value by projecting the stored card again, never by trusting the button.
- A press: the `crd` core interactive handler on Telegram (beside `opr` and `exa`), and `claimCardChoiceInbound` in the operator channel's `inbound_claim` for channels whose presses arrive as an inbound (Teams). Checks in order: the card exists, the press came from a message (Telegram) or chat the card was delivered to, the presser is allowed, the revision matches, the card is open. Then the `agent` door, in-process, on a connection the runtime builds (`cardPressClient`: operator, write scope, `client.internal.uiCardChannelPress` naming the one card). `acceptUiResponseAtDoor` treats that mark like the operator's chat UI for that card only. The reply goes back to the chat as a Telegram turn (explicit `deliver`, `channel`, `to`). A non-operator presser is declared `external_user`, so the turn never inherits the session's owner stamp.
- Kept in step: the channels runtime listens to every store move (`onUiCardsChanged`). Answered or closed settles each message once (`ui_card_deliveries.settled` is the one-writer flag), with `✅ <label>` (the label noted at acceptance from whichever door) or `⌛`; open at a new revision, or open again after a settle (a dropped turn's `release()`), edits the message with buttons at the card's revision. A press notice is `✅ <label>`, `⏳`, `⌛` or `⛔`, symbols so they read in every language.
- The `agent` door now stamps a press's key as the user row's `clientMessageId` for every press (`chatUiClient || uiPress`), not only the chat UI's; the append watcher answers a card by that key.

## Gotchas that cost time

- The canon (`validateCardStructure`) compiles a Button's `label` shorthand into a `child` Text component (`<id>__label`) before storage. Anything reading a stored card's button labels must follow `child`; reading `label` works against template files and fails live (the labels came out as action names). Normalise test cards through `validateCardStructure` as the builder does.
- `channels/operator/setup.ts` is evaluated in the plugin loader's own module graph (plugin/index.ts calls it through the `player-one/plugin-sdk/player-one-operator-channel` seam). A handler registered there must not import the cards runtime for state: `getUiCardsRuntime()` is a module-level variable and is null in the second graph. The press goes through a function on `globalThis` (`Symbol.for("player-one.ui-cards.channel-press")`) that the core install fills; the gateway host is on `Symbol.for("player-one.ui-cards.channel-host")`.
- `dispatchPluginInteractiveHandler` dedupes Telegram callback ids process-wide for five minutes (`callbackDedupe`); `clearCoreInteractiveHandlersForTests` does not clear it. Tests must use a fresh callback id per press or the second press is silently a duplicate.
- `chat.send` inherits a channel delivery route only for channel-scoped session keys; a Telegram DM collapsed into `agent:main:main` would answer on the web. The `agent` door takes an explicit route, which is why a channel press uses it (cost: a press made mid-run queues behind the run instead of steering).
- oxlint's `no-misused-spread` refuses `[...text]`; use `truncateUtf16Safe` (`runtime/src/utils.ts`), which also measures in UTF-16 units as Telegram counts a message.
- Two shell commands of the form `cat > file;` with no heredoc hung waiting on stdin, and a `pkill`-style loop whose pattern matched its own command line killed the shell running it (the AGENTS.md process-hygiene rule, met in practice). Write files with heredocs or the Write tool, and never match a kill pattern that appears in your own command.

## Open

Slack and Discord (`crd` handlers with their press adapters, `CARD_PROJECTION_CHANNELS`, conversation naming, Slack's blocks surviving a text-only edit, Discord's components-v2 settle), Teams (no edit, so no settle; an Adaptive Card value under `playerOneButton`), WhatsApp and email (the numbered-list subset with one open card per chat, `chatPending` still unused), steering a mid-run channel press, the operator's owner authority for a press in a group whose session has no owner stamp, and a live check on dev-host with a real bot. Details and owners in the lane's status section.

## Current retrieval

- an internal note
- an internal note
