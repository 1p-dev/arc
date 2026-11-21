# Arc apps

An Arc app is a small web app: a folder holding an `index.html` and an `app.json` manifest. The operator places it as a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, or a **Window**: the app on its own URL in a separate browser window the operator can drag to any screen, staying live there (Frank, 20 Nov 2026). "Arc app" keeps these apart from hosting's managed apps (`host-app`, see [hosting](hosting.md)).

This page covers the registry, the manifest, placements, the `apps.*` methods and the `apps` tool (part 1 of panels phase 4), and the runtime half of opening an app (layer 1 of the app SDK, 21 Nov 2026): the app's own credential and connection, the fence around it, and how its files are served. The UI half (the frame, the page that holds the app's connection, the SDK in `runtime/assets/apps/sdk.js`) builds on the frame protocol at the end. Code: `runtime/src/apps/`. The agent's guide is the `ui-apps` skill.

## The two roots

| Source | Folder | Writable |
|---|---|---|
| `arc` | `resolvePlayerOneBundledContentDir("apps")`, shipped from `runtime/assets/apps/` | No |
| `project` | `apps/` in the project's default workspace (`projects.default_workspace_id`, then the workspace's `localPath`) | Yes |

A project without a default workspace has no apps, and `add` refuses with `no_project_workspace`. A ref is `{ source: "arc", name }` or `{ source: "project", projectId, name }`, keyed `arc/<name>` or `project/<projectId>/<name>`, so a project app may share an Arc app's name.

A name never becomes a path by itself (`folders.ts`). It must match `^[a-z][a-z0-9-]{0,39}$`, and is then looked up among the entries the root lists. A workspace is agent-writable, so `apps/` or an app's folder can be swapped for a link right after any check. Every resolved folder therefore carries its boundary, the real folder nothing may leave (the workspace's real root, or Arc's real apps folder): the apps folder must really be `<boundary>/apps` and an app's folder `<boundary>/apps/<name>`, each a real directory and not a link, not merely somewhere inside a resolved root. `app.json` is read through the safe reader (`readSafeExistingFileAsync`) walking from the boundary, with a 16 KB cap; it and `index.html` must be regular files with a single link.

## The manifest

`app.json` fields: `name` (equal to the folder's name), `title` (80 characters), `description` (one line, 280), `places` (a non-empty set of `page`, `panel`, `tile`, `window`), and optional `version` (32) and `icon` (a name from the chat catalogue's `ICONS`, never a path). An unknown key is refused with the nearest field as a hint. The checker is hand-written, as bundled recipes' is, because its answer is a list of readable problems.

There is no `methods` field and no allow-list: an app reaches the gateway as the person who opens it, through a credential of its own (decision 1 of 21 Nov 2026, below). The allow-list of part 1 (`app-methods.ts`) went with that decision; a manifest that still names `methods` reads as invalid, with the problem `/methods: is no longer a manifest field`, so the agent that wrote it removes it. Every row carries `trust`, `arc` for Arc's own apps and `project` for a project's; the consent a project app asks for the first time it opens is layer 3.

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
| `apps.session.mint { source, name, projectId? }` | write, the operator's own page only | `{ ok, credential, instanceId, src, expiresAt }`; a project's app answers `not_approved` until the approve-once card of layer 3 exists |
| `apps.session.renew { credential }` | write, the operator's own page only | `{ ok, expiresAt }` |

Every method is write-scoped. `apps.list`, `apps.get` and `apps.placements` read every project's workspace (a placement answers its app's title and problems from `app.json`), and a READ-only key must not read apps from a workspace (operator ruling, 20 Nov 2026), as `workspace.files.list` is write-scoped. A refusal is an answer, `{ ok: false, code, message }`; only malformed parameters are a request error. A method that throws is a fault: the caller gets `UNAVAILABLE` with a fixed sentence naming the method and a code, never the raw error (which can name host paths), and the log gets one `[apps] evt=apps-method-failed` line. Every write that changes something emits `apps.changed { rev }` to every operator connection with the write scope, the scope its read methods ask (`gateway/server/apps-events.ts`); a place or unplace that changes nothing emits nothing. Pages then read `apps.list` or `apps.placements` again. The event's name is `APPS_CHANGED_EVENT` in `apps/events.ts`.

## The `apps` tool

The same actions through the same service (`agents/tools/apps-tool.ts`). The project is always the chat's, never an argument. `add`, `copy` and `remove` need `manage` on the project's default workspace. `place` and `unplace` run only on the operator's own turns (`readInsideTurnRefusal`, as the `panels` tool's `side` does), refusing a sandboxed session, a remote peer and an outside-origin turn. There is no grant or open action: an app acts as the person who opens it, and only the operator's page opens one (`apps.session.mint` refuses every other caller), the stated boundary that keeps opening an app UI-only. The tool is in `TOOLS_UI_PANEL` but not `WEB_INTERFACE_TOOLS`, so a coding agent keeps it to write an app and read why it fails. A coding agent (the `coding` profile, `resolveAgentProfileId`) may only `list`, `get`, `add` and `copy` (`CODING_APPS_ACTIONS`); every other action answers `coding_profile`. Without that, a coding worker that the operator's turn passed work to would pass the turn check, and `remove` needs only the same `manage` as `add`. The limit is a rule of the tool, not a boundary: a coding agent can still delete an app's folder with its shell or the workspace delete tool. An action that throws answers `apps_failed` with a fixed sentence and a safe code, never the raw error (which can name host or `/proc/self/fd` paths), and logs one `[apps] evt=apps-tool-failed` line.

## Opening an app: its own client

Decided 21 Nov 2026 (the design review's "Layer 1 as it will be built"): an app reaches the whole gateway as the person, through one client SDK, with no method allow-list; each app is its own client with its own credential, never the UI's device key or token; approving commands and pairing is a separate app permission, off by default.

The operator's page mints a credential for the app it is about to show (`apps.session.mint`), opens a second gateway connection with it, and relays the app frame's requests and events over that connection. The frame never holds the credential. The runtime sees one client per open app, holding `operator.read` and `operator.write` only, and every check happens in the runtime. What an app may do is decided in one folder, `runtime/src/apps/permissions/`: its `index.ts` is the only entry, and its header lists every door that asks it (the gate's method and parameter refusals, the events an app hears, the owner judgements, the operator-only predicates). The credential's lifetime and endings, the connect handshake and the fence (what an app is refused whatever its scopes, and the operator-only judgements that answer for it) are in [auth: an Arc app's own connection](../runtime/auth.md#an-arc-apps-own-connection). Removing an app with `confirm` ends its open sessions, and its sockets close.

### Before project apps open (layer 3)

Layer 1 opens only Arc's own apps, which we ship, and fences an app door by door, each door asking `apps/permissions/`: each handler that queues an app's text marks it (`chat.appendMessage` gives the row `ARC_APP_INPUT_PROVENANCE`, through `appSenderFields`), and each verb that would queue work under someone else's authority is refused in the gate (`wake`, `voice.event`, `flow.runtime.*`). That holds only while every such door is known. Deferred work drops the request's app mark: a row on the session-input queue or an event on the system-event queue runs later on the runtime's synthetic client, where `client.internal.app` is gone, and what decides its authority then is only what the row itself carries. So before agent-written (project) apps open, a row queued while the request's client is an app must carry `fromApp` centrally, at the queue's write (the session-input binding and the system-event enqueue), rather than door by door, and that write becomes another door the folder's header lists. Layer 3's full-access permission lands in the same folder (`access.ts`), where one switch turns on an app's owner turns, admin and the approvals and pairing groups together.

## Serving an app's files

`/__files__/app_<instanceId>/<path>` (`app-serve.ts`), answered first by the file route (`agents/tools/serve-file.ts`), the prefix the UI's proxy and the content host already route. The instance is its credential's: minted with it and ended with it, and an unknown, expired or ended instance answers 404, the same for each. It is served on whichever host asks and never sent to the content host, because its document is sandboxed to an opaque origin wherever it is and `frame-ancestors 'self'` lets only the UI's own origin frame it. GET and HEAD only; the bare address redirects to its folder so relative links resolve.

Files come from the app's checked real folder (`resolveAppDir`, inside its `root.boundary`), checked again on every request since a project's app folder is the agent's to change, and each is read through `readAppFile` (`app-file-read.ts`): the path must pass `appFilePathProblem` (no `..`, `.`, empty segments, backslashes, NUL, absolute or drive paths, raw or percent-encoded up to three times, no secret-bearing name) and contain no dot segment at all; the file is opened without following a link as its last part, refused when another name shares it (a hard link), refused when it is not a regular file, and proven after the open to sit inside the app's folder (`openContainedFileSync`, by the kernel's answer for the descriptor on Linux), so a folder swapped for a link between the check and the open reaches nothing outside; and its size is checked against 1 MB before a byte is read. A refused path answers 400, a file that is missing, a link, a hard link or outside answers 404, an oversized one 413, an app whose folder has gone 410. Content types come from hosting's table (`agents/tools/host-site-mime.ts`), which both share.

Every response carries (`app-csp.ts`): `Content-Security-Policy: sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and `Access-Control-Allow-Origin: *` (an opaque document's module scripts load cross-origin; the files are readable by whoever holds the address, and no credential rides those requests). `base-uri` and `form-action` are not covered by `default-src`, so they are closed by name beside the design's list.

The policy bounds what an app loads and takes away its own network calls; it does not keep data in. A frame can still navigate itself to any address with data in it, use a meta refresh or prompt the browser's DNS prefetch, so whatever an app can read it can send out. What bounds an app is its credential's scopes and the method fence, and no later layer may rely on `connect-src` to keep data in.

## The Apps page

Manage > Apps (`/apps`, `ui/src/pages/Apps.tsx`, rows in `ui/src/components/apps/AppListRow.tsx`) is the operator's list of apps (21 Nov 2026). It reads `apps.list` for Arc's own apps and the project on screen's (every project's in All projects; the Default Project when Projects is off) and `apps.placements` for which are on the menu, and reads both again on `apps.changed`. Each row names its source (Arc's own, or the project), and:

- an Arc app whose manifest lists `page` has Open (`/apps/arc/<name>`) and an On the menu switch, which is `apps.place` or `apps.unplace` with `place: "page"` and nothing else, so another place keeps the app. A refusal (`place_full`) puts the switch back and shows the runtime's sentence;
- a project's app has neither, only a note that it needs approval and that approving is not available yet: its menu row would not show either (`readPlacedAppPages` takes Arc's own only), so a switch would say something false. Layer 3 gives it both;
- an app that does not read shows its problems and no controls.

There is no editor and no add or copy form: agents write apps with the `apps` tool. The switch is the tool's `place` and `unplace`, the list its `list` and `placements`; Open has no tool, the stated boundary above (only the operator's page opens an app).

## The frame protocol

One contract the runtime and the UI both keep:

- Every page the app serves gets, first in its `<head>`, `<meta name="player-one-app-instance" content="<instanceId>">` and `<script src="__sdk.js"></script>` (`app-head.ts`, `APP_INSTANCE_META_NAME` and `APP_SDK_FILE`), and a viewport tag when it has none. A page with no `<head>` tag is served unchanged and has no SDK.
- `__sdk.js`, in any folder of the app, is the shipped SDK, `runtime/assets/apps/sdk.js`, never a file of the app's own by that name. A build without it answers 404.
- The SDK posts `{ type: "player-one-app:ready", instanceId }` to its parent; the page accepts it only from its own frame's window, from origin `"null"`, for the instance it minted, once per load, and answers `{ type: "player-one-app:connected", instanceId }` with a `MessagePort`. Over the port the frame sends `{ t: "req", id, method, params }` and the page answers `{ t: "res", id, ok, payload, error }`, `{ t: "evt", event, payload, seq }` and `{ t: "status", status }`. The page relays a request only on the app's own connection, refuses `connect` and `apps.session.*`, and never falls back to its own connection.
- App URLs: `/apps/arc/:name` is a UI route (`KNOWN_UI_ROUTE_PREFIXES` holds `/apps`), and `/apps/project/:projectId/:name` comes with layer 3.
