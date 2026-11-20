# Arc's own apps

Each folder here is one Arc app that ships with Arc, read only: an `index.html`, an `app.json` manifest, and any other files the app loads by relative path. The folder's name is the app's `name` (a lowercase slug, at most 40 characters).

An operator or agent changes one by copying it into a project (`apps.copy`, or the `apps` tool's `copy`). Apps here are Arc's own and are trusted: they never ask. A copy in a project is that project's app, and asks the operator once before it has any access, as every project app does.

The manifest, the methods an app may ask for and the registry are described in `docs/technical/subsystems/apps.md`. No app ships here yet.
