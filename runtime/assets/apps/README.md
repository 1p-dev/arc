# Arc's own apps

Each folder here is one Arc app that ships with Arc, read only: an `index.html`, an `app.json` manifest, and any other files the app loads by relative path. The folder's name is the app's `name` (a lowercase slug, at most 40 characters).

An operator or agent changes one by copying it into a project (`apps.copy`, or the `apps` tool's `copy`). Apps here are Arc's own. A copy in a project is that project's app.

An open app reaches the gateway as the person who opened it, through a short-lived credential of its own, with read and write and nothing that answers a consent. It has no list of methods it may call: every method declares its project scope in the runtime's method registry, instance-wide methods refuse an app, and each call is held to the project its host page stamps on it (`runtime/src/gateway/method-project-scope.ts`, `runtime/src/apps/permissions/project-fence.ts`).

`sdk.js` is not an app: it is the Player One SDK the runtime serves into every app's page as `__sdk.js`, after the `player-one-app-instance` meta. It is a plain script with no build step. An app calls `PlayerOne.connect()` and then `request`, `on`, `onStatus` and `openChat` (asking the page to open a chat, which it does only for one in the person's own chat list), over a port the hosting page relays to the app's own gateway connection; the frame protocol is described at the top of the file, and the web UI's `ui/src/components/apps/app-frame-protocol.ts` holds the same names (a test runs the SDK against them). The page's context, the same Arc's own pages have (the project the person works in, the agent and chat the page is on, the signed-in person, the theme and the language), is read with `PlayerOne.context()` and heard with `PlayerOne.onContextChange(fn)`; the host stamps the current project on every request the app makes, so an app never passes it and cannot change it. Types are in `sdk.d.ts`, beside `sdk.js` in this folder (it is not served into the frame).

`org-chart.js` and `org-chart.css` are not an app either: they are the web UI's org chart (with its drag and wheel zoom) built for apps to load, served into an app's page as `__ui/org-chart.js` and `__ui/org-chart.css`. An app draws it with `PlayerOneUI.orgChart(element, { nodes })`. They are built output: change `ui/src/components/org-chart/` or `ui/src/apps-ui/`, then run `npm run build:apps-ui` in `ui/` (`ui/src/apps-ui/apps-ui-bundle.test.ts` fails when they are stale).

Apps here:

- `arc-live`: one arc as it runs, across Organization, Activity, Tasks and Decisions: its division diagram, its divisions as lanes over the last 30 minutes above the project-scoped Activity feed, Running now and Blocked and on hold above the arc's Tasks list, and Decisions as a record of what was decided. What waits on the operator lives in the Inbox (Activity's waiting lines open an entry there through `open("inbox", id)`). It reads `arc.tree`, `arc.waiting`, `arc.needs`, `arc.records.list` and `journal.query` and reads again on `arc.changed`. `tokens.css` copies the web UI's tokens, pinned by `ui/src/components/apps/arc-live-tokens.test.ts`; `ui/dev-cards/arc-live.shoot.mjs` shoots it over a sample arc, under the runtime's own CSP.

The manifest, the registry and how an app is served are described in `docs/technical/subsystems/apps.md`.
