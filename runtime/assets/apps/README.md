# Arc's own apps

Each folder here is one Arc app that ships with Arc, read only: an `index.html`, an `app.json` manifest, and any other files the app loads by relative path. The folder's name is the app's `name` (a lowercase slug, at most 40 characters).

An operator or agent changes one by copying it into a project (`apps.copy`, or the `apps` tool's `copy`). Apps here are Arc's own. A copy in a project is that project's app.

An open app reaches the gateway as the person who opened it, through a short-lived credential of its own, with read and write and nothing that answers a consent.

`sdk.js` is not an app: it is the Player One SDK the runtime serves into every app's page as `__sdk.js`, after the `player-one-app-instance` meta. It is a plain script with no build step. An app calls `PlayerOne.connect()` and then `request`, `on` and `onStatus`, over a port the hosting page relays to the app's own gateway connection; the frame protocol is described at the top of the file, and the web UI's `ui/src/components/apps/app-frame-protocol.ts` holds the same names (a test runs the SDK against them).

`org-chart.js` and `org-chart.css` are not an app either: they are the web UI's org chart (with its drag and wheel zoom) built for apps to load, served into an app's page as `__ui/org-chart.js` and `__ui/org-chart.css`. An app draws it with `PlayerOneUI.orgChart(element, { nodes })`. They are built output: change `ui/src/components/org-chart/` or `ui/src/apps-ui/`, then run `npm run build:apps-ui` in `ui/` (`ui/src/apps-ui/apps-ui-bundle.test.ts` fails when they are stale).

Apps here:

- `arc-live`: one arc as it runs (Pulse): its divisions as lanes over the last 30 minutes, a mark per journal entry and a thread per task, the questions agents asked the operator (Needs you), what runs, and the journal. Needs you lists only the operator's own questions from `arc.needs` (the operator inbox, oldest first), each with the asker's context line and choices, and points to the bell, where it is answered; the page has no answer buttons yet, though the gateway lets this installation's apps answer (`operator.respondToRequest`), recording each answer as from the app. A journal wait stays work status (`arc.waiting`): a count on its lane and a mark on the lane, never a card. It reads `arc.tree`, `arc.waiting`, `arc.needs` and `journal.query` (the whole tree, with `history` and `runtime`) and reads again on `arc.changed` (a question asked, answered, cancelled or timed out arrives as a change of the asking chat's session). When the questions cannot be read the card says so and never shows all clear. `tokens.css` copies the web UI's tokens, pinned by `ui/src/components/apps/arc-live-tokens.test.ts`; `ui/dev-cards/arc-live.shoot.mjs` shoots it over a sample arc, under the runtime's own CSP.

The manifest, the registry and how an app is served are described in `docs/technical/subsystems/apps.md`.
