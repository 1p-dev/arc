# Arc's own apps

Each folder here is one Arc app that ships with Arc, read only: an `index.html`, an `app.json` manifest, and any other files the app loads by relative path. The folder's name is the app's `name` (a lowercase slug, at most 40 characters).

An operator or agent changes one by copying it into a project (`apps.copy`, or the `apps` tool's `copy`). Apps here are Arc's own. A copy in a project is that project's app.

An open app reaches the gateway as the person who opened it, through a short-lived credential of its own, with read and write and nothing that answers a consent. `sdk.js` here is the script every served app page loads (`__sdk.js`). The manifest, the registry and how an app is served are described in `docs/technical/subsystems/apps.md`.
