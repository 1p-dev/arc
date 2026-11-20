# Arc apps

An Arc app is a small web app: a folder holding an `index.html` and an `app.json` manifest. The operator places it as a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, or a **Window**: the app on its own URL in a separate browser window the operator can drag to any screen, staying live there (Frank, 20 Nov 2026). Serving that URL and the bridge outside the chat page are part 2. "Arc app" keeps these apart from hosting's managed apps (`host-app`, see [hosting](hosting.md)).

This page covers part 1 of panels phase 4: the registry, the manifest, the allow-list, placements, the `apps.*` methods and the `apps` tool. Serving an app in a sandboxed frame and its bridge (part 2), and the pages that show apps (part 3), build on the contract at the end. Code: `runtime/src/apps/`. The agent's guide is the `ui-apps` skill.

## The two roots

| Source | Folder | Writable |
|---|---|---|
| `arc` | `resolvePlayerOneBundledContentDir("apps")`, shipped from `runtime/assets/apps/` | No |
| `project` | `apps/` in the project's default workspace (`projects.default_workspace_id`, then the workspace's `localPath`) | Yes |

A project without a default workspace has no apps, and `add` refuses with `no_project_workspace`. A ref is `{ source: "arc", name }` or `{ source: "project", projectId, name }`, keyed `arc/<name>` or `project/<projectId>/<name>`, so a project app may share an Arc app's name.

A name never becomes a path by itself (`folders.ts`). It must match `^[a-z][a-z0-9-]{0,39}$`, and is then looked up among the entries the root lists. The root and the app folder must each be a real directory, not a link, and the folder must sit inside the root once both are resolved. `app.json` is read through the safe reader (`readSafeExistingFileAsync`) with a 16 KB cap; it and `index.html` must be regular files with a single link.

## The manifest

`app.json` fields: `name` (equal to the folder's name), `title` (80 characters), `description` (one line, 280), `places` (a non-empty set of `page`, `panel`, `tile`, `window`), `methods` (each on the allow-list; may be empty), and optional `version` (32) and `icon` (a name from the chat catalogue's `ICONS`, never a path). An unknown key is refused with the nearest field as a hint. A method later dropped from the allow-list makes the app read as invalid; it is never trimmed silently. The checker is hand-written, as bundled recipes' is, because its answer is a list of readable problems.

## The allow-list

`app-methods.ts` is the one list of methods an app may ask for:

| Method | Access |
|---|---|
| `session_team.tree` | read |
| `journal.query` | read |
| `sessions.send` | write |

Each entry's access must equal its method's scope in `method-scopes.ts`; `app-methods.test.ts` pins that, and that the only write is `sessions.send`. `sessions.steer` interrupts a run and is never listed. Listing a method grants nothing: every app, Arc's own included, starts with no access and asks the operator once (part 2). The registry's `trust` (`arc` or `project`) says where an app came from and is never a grant.

## The registry

`listApps({ projectIds })` answers Arc's apps, then each asked project's, sorted by name. Each row is `{ ref, key, ok: true, manifest, trust }` or `{ ref, key, ok: false, problems }`. A missing or oversized `app.json`, a missing `index.html`, a manifest that fails, a link or an unreadable folder affects only its own row. Dot folders (a write in progress) are skipped. Nothing is cached.

## Writes

- `add { projectId, name, files }`: at most 30 files and 1 MB. Paths are relative with forward slashes; absolute paths, `..`, `.`, empty segments, backslashes and NUL are refused raw and after percent-decoding (up to three times), and so is anything `namesSecretBearingFile` names. `app.json` must parse for that name and `index.html` must be present. Files are written into a dot folder beside the target, then renamed into place; a taken name (or anything planted there) is refused, so a repeated call never overwrites.
- `copy { from, projectId, name? }`: copies an Arc or project app into the project, `<name>-copy` by default, rewriting `name` in the copy's manifest. An app holding a link is refused.
- `remove { ref, confirm }`: project apps only. Without `confirm: true` it answers the file count, bytes and the places the app would leave. With it the folder is deleted: there is no workspace trash to move it to. The app also leaves every place.

## Placements

The operator's own layout, so it lives in `ui.prefs` under `apps.placements`, the store `panels.side` and the chat folders use: it follows them to every browser and the backup already carries the `ui_preferences` table. Shape: `{ v: 1, page: AppRef[], panel: AppRef[], tile: AppRef[], window: AppRef[] }`, one list per entry of `APP_PLACES`, each ordered, without repeats and at most 20 long. A value stored before a place existed reads that place as empty, so adding a place needs no migration. Per operator, not per project.

`placements.ts` is the one writer, through `updateUiPref`; `ui.prefs.set` refuses the key. `place` refuses a place the manifest does not list, takes an optional `position` and an optional `replaces` (swap an app in where another stood: the version swap). A stored value that does not parse reads as nothing placed. A ref to an app that has gone is kept and answered `missing: true`, so restoring a project brings the line back.

## Gateway methods

| Method | Scope | Answer |
|---|---|---|
| `apps.list { projectIds? }` | read | `{ apps }` |
| `apps.get { ref }` | read | `{ ok, app }` |
| `apps.placements` | read | `{ placements }`, each entry `{ ref, key, title, missing, problems? }` |
| `apps.add { projectId, name, files }` | write | `{ ok, ref }` |
| `apps.copy { from, projectId, name? }` | write | `{ ok, ref }` |
| `apps.remove { ref, confirm? }` | write | `{ ok, removed, plan, places }` |
| `apps.place { ref, place, position?, replaces? }` | write | `{ ok, placements }` |
| `apps.unplace { ref, place? }` | write | `{ ok, placements }` |

A refusal is an answer, `{ ok: false, code, message }`; only malformed parameters are a request error. Every write that changes something emits `apps.changed { rev }` to every operator connection that may read (`gateway/server/apps-events.ts`); pages then read `apps.list` or `apps.placements` again.

## The `apps` tool

The same actions through the same service (`agents/tools/apps-tool.ts`). The project is always the chat's, never an argument. `add`, `copy` and `remove` need `manage` on the project's default workspace. `place` and `unplace` run only on the operator's own turns (`readInsideTurnRefusal`, as the `panels` tool's `side` does), refusing a sandboxed session, a remote peer and an outside-origin turn. There is no grant action: consent is the operator's. The tool is in `TOOLS_UI_PANEL` but not `WEB_INTERFACE_TOOLS`, so a coding agent keeps it to write an app and read why it fails.

## What part 2 relies on

- `getApp(ref)` answers `{ manifest, trust }` or the problems; `resolveAppDir(ref)` answers the checked real root an app is served from, and nothing outside it.
- App URLs (part 3): `/apps/arc/:name` and `/apps/project/:projectId/:name`.
