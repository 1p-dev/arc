# Arc apps

An Arc app is a small web app: a folder holding an `index.html` and an `app.json` manifest. The operator places it as a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, or a **Window**: the app on its own URL in a separate browser window the operator can drag to any screen, staying live there (Frank, 20 Nov 2026). Serving that URL and the bridge outside the chat page are part 2. "Arc app" keeps these apart from hosting's managed apps (`host-app`, see [hosting](hosting.md)).

This page covers part 1 of panels phase 4: the registry, the manifest, the allow-list, placements, the `apps.*` methods and the `apps` tool. Serving an app in a sandboxed frame and its bridge (part 2), and the pages that show apps (part 3), build on the contract at the end. Code: `runtime/src/apps/`. The agent's guide is the `ui-apps` skill.

## The two roots

| Source | Folder | Writable |
|---|---|---|
| `arc` | `resolvePlayerOneBundledContentDir("apps")`, shipped from `runtime/assets/apps/` | No |
| `project` | `apps/` in the project's default workspace (`projects.default_workspace_id`, then the workspace's `localPath`) | Yes |

A project without a default workspace has no apps, and `add` refuses with `no_project_workspace`. A ref is `{ source: "arc", name }` or `{ source: "project", projectId, name }`, keyed `arc/<name>` or `project/<projectId>/<name>`, so a project app may share an Arc app's name.

A name never becomes a path by itself (`folders.ts`). It must match `^[a-z][a-z0-9-]{0,39}$`, and is then looked up among the entries the root lists. A workspace is agent-writable, so `apps/` or an app's folder can be swapped for a link right after any check. Every resolved folder therefore carries its boundary, the real folder nothing may leave (the workspace's real root, or Arc's real apps folder): the apps folder must really be `<boundary>/apps` and an app's folder `<boundary>/apps/<name>`, each a real directory and not a link, not merely somewhere inside a resolved root. `app.json` is read through the safe reader (`readSafeExistingFileAsync`) walking from the boundary, with a 16 KB cap; it and `index.html` must be regular files with a single link.

## The manifest

`app.json` fields: `name` (equal to the folder's name), `title` (80 characters), `description` (one line, 280), `places` (a non-empty set of `page`, `panel`, `tile`, `window`), `methods` (each on the allow-list; may be empty), and optional `version` (32) and `icon` (a name from the chat catalogue's `ICONS`, never a path). An unknown key is refused with the nearest field as a hint. A method later dropped from the allow-list makes the app read as invalid; it is never trimmed silently. The checker is hand-written, as bundled recipes' is, because its answer is a list of readable problems.

## The allow-list

`app-methods.ts` is the one list of methods an app may ask for:

| Method | Access |
|---|---|
| `session_team.tree` | read |
| `journal.query` | read |
| `sessions.send` | write |

Each entry's access must equal its method's scope in `method-scopes.ts`; `app-methods.test.ts` pins that, and that the only write is `sessions.send`. `sessions.steer` interrupts a run and is never listed. Arc's own apps (`trust: arc`, from `runtime/assets/apps/`) are trusted and never ask. A project's app (`trust: project`), a copy of one of Arc's included, starts with no access: listing a method grants nothing, and it asks the operator once (part 2). Operator ruling, 20 Nov 2026.

## The registry

`listApps({ projectIds })` answers Arc's apps, then each asked project's, sorted by name. Each row is `{ ref, key, ok: true, manifest, trust }` or `{ ref, key, ok: false, problems }`. A missing or oversized `app.json`, a missing `index.html`, a manifest that fails, a link or an unreadable folder affects only its own row. Dot folders (a write in progress) are skipped. Nothing is cached. The apps folder is listed through the folder held open and proven to be the checked one (`listAppsRoot` in `folders.ts`), so an `apps/` swapped for a link after its check lists nothing from where the link points.

## Writes

- `add { projectId, name, files }`: at most 30 files and 1 MB. Paths are relative with forward slashes; absolute paths, `..`, `.`, empty segments, backslashes and NUL are refused raw and after percent-decoding (up to three times), and so is anything `namesSecretBearingFile` names, and two names that differ only by case or Unicode normalization (`app-files.ts`). `app.json` must parse for that name and `index.html` must be present. Files are written into a dot folder beside the target, then renamed into place; a taken name (or anything planted there) is refused, so a repeated call never overwrites. Every step goes through a folder held open and proven to be the one meant (`app-folder-write.ts`, `pinContainedDirectorySync`): the workspace's root, its own `apps`, the staging folder and each folder made in it, and files are created exclusively. A swap after a folder is held changes nothing written; one before is refused (`unsafe_root` or `unsafe_folder`). A refused write's staging folder is removed through the held `apps` folder by `removePinnedTree` (`workspaces/pinned-tree.ts`) so links are never followed. A cleanup that is refused leaves the dot folder and logs `[apps] evt=app-staging-left`.
- `copy { from, projectId, name? }`: copies an Arc or project app into the project, `<name>-copy` by default, rewriting `name` in the copy's manifest. The source is read as bytes, so images and fonts copy unchanged (`app-tree-read.ts`). Each file is opened without following a link and proven inside the app's real folder after the open, so a folder swapped for a link mid-walk is refused; a link anywhere in the tree, a hard-linked file (one that could name `1p.json` or any file outside) and anything other than plain files and folders refuse the copy (`unsafe_folder`). A file's size is checked against the 1 MB budget before it is read, and the walk stops past 120 entries, 30 files or a 200-character path (`invalid_files`).
- `remove { ref, confirm }`: project apps only. Without `confirm: true` it answers the file count, bytes and the places the app would leave (counted up to 10,000 entries, through the held apps folder by `measurePinnedTree` (`workspaces/pinned-measure.ts`), so a link is counted as itself and a subfolder swapped for one counts nothing from where it points). With it the folder is deleted: there is no workspace trash to move it to. The workspace's protection lists are asked first, as every destructive workspace call asks them (`protected_path`), and the delete is the workspace layer's tree delete (`deleteWorkspaceTree`: no linked folder on the way, the folder's identity checked again at the commit, and every entry removed through the held folder that holds it by `removePinnedTree`, never following a link). A delete that fails there answers `unsafe_folder` with a `cause` code. The app also leaves every place. Each confirmed remove logs one line, `[apps] evt=app-removed` with the app's key and counts, or `evt=app-remove-refused` with the code (`apps-log.ts`).

## Placements

The operator's own layout, so it lives in `ui.prefs` under `apps.placements`, the store `panels.side` and the chat folders use: it follows them to every browser and the backup already carries the `ui_preferences` table. Shape: `{ v: 1, page: AppRef[], panel: AppRef[], tile: AppRef[], window: AppRef[] }`, one list per entry of `APP_PLACES`, each ordered, without repeats and at most 20 long. A value stored before a place existed reads that place as empty, so adding a place needs no migration. Per operator, not per project.

`placements.ts` is the one writer, through `updateUiPref`; `ui.prefs.set` refuses the key. `place` refuses a place the manifest does not list, takes an optional `position` and an optional `replaces` (swap an app in where another stood: the version swap). A stored value that does not parse reads as nothing placed. A ref to an app that has gone is kept and answered `missing: true`, so restoring a project brings the line back.

## Gateway methods

| Method | Scope | Answer |
|---|---|---|
| `apps.list { projectIds? }` | write | `{ apps }` |
| `apps.get { ref }` | write | `{ ok, app }` |
| `apps.placements` | write | `{ placements }`, each entry `{ ref, key, title, missing, problems? }` |
| `apps.add { projectId, name, files }` | write | `{ ok, ref }` |
| `apps.copy { from, projectId, name? }` | write | `{ ok, ref }` |
| `apps.remove { ref, confirm? }` | write | `{ ok, removed, plan, places }` |
| `apps.place { ref, place, position?, replaces? }` | write | `{ ok, placements }` |
| `apps.unplace { ref, place? }` | write | `{ ok, placements }` |

Every method is write-scoped. `apps.list`, `apps.get` and `apps.placements` read every project's workspace (a placement answers its app's title and problems from `app.json`), and a READ-only key must not read apps from a workspace (operator ruling, 20 Nov 2026), as `workspace.files.list` is write-scoped. A refusal is an answer, `{ ok: false, code, message }`; only malformed parameters are a request error. A method that throws is a fault: the caller gets `UNAVAILABLE` with a fixed sentence naming the method and a code, never the raw error (which can name host paths), and the log gets one `[apps] evt=apps-method-failed` line. Every write that changes something emits `apps.changed { rev }` to every operator connection with the write scope, the scope its read methods ask (`gateway/server/apps-events.ts`); a place or unplace that changes nothing emits nothing. Pages then read `apps.list` or `apps.placements` again. The event's name is `APPS_CHANGED_EVENT` in `apps/events.ts`.

## The `apps` tool

The same actions through the same service (`agents/tools/apps-tool.ts`). The project is always the chat's, never an argument. `add`, `copy` and `remove` need `manage` on the project's default workspace. `place` and `unplace` run only on the operator's own turns (`readInsideTurnRefusal`, as the `panels` tool's `side` does), refusing a sandboxed session, a remote peer and an outside-origin turn. There is no grant action: consent is the operator's. The tool is in `TOOLS_UI_PANEL` but not `WEB_INTERFACE_TOOLS`, so a coding agent keeps it to write an app and read why it fails. A coding agent (the `coding` profile, `resolveAgentProfileId`) may only `list`, `get`, `add` and `copy` (`CODING_APPS_ACTIONS`); every other action answers `coding_profile`. Without that, a coding worker that the operator's turn passed work to would pass the turn check, and `remove` needs only the same `manage` as `add`. The limit is a rule of the tool, not a boundary: a coding agent can still delete an app's folder with its shell or the workspace delete tool. An action that throws answers `apps_failed` with a fixed sentence and a safe code, never the raw error (which can name host or `/proc/self/fd` paths), and logs one `[apps] evt=apps-tool-failed` line.

## What part 2 relies on

- `getApp(ref)` answers `{ manifest, trust }` or the problems; `resolveAppDir(ref)` answers the app's checked real folder and its `root.boundary`. The check is a moment, not a promise: serving must open each file through the descriptor walk from `root.boundary` (`readSafeExistingFileBytesAsync`, as the registry reads `app.json`) or prove each opened file inside the app's folder (`openContainedFileSync`, as a copy does), never read by the joined path alone.
- App URLs (part 3): `/apps/arc/:name` and `/apps/project/:projectId/:name`.
