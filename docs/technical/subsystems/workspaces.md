# Workspaces and cloud sync

This page explains how [Workspaces and files](https://docs.1p.dev/parts/workspaces/) works.

A workspace is two things held in step: a row in the `workspaces` table of the orchestration store, and a real directory on the server filesystem. The row carries the identity (`id`, `slug`, `name`, `localPath`, `isDefault`, `isManual`, `agentId`, `kind`, `foldProjectId`, `foldSubdir`, `isPinned`) and every other part of the subsystem resolves through it. Agents address a workspace by its opaque `id`, never by name and never by a path they assembled themselves.

## The three roles

| Role | How it is recognised | Notes |
|---|---|---|
| Project default | A project row's `defaultWorkspaceId` points at it | The default project reuses the original automatic workspace; a later project gets its own generated standalone workspace |
| Agent | `agentId` set, `kind` is `agent` | Holds the agent's bootstrap files and working files, and follows its owner into and out of every project |
| Named standalone | `kind` is `workspace`, no `agentId`, no memory space inside it | Operator or agent created; the only role that may carry its own project or global link |

Two more things live inside those roles rather than beside them. A job does not get a workspace of its own: `jobDirInWorkspace` in `runtime/src/workspaces/files.ts` places it at `jobs/<year>/<Mon>/<job-slug>` under its project's default workspace, and the job addresses it through a `basePath` rather than a separate registry entry. A Memory Space keeps its files under `<workspace>/memory/` with its own Fold binding on the `memory_systems` row, which is why `projectWorkspaceOwnershipById` in `runtime/src/projects/workspace-scope.ts` treats a workspace containing one as owned rather than standalone.

## On disk

The canon owns the paths, so nothing in the subsystem builds one by hand. `resolvePlayerOneWorkspacesDir` in `runtime/src/canon/paths.ts` gives the conventional root under the config home, `playerOneWorkspaceDir(agentId)` gives the path used when an agent is created, and `resolvePlayerOneWorkspaceBase` returns `WORKSPACE_BASE_PATH` when it is set and the conventional root otherwise. An existing agent may have been registered against a custom or shared directory, so its workspace is resolved from its registration in `runtime/src/agents/workspace.ts` and never derived from its id.

Bootstrap runs on startup. `ensureDefaultWorkspace` creates the pinned `default` workspace with a `jobs/` subfolder if none exists, and it cannot be deleted. `workspaceDelete` also refuses a workspace that holds a registered Memory Space no other workspace contains, naming the Space, because Sleep reaches a Space only through a workspace that contains it; removing an agent's workspace rows on agent deletion goes through `forgetAgentWorkspaces` instead and is not refused. `ensureMemorySystemsWorkspace` creates the pinned `memory-systems` workspace with a `memories/` subfolder, which is where operator-created Memory Spaces live instead of being scattered under whichever agent made them.

## Who may read and write

Access is an effective project link resolved per call in `runtime/src/workspaces/access.ts`. Project `use` permits listing, reading, searching and previewing; project `manage` adds writing and editing; an explicit global link applies the same policy across projects. With no project attached to the chat, only the caller's own canonical workspace and explicit global workspaces resolve, and unrelated ids are filtered out of every result rather than refused one at a time.

Where a write lands is decided separately. `resolveSessionProjectWorkspace` in `runtime/src/agents/session-project-workspace.ts` sends the workspace file tools, media and `exec` to the project's default workspace for a session in a project, and returns `null` for a session with no project or in the default project, where the agent's own workspace is kept. The plain `write` and `edit` tools are not redirected, and their result names both workspaces so a misplaced file is visible at the time rather than later.

Some paths are read-only to agents through the tools. `getWorkspaceProtection` protects `AGENTS.md`, `ROLE.md`, `USER.md`, `SENTRY.md`, `HEARTBEAT.md`, `MEMORY.md`, `ENGRAM.md`, `AUDIO.md` and the `engram` directory recursively on an agent workspace, and protects the `jobs` entry itself but not its children on the default workspace. Containment is checked against resolved real paths, because a path can stay lexically inside a workspace while a symlink resolves outside it.

The same containment holds for everything that reads or changes a workspace path, not only the agent tools. A link that stays inside the workspace is followed as before. A link that points outside it is refused wherever the path would pass through it, and its target is never named, listed, searched, summarised, downloaded or copied: the Files listing and search, the folder summary and download, the job workspace methods, the workspace file tools and a copy's source. The folder operations (delete, move, rename, copy's destination, a move between workspaces, make a folder) and the job upload resolve both ends against the workspace's real root as well. Removing or moving a link itself is unchanged, since that acts on the link and not on its target.

Every recursive delete and copy of a workspace path walks the tree through held folders and never follows a link: `removePinnedTree` in `runtime/src/workspaces/pinned-tree.ts` (the delete RPC, the recursive `workspace_delete_file`, `deleteFlow`, a cross-workspace move's source removal, a refused copy's cleanup) and `copyPinnedTree` in `runtime/src/workspaces/pinned-copy.ts` (the workspace copy and a cross-workspace move's copy half), and the same walks for Flowdown's flow folders ([#151](https://github.com/1p-dev/arc/issues/151)). On Linux each folder is opened through the folder above it with `O_DIRECTORY | O_NOFOLLOW` and proven to be the folder just seen by device and inode, each file is opened without following a link and proven to be the inode seen, and each entry is removed or made through the descriptor of the folder that holds it, so a swap refuses (`workspace_directory_changed`, logged once as `evt=workspace-tree-changed`) or acts on the folder already held, never on the link. A copy carries a link as a link, refuses a file another name shares, never copies into itself, and drops setuid, setgid and sticky bits. Off Linux the walks go by real paths, re-checked by `lstat`, inode and `realpath` before each step. Never hand a workspace or flow tree to `fs.rm` or `fs.cp` with `recursive: true`: `runtime/src/workspaces/recursive-tree-ops.guard.test.ts` fails on one in `workspaces/`, `flowdown/` or `apps/`, apart from the state-dir trees it names with their reasons.

## The tools

The agent surface is grouped into three toolsets in `runtime/src/agents/tools/registry/toolsets.ts`.

| Toolset | Tools |
|---|---|
| `workspace-use` | `workspace_list_files`, `workspace_read_file`, `workspace_write_file`, `workspace_edit_file`, `workspace_move_file`, `workspace_delete_file`, `workspace_search`, `workspace_show`, `workspace_preview` |
| `workspace-manage` | `workspace_list`, `workspace_get`, `workspace_create`, `workspace_update`, `workspace_delete` |
| `workspace-cloud` | `workspace_cloud_status`, `workspace_cloud_connect`, `workspace_cloud_browse`, `workspace_cloud_mkdir`, `workspace_cloud_attach`, `workspace_cloud_detach`, `workspace_cloud_sync`, `workspace_cloud_history` |

The cloud toolset is operator grade and is clamped by tool policy to the main assistant. Write and edit share a per-file mutex keyed by the resolved absolute path, because different request shapes can address the same physical file. The UI uses the `workspace.*` and `workspace.files.*` methods in `runtime/src/gateway/server-methods/workspace.ts` instead, which is where upload, download, zip download, rename, copy and cross-workspace move live.

## The preview pane

`workspace_preview` opens one file beside the chat in `standard` or `wide` mode, derives a MIME type from the extension, and returns a `workspace://<id>/<path>?preview=<mode>` reopen link. It is a single-file surface, so sibling CSS, JavaScript and images do not resolve; the preview then refreshes by itself when the file changes on disk. `preview_url` (`runtime/src/agents/tools/preview-url.ts`) opens any reachable URL in the same pane after checking `X-Frame-Options` and the CSP `frame-ancestors` directive for an embedding block, and the `hosting` tool serves a workspace directory at `/__files__/<guid>/` so a multi-file page can be previewed by URL. Hosting and its interactive page wiring are covered in [Hosting and interactive pages](hosting.md).

## Attaching Fold

Semantic search over a workspace is a separate choice from access to it. `fold.attach` and `fold.detach` in `runtime/src/knowledge/fold-manager.ts` create or delete the Fold project, write `foldProjectId` and `foldSubdir` back to the row and start or cancel indexing in one operation, and the workspace watcher only notifies Fold for changes inside `foldSubdir`. Agent workspaces index a `fold` subdirectory and are auto-attached at boot when `FOLD_URL` is set, which keeps the indexed corpus apart from the agent's working files. Project default and ordinary standalone workspaces stay unbound unless the operator chooses to index them. Where the runtime and Fold see the same directory under different mounts, `toFoldPath` translates using `FOLD_WORKSPACE_PREFIX`.

## Cloud sync

Sync is rclone driven. Four providers connect through a connection (`gdrive`, `dropbox`, `onedrive`, `box`) and three by a credentials form (`webdav`, `s3`, `sftp`). Google Drive reuses the installation's Google Workspace connection; Dropbox, OneDrive and Box sign in through the user's own OAuth app, set up in chat through the `connections` tool (`runtime/src/connections/cloud-drive/`), with consent returning to `/oauth/<adapter>/callback`. `workspace.cloudDrive.connect` checks a drive's readiness for the project and then connects a logical remote, asks which account, or opens the project's setup chat. A connection-backed `workspace_remotes` row stores only the opaque [Vault](vault.md) item id, the project whose grant is rechecked on every use, and allow-listed non-secret backend options (`connectionOptions`: a OneDrive drive ID, a Dropbox team namespace); SharePoint document libraries are further rows on the same OneDrive connection. Every use runs rclone with an empty config path, so no credential reaches rclone.conf. Dropbox, OneDrive and Box children hold only a short-lived access token and a per-operation lease, and refresh through a loopback token broker in the runtime (`runtime/src/workspaces/rclone-token-broker.ts`), which refreshes through the connection service; Box refresh tokens work once, so only the runtime ever spends one.

A mount is a folder pair with a direction: `bisync` for two-way, `pull` for download only, `push` for upload only. Before a mount is created, `workspace.mount.preflight` measures the selected remote content and compares it with the space actually available on the workspace filesystem, warning above a fifth of it and blocking at 95 per cent; the server rechecks independently, so a stale client or an agent tool cannot talk its way past a block. Push mounts skip the check because they copy nothing down.

The first two-way pass for a pair seeds rclone's prior listings with `--resync`, and the record of that is `sync_baselines` rather than a log row. No conflict resolution flag is set, so a genuine conflict is left to rclone's bisync default and both sides are kept rather than one overwriting the other. Every git directory form is excluded in both directions, including the bare `.git` pointer file a linked worktree uses, while `.gitignore` and `.gitattributes` sync as ordinary files. There is no git status readout in the workspace UI: reading it refreshed the index and became a second writer while rclone was mutating the tree.

### Where rclone runs

The gateway spawns rclone itself, one pass at a time through the shared sync queue, and only when a mount syncs: a tenant with no cloud folders runs nothing. Where a reachable rclone RC daemon is configured the old path still takes precedence, so an instance that still carries the sidecar keeps using it; that decision is made once, at the first sync rather than at boot, and `WORKSPACE_SYNC_RCLONE_MODE` forces either answer. A child reads its progress, its errors and its exit code from rclone's JSON log on stderr and writes the same `sync_operations` row the daemon path wrote, so mount status, history and error classification cannot tell the two apart. Its config and bisync workdir live under the state directory (`WORKSPACE_SYNC_RCLONE_HOME` overrides), which is not where the sidecar kept them; where the old volume has not been carried over, the first pass of a pair after the change re-baselines it, which is additive and deletes nothing.

Connection-backed remotes (Google Drive, Dropbox, OneDrive, Box and the SharePoint libraries on a OneDrive connection) are configless: each use builds the remote as a connection string in the child's argv, with an empty config path, so no credential reaches a file. Each carries only a short-lived access token and a broker lease, so no child holds a client secret or a refresh token. bisync still names such a pair by its backend and path alone, since rclone drops the hash that stands for a connection string's parameters, so a changed token or broker port does not re-baseline it. Named remotes are now only WebDAV, S3 and SFTP (and sections left from the relay era): their credentials live in the gateway's own rclone config at `<stateDir>/rclone/rclone.conf`, which connecting writes and disconnecting clears, and browsing, sizing, creating a folder and syncing them run as children like the rest. The file is owner-only, mode 0600, written temp-then-rename under one writer at a time; a file that is group or world readable is refused by name, with the mode it should have, rather than used.

The sidecar's state is adopted once, if ops mount it. With `RCLONE_LEGACY_CONFIG_PATH` set and the gateway's own config still empty, the legacy config's remote sections are copied in on first use, a marker beside the config records the import, and it never happens again, so a remote the customer has since disconnected cannot come back. `RCLONE_LEGACY_CACHE_PATH` does the same for the bisync listings: a pair with no local listing takes the daemon's, a pair the child has already synced keeps its own, lock files are never adopted, and the first pass after the switch is then an ordinary one rather than a re-baseline of everything at once. Both imports log one line naming what they brought across, both leave the legacy files untouched, and a legacy config that is readable beyond its owner is reported and skipped instead of imported.

A child shares the gateway's container, so it runs under a ceiling tiered by the container's memory limit as the cgroup reports it: 512 MB at or above 2 GiB, 256 MB between 1 and 2 GiB, 128 MB at or below 1 GiB, and the top tier where no limit is readable, as on a host under systemd. `WORKSPACE_SYNC_RCLONE_CEILING_MB` overrides the tier. The ceiling is held three ways. The gateway samples the child's RSS from `/proc` once a second and kills it above the ceiling, recording the peak and the phase. The child runs with `GOMEMLIMIT` at 80 per cent of the ceiling, mmap-backed allocations, no per-transfer buffer and a small Drive chunk, so an ordinary pass never approaches it. And the child raises its own `oom_score_adj` to the maximum before exec, so a container that hits its limit anyway loses rclone rather than the gateway. Before each spawn the cgroup is read again: short of the ceiling plus a 128 MB margin, the pass is postponed rather than started, the mount says what it is waiting for and how much is free, and the next pass tries again. A postponement is not a failed pass and never reaches the failure circuit.

A recursive listing (`--fast-list`) is what a large cloud folder runs out of memory doing, so a run killed at the ceiling before it moved any file marks that mount `listing: "walk"` on its record. Later passes of that mount list folder by folder instead: slower, flat memory, and confined to the folder that failed, never to its neighbours on the same account. The mark shows on the mount and in the agent's cloud status, and an operator full resync clears it so the fast listing is tried again.

Scheduled and event-driven syncs are paced and can be paused. A pass waits at least twice the previous pass's duration before the next one starts, capped at an hour; three consecutive failures impose a ten minute quiet period and six open a circuit that stops automatic syncing entirely. Manual `Sync now` and full resync bypass both, and a successful manual run resets the streak. Event-driven autosync is off unless `WORKSPACE_SYNC_EVENTS_ENABLED` is set, with debounce, maximum wait and remote poll interval configurable alongside it, and the shared queue runs `WORKSPACE_SYNC_CONCURRENCY` passes at once, defaulting to one.

## On screen

Manage > Files (`/workspaces`) lists every workspace, with the type filter as its own route (`/workspaces/manual`, `/workspaces/agent`, `/workspaces/job`). One workspace opens at `/workspaces/<workspaceId>` with the Files tab, and its other tabs are `?tab=cloud`, `?tab=knowledge` and `?tab=projects`. Project side connections are set at Manage Project > Knowledge Workspaces (`/project/knowledge/workspaces`). Setup is agent first throughout: creating a workspace, connecting a drive and attaching folders are all done by asking the assistant, and these pages are where the result is seen and adjusted.

## Related

- [Projects](projects.md)
- [Agents and Forge](agents.md)
- [Jobs and orchestration](jobs.md)
- [Hosting and interactive pages](hosting.md)
- [Vault](vault.md)
- [Memory overview](../memory/README.md)
- [Fold, full-text search and context search](../memory/search.md)
- [The canon: one owner per fact](../runtime/canon.md)
- [Environment variables](../reference/environment.md)
- Customer page: [Workspaces and files](https://docs.1p.dev/parts/workspaces/)
