> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# cards-renderer: the surface, the chat mount on ui_show, the answer send (2026-10-07 to 2026-10-08)

Lane `cards-renderer` of the UI cards build (an internal plan, status section of 2026-10-08). What a future agent must know to work in `ui/src/components/ui-cards/` and the chat mount.

## How the pieces fit

- `host/engine.ts` is the only importer of `@a2ui/web_core`; `host/canon.ts` is the only importer of the canon catalogue (`@canon/a2ui-chat-catalogue.mjs`, an alias onto `runtime/src/canon/` beside `@flowdown` in `ui/vite.config.ts`, `ui/vitest.config.ts` and `ui/tsconfig.app.json`). `host/eager-graph.test.ts` pins both.
- `host/registry.ts` builds the engine's catalogue from the canon's `COMPONENTS` (all thirty) and joins the React components under `components/` (S8, `components/contract.ts`). `VIEW_COMPONENTS` is the import slot for `registry-a` and `registry-b`.
- `UiSurface.tsx` is pure: a `CardRecord` in, `onAction({ name, context })` out, one engine per `uiId@revision`, read-only by default. `host/binding.tsx` draws S8 components over the engine's node layer.
- `chat/UiCardEntry.tsx` is the chat mount, registered as the `ui-card` segment in `AssistantMessage.tsx` next to `user_prompt`. It lazy-imports `host/cards-chunk.ts` (the chunk Vite names `cards-chunk-<hash>.js`).
- The answer travels through `useChatSync.sendMessage(text, undefined, undefined, text, { uiResponse })`: the hook carries the envelope through the outbox into the `agent` request and the three `chat.send` sites, and reports the outcome by the envelope's idempotency key through `chat/pressOutcomes.ts`.

## Rules that bit

- The engine validates every component's props against the generated schema when it processes a message, and refuses the whole surface on an unknown or missing prop. The generated schema is therefore lenient on purpose (every prop optional, `passthrough`): it says how to bind, the canon's validator says what is allowed, before storage. Do not make the schema strict to "catch drift"; it refuses stored cards.
- A bad literal enum value (an icon outside `ICONS`) is refused by the engine itself; the draw-time guards in `binding.tsx` (`sanitise`) exist for bound values, which no validator can see: `Link.href` through `isAllowedLinkHref`, `Image.url` and `AudioPlayer.url` through `isAllowedMediaUrl`, any enum through its list.
- The engine's data model writes typing into the object `updateDataModel` was given. `cardMessages` clones `card.data`; without that, a rebuild from the same record carried the typed value and the page cache's record changed under every mount.
- The canon's one-owner sweep (`runtime/src/canon/a2ui-chat-catalogue.one-owner.test.ts`) bans the literal `"v0.9.1"`, restated limits and a restated component list anywhere under `ui/src` outside tests. Import `A2UI_VERSION` and friends from `host/canon.ts`.
- `ui/` compiles with `strict: false`: `if (!outcome.ok)` does not narrow `{ ok: true } | { ok: false; reason }`; write `=== false`.
- The secret scan flags `captureSecret={host.captureSecret}`; `/* secret-scan-ok */` inline clears it.
- Every mount of the same `uiId` shares one record entry (`chat/cardRecords.ts`); tests that mount the same card twice with different records must call `resetCardRecordsForTest()` between them.

## When the mount reads the card, and when it does not

`ui.cards.get { uiId, sessionKey }` is read once per card per page load, and again only when (a) the thread gains a user row about the card (`chat/transcript.ts`: `metadata.custom.uiResponse.uiId` when the converter carries it, else the `<!-- ui_response:<uiId> ` marker), or (b) the mount's own press is accepted or refused. A streaming reply, a new entry elsewhere, a turn ending and a parent re-render change nothing (DECISIONS 41). Consequence: a `ui_update` by the agent is not seen until a row about the card arrives; a push event from the doors lane would close that.

## The entrance

`chat/arrival.ts` decides once at first render: a reply whose `createdAt` is later than the moment the chat chunk was evaluated is new to the person and `chat/CardEntrance.tsx` moves it in (opacity 0 to 1, 8 px rise, 240 ms, `[0.22, 1, 0.36, 1]`, a `motion.div` on transform and opacity only); a reply from history, or any card under reduced motion, is a plain `div` with no motion props. Measured on the built UI: 53 ms after mount opacity 0.028 and 7.4 px, 187 ms opacity 0.977 and 0.18 px, 441 ms at rest.

## Running the gates

Build under the lock (`scripts/lock.sh run --for 10 test-runner "cards-renderer vite build" -- bash -c 'cd ui && npx vite build'`), then `node ui/src/components/ui-cards/host/gates/measure-chunk.mjs ui/dist 55` (gates 1 and 2; pass 75 as the limit once every view is in), then serve the build with the runtime's headers (`node --experimental-strip-types ui/src/components/ui-cards/host/gates/serve-dist.mjs 4318 ui/dist`) and, from `ui/` so `playwright-core` resolves, `node src/components/ui-cards/host/gates/csp-and-screenshot.mjs http://127.0.0.1:4318 <outDir>` (gates 3 and 4 and the entrance frames). Chrome is `<chrome-path>` with `--password-store=basic --no-first-run --disable-gpu --use-mock-keychain`. Look at the PNGs. Do not background the whole `&&` chain when starting the server: the variables set in it never reach the foreground shell.

## Numbers at the end of the lane

Chunk `cards-chunk-D0r8gcp6.js`: 195,965 B raw, 54,380 B gzip (limit 56,320), 44,873 B brotli, with the five placeholders and no real view. About 20 KB of the 75 KB with-views budget remains for 25 views and the styles; the spike's levers stand.

## Current retrieval

- an internal note
- an internal note
- [UI cards: thread and mount stability](../../../concepts/projects/ui-cards-thread-and-mount-stability.md)
- an internal note
