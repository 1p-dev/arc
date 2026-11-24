# Arc's own apps

Each folder here is one Arc app that ships with Arc, read only: an `index.html`, an `app.json` manifest, and any other files the app loads by relative path. The folder's name is the app's `name` (a lowercase slug, at most 40 characters).

An operator or agent changes one by copying it into a project (`apps.copy`, or the `apps` tool's `copy`). Apps here are Arc's own. A copy in a project is that project's app.

An open app reaches the gateway as the person who opened it, through a short-lived credential of its own, with read and write and nothing that answers a consent. It has no list of methods it may call: every method declares its project scope in the runtime's method registry, instance-wide methods refuse an app, and each call is held to the project its host page stamps on it (`runtime/src/gateway/method-project-scope.ts`, `runtime/src/apps/permissions/project-fence.ts`).

`sdk.js` is not an app: it is the Player One SDK the runtime serves into every app's page as `__sdk.js`, after the `player-one-app-instance` meta. It is a plain script with no build step. An app calls `PlayerOne.connect()` and then `request`, `on`, `onStatus` and `openChat` (asking the page to open a chat, which it does only for one in the person's own chat list), over a port the hosting page relays to the app's own gateway connection; the frame protocol is described at the top of the file, and the web UI's `ui/src/components/apps/app-frame-protocol.ts` holds the same names (a test runs the SDK against them).

Apps here:

- `arc-live`: one arc as it runs (Pulse), the Now tab of a row of the arc's pages (the others say "Coming soon"): its divisions as lanes over the last 30 minutes, a mark per journal entry and a thread per task, what waits on the operator, what runs, and the journal; Needs you and the marks open their chat with `openChat`. It reads `arc.tree`, `arc.waiting` and `journal.query` (the whole tree, with `history` and `runtime`) and reads again on `arc.changed`. `tokens.css` copies the web UI's tokens, pinned by `ui/src/components/apps/arc-live-tokens.test.ts`; `ui/dev-cards/arc-live.shoot.mjs` shoots it over a sample arc, under the runtime's own CSP. It ships its own Inter (`inter-latin.woff2`, the latin subset, under the SIL Open Font License in `inter-OFL.txt`), since the frame cannot load the UI's copy from Google Fonts.

The manifest, the registry and how an app is served are described in `docs/technical/subsystems/apps.md`.
