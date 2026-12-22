> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards spike: @a2ui/web_core 0.12.0 passes every gate behind one adapter (2026-10-07)

Lane `cards-spike` of the UI cards build (an internal plan, status section of 2026-10-07) measured the six gates against a build and returned the verdict engine, not fallback. The numbers, commands and tables are in the lane file; this note is what a future agent needs before touching the engine, the binding or the gates.

## The rules that came out of it

- Import `@a2ui/web_core` only in `ui/src/components/ui-cards/host/engine.ts`, and only from `./catalog`, `./processing`, `./resolution`, `./reactivity` and `./state`. These carry zod, zod-to-json-schema and @preact/signals-core and nothing else. `./v0_9`, `./v0_9/basic_catalog` and `./v0_9/universal` pull Lit, `@lit/context`, `validate-color` and an `unsafeHTML` directive; never import them. `host/eager-graph.test.ts` fails on any other importer in `ui/src`.
- The v0.9.1 wire shape of a component is flat: `{ id, component: "Text", text: "..." }`. The nested `{ component: { Text: {...} } }` form is v0.8. The canon lane's CardSpec in BUILD.md S1 was written with the nested shape and needs the flat one (or a conversion at the UI edge).
- The engine recognises a prop's kind by the `REF:common_types.json#/$defs/<Name>` marker in its zod description. The adapter's `prop.*` helpers carry the same markers the official v0.9 catalogue uses, which is why the binder, the child-reference map, the generated catalogue schema and `Catalog.fromSchema` agree. A prop that must be bound and never literal has no engine def: write it as `DynamicValue` and let the canon refuse the literal.
- With no validation config the processor admits an unknown component type and the resolver reports `UNKNOWN_COMPONENT_TYPE` through `surface.onError`; the binding draws a diagnostic node. `STRICT_VALIDATION` refuses the message instead.
- The chunk is 49.8 KB gzip of the 55 KB gate. About a fifth is the v0.8 and v1.0 adapters and standard defs that the processor's default factory and the schema generator pull in, and 11.5 % is zod-to-json-schema, which only `catalogSchema` needs. If the 75 KB with-views budget tightens, replace `MessageProcessor` with a small applier over `SurfaceModel` (drops processing, rpc and the other versions) before touching the views.

## How the gates were measured, so they can be re-run

- Build under the lock, then `node ui/src/components/ui-cards/spike/gates/measure-chunk.mjs ui/dist` for gates 1 and 2. The Lit grep uses Lit's version-registry globals (`litHtmlVersions` and friends), which survive minification where package names do not, with a positive control on the installed `lit-html`.
- No runtime runs in a lane worktree on this box. `node --experimental-strip-types ui/src/components/ui-cards/spike/gates/serve-dist.mjs 4318 ui/dist` serves the build with the runtime's exact headers by importing `runtime/src/gateway/control-ui-csp.ts` directly (Node 22.19 strips the types). The app's connection gates hold every route until a gateway answers, so the surface renders through `/cards-spike.html`, the real `index.html` plus a `#spike` mount and a boot module that imports the built chunk; the app shell still mounts in `#root` under the same CSP and is hidden by one style rule.
- `node ui/src/components/ui-cards/spike/gates/csp-and-screenshot.mjs http://127.0.0.1:4318 <outDir>` drives the operator's Chrome through `playwright-core` with `--password-store=basic --no-first-run --disable-gpu --use-mock-keychain` (the flags that keep it off the desktop keyring), collects `securitypolicyviolation` events through an init script (CDP-injected, so the CSP does not govern it), clicks, types and screenshots at 320 by 640.
- Stop the server by port (`fuser -k 4318/tcp`), never with a `pkill -f` whose pattern appears in its own command line.

## Installing in a lane worktree

`ui/node_modules` in a lane worktree is a symlink to the main checkout. Remove the symlink in the worktree first (`test -L ui/node_modules && rm ui/node_modules`), then under the test-runner lock run `npm --prefix ui install --save-exact --package-lock-only <pkg>@<version>` to pin and update the lock without touching anything, then `npm --prefix ui ci`. With a warm npm cache the full `ci` took 15 s for 856 packages. `npm ci` straight after editing `package.json` by hand fails on a lock that is out of sync, which is why the lock-only install comes first.

## Gate 6 and the send hook

`useChatSync.sendMessage` sends `{ message, agentId, sessionKey, idempotencyKey }` through `gateway.request("agent", ...)` and has no door for a card's envelope. The 11-insertion change (type-only import, an optional `uiResponse` on `PendingSend`, `StoredPendingSend` and `SendMessageOptions`, the outbox round trip, `sendMessage`, and the spread into the `agent` request) was applied temporarily in the lane worktree, proved with a one-case wiring test and reverted; the diff is spelled out in the lane file for the coordinator. The three `chat.send` steer sites are the mirror for mid-run answers.

## Current retrieval

- an internal note
