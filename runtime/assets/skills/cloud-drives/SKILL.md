---
name: cloud-drives
description: "Connect a cloud drive (Google Drive, Dropbox, OneDrive, Box, SharePoint) to a workspace and sync folders with it through the workspace_cloud tools: connect an account (walking the operator through the Dropbox, OneDrive or Box app setup), attach or detach cloud folders, where to save files so they sync, what never syncs, and reading sync status and errors. For connect-a-drive, save-it-to-my-Drive or my-files-are-not-syncing requests; credentials never pass through the agent."
metadata:
  player-one:
    emoji: "☁️"
    always: false
    tools: [connections]
tags: [sharepoint, document library, microsoft 365, dropbox app, entra app registration, box custom app, redirect uri, monitoring]
---

# Cloud drives — connect, attach, sync

Workspaces can sync folders with the user's cloud drives. You orchestrate it
with the `workspace_cloud_*` tools (toolset `workspace-cloud` via `tools_load`
if they aren't attached). If the toolset loads as unavailable for you, you are
a restricted agent: don't improvise — tell the user to open their workspace's
**Cloud sync** tab in the Workspaces UI, where they can do all of this
themselves.

**What is connected, or what is in a connected drive, without syncing a folder:** any agent can call `connections` `list`, then `connections` `request` with the account's `connectionRef`, a capability from `catalogue` (Dropbox `api` or `content`, OneDrive `graph`, Box `api` or `upload`), a method, a path and a body, for example Dropbox's root: `{action:"request", connectionRef, capability:"api", method:"POST", path:"/2/files/list_folder", headers:{"Content-Type":"application/json"}, body:"{\"path\":\"\"}"}`. The gateway adds the token, so never send an Authorization header. Use what you know of the provider's API. `connections` `use` with `exec` is for large or streamed transfers, and needs a runtime that can carry Vault authority. If either answers `not_allowed`, ask for the account with `oc_vault` `access_request`, never for a key.

**Always start with `workspace_cloud_status`.** It answers, in one call: which providers can be connected, which accounts are already connected, whether the sync service is running, and what is already attached with its last sync result. Most requests end up needing none of the other tools.

Pass `workspace` when you know which one you mean. Omitting it works while there is only one workspace you can reach; when there are several the call answers `workspace_required` and lists them by name, so pick one and repeat the call rather than guessing.

These tools are project-scoped. A workspace that belongs to another project answers `workspace_in_another_project: '<name>' belongs to project <theirs>; this chat is in project <yours>` -- the workspace exists and nothing is broken, it is simply not reachable from here. Move this chat with `project_current` to the named project, do the work, and switch back.

## Connecting an account

`workspace_cloud_connect` with the provider connects the drive to this chat's project. It answers `connected` with the `remoteId` for the next steps, `choose_account` when several accounts are connected (ask the user, then call again with their `connectionId`), or `setup_required` with the reason, when the drive is not ready yet. **Credentials never pass through you**: client secrets go only through the setup form's secure field, and you never ask for or accept passwords, tokens, app secrets or authorisation codes in chat.

Google Drive rides this instance's Google Workspace connection: set it up with the google-workspace skill.

Dropbox, OneDrive and Box sign in through an app the user creates in the provider's developer console, with this instance's own callback as its redirect URI; Player One holds no app of its own. You set it up with them in chat:

1. Start from the reason. `missing_connection` means a new app. Any other reason comes with the existing connection's `connectionId` (in the tool reply, or in the setup notice's data), which is also its Vault reference: fix what the reason names and `start` again with it, reusing the app and its captured secret.
2. `connections` `action:"requirements"` with the adapter (for OneDrive, the `tenant` once the user knows it) returns the exact `callbackUrl` for this instance, the `permissions` the app needs, the `consoleUrl` and notes. Give the user that callback exactly as returned. An instance without a public https address cannot connect these drives: say so plainly and stop.
3. Load the provider's child skill with `skills_load` (`cloud-drive-app-dropbox`, `cloud-drive-app-onedrive` or `cloud-drive-app-box`) and walk the user through the console one page at a time, the way the child describes.
4. Show the adapter's setup step whose stage is `options` with `ui_show`, passing its card as it is (the app's client ID, and for OneDrive the tenant), then the step whose stage is `credentials`: its secret field saves the client secret straight to Vault and the answer carries only its Vault reference. Stop after each `ui_show` and continue on the next turn.
5. `connections` `action:"start"` with that Vault reference and the same options returns an authorisation link. Give it to the user. The provider returns to this instance, and a `connection-status` card arrives in this chat with the stable `connectionRef`; do not poll.
6. Verify with `connections` `action:"status"` and the `connectionRef`. `drive.status` reads:
   - `ready`: done.
   - `missing_scope`: the app lacks a permission the child lists. The user adds it, then you `start` again with the same `connectionRef`, which re-consents without a new app or secret.
   - `reconnect_required`: the grant was revoked, the secret expired or (Box) the connection sat unused for 60 days. `start` again with the same `connectionRef`; a new client secret needs a fresh capture.
   - `drive_unavailable`: Microsoft has no OneDrive behind that account (no licence, or never opened).
   - `temporarily_unavailable`: the provider did not answer; try again shortly.
7. Tell the user to return to Workspaces, choose **Connect storage** and click the drive again, or call `workspace_cloud_connect` yourself if they want you to carry on here.

A setup started from a Workspaces tile arrives as a typed `connection-setup` notice naming the `provider`, with `source` `workspace-add-cloud-drive`: the user already chose the drive, so go straight to the setup.

## SharePoint

A SharePoint site's document library comes through a OneDrive connection: the same Microsoft sign-in, a different drive. No tool adds a site. The user adds one in the workspace's **Cloud sync** tab, in a OneDrive account's folder chooser (**Add a SharePoint site…**), which lists the sites their account can open. Each added site is then a connected account of its own, named after the site, and you browse, attach and sync it like any other. A refused site list carries Microsoft's own reason; a sign-in that cannot be renewed means connecting OneDrive again.

## Attaching folders

Browse with `workspace_cloud_browse` (folders only) to find the right cloud
folder, then `workspace_cloud_attach`. If the folder does not exist yet, create
it with `workspace_cloud_mkdir` first: a `pull` or `bisync` mount needs the
cloud folder to be there already, while a `push` creates it on the first sync.
Conventions that matter:

- **Let the local path default.** Omit `localSubPath` and the folder syncs
  into `<Account>/<cloud path>` inside the workspace (e.g.
  `Google Drive/Projects`). Only override when the user names a specific
  sub-folder.
- **The workspace root is never a sync target**, and **shares never nest** —
  attaching the same cloud folder twice, or a folder inside or containing an
  already-synced folder, is rejected. The rejection message explains which
  share is in the way; relay it and offer the alternative (detach the other
  share, or pick a sibling folder).
- Attaching the same cloud folder into a *second* workspace is allowed but
  comes back with a warning (changes propagate between both workspaces) —
  pass that warning on to the user.
- Direction: `bisync` (two-way) is the default and right for working folders.
  Use `pull` for reference material the user only reads, `push` for
  publishing workspace output to the cloud.
- The first sync starts by itself after attach — no need to call sync.

## Putting files INTO a synced folder

This is the step that goes wrong most often, so get it right first time.

A synced folder is addressed **from the workspace root**, never from wherever
you happen to be working. `workspace_cloud_status` gives you its absolute
`workspacePath` — read that before you write anything.

When you are working inside a job, a relative path resolves against the job's
own folder, so `path: "Google Drive/Backlog/clip.mp4"` with a `basePath` set
creates a *lookalike* folder inside the job. It is a different folder. It never
syncs. Writing there is refused with `cloud_sync_folder_shadowed`; repeat the
call with the same `path` and **no `basePath`** to reach the real one. If you
genuinely want a scratch copy that does not sync, use a folder name that does
not start with the mounted folder's name.

## What never syncs

Git repository metadata — a `.git` directory, and the `.git` pointer file a linked worktree uses — is excluded from every sync, in both directions.

It is not a setting and there is nothing to turn on. A repository is a content-addressed object store plus a binary index; a two-way sync is not atomic and renames on conflict, so pushing one through the other reliably destroys it. Tracked files inside the repository sync normally, as do `.gitignore` and `.gitattributes` — it is only the metadata that stays put.

If the operator asks why their repo will not open on the other machine: a synced copy is a working tree, not a clone. Tell them to clone it from its remote instead. If a `.git` folder is already sitting on their drive from before this exclusion existed, it stays there untouched and simply stops updating; it is theirs to delete.

## Syncing and monitoring

Syncs also run on a schedule; `workspace_cloud_sync` is for "sync it now".
A mount's status may say it is now listed folder by folder instead of all at
once: a sync of it once outgrew the memory ceiling and was stopped before it
moved a file, so later passes take the slower, lighter route. That is a mark,
not a failure; a full resync clears it. A pass postponed for lack of memory
is not a failed sync either.

Normal syncs are incremental and typically finish in seconds. `fullResync`
is different: a slow full re-baseline that runs in the background — only use
it when a two-way sync looks wrong (missing/stale files that a normal sync
doesn't fix), and warn the user it can take a long time on big folders.

`workspace_cloud_history` shows recent runs per folder. Reading results
(same meanings apply to the `errorKind` in status and history):

- `collision` — benign: another sync of that folder was already running.
  Nothing is wrong; don't retry, don't alarm the user.
- **"Nothing was uploaded: … is empty"** in a `warning` or summary — the sync
  worked and there was simply nothing there. On a push or two-way folder this
  almost always means the files went somewhere else; check the absolute
  `workspacePath` against where you actually wrote them. Never report this as a
  successful transfer. `bytesTransferred: 0` says the same thing.
- `auth`: the account needs reconnecting. Check `connections` `status`, then `start` again with the same `connectionRef`.
- `permissions` — a file wasn't writable; this is a server-side setup problem
  (sync service running as the wrong user). Operator territory — report it,
  don't retry in a loop.
- `throttled` — the provider is rate-limiting; it retries by itself. Wait.
- `baseline` — the two-way sync lost its baseline; it re-baselines
  automatically, or use `fullResync` if it keeps failing.
- `mass_delete_guard` — the sync stopped itself because more than half the
  files on one side had gone, and changed nothing. This is the guard working,
  not a breakage: if the user meant to delete them, syncing again lets it
  through; if they did not, the other side still holds everything. Say which
  folder and how many files before they decide.

A re-baseline is not an ordinary sync: it copies whatever is missing from
either side to the other and deletes nothing. So while a folder is
re-baselining, files the user deleted in one place come back from the other and
the folder grows into a superset of both sides. History marks such a run
`resync: true`, and a two-way folder that has never finished an ordinary sync
carries `mirrorWarning` in status. That pair is the answer to "why did the files
I deleted come back": nothing is lost, what they are looking at is out of date.
Deletions start propagating again as soon as one ordinary two-way sync
completes; `fullResync` re-baselines, so it does not fix this on its own.
Do not infer from history alone whether a folder WILL re-baseline: the
baseline is recorded separately from the sync history, and history is trimmed
over time, so a folder whose history shows no successful sync may still be
baselined and will sync normally. Read `lastSync.resync` on the run that
actually happened rather than predicting one.
- `network` — provider unreachable; usually transient.

When you explain any of this to the user, use plain language ("your Google Drive connection expired, so I'll send you a link to reconnect"), not the kind names or raw error text.

## Detaching

`workspace_cloud_detach` stops future syncs only: files already in the
workspace are kept and nothing is deleted in the cloud. Say so — users often
hesitate because they fear deletion.
