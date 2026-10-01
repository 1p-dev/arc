---
name: ui-backups
description: "The Backups page (/admin/backups): Backup, Restore and Log tabs for the whole instance (Back up now with its two choices, Download a backup or Move to another Easy, and Past backups; Pull from another Easy, drop files; the log of what was done) and a ... menu of per-type sections and Import chosen items. Load when the operator asks about this page."
tags: [backups, backup, restore, log, export, import, move, pull, back-up-now, preparing, download-a-backup, move-to-another-easy, change, past-backups, get-a-move-code, download, download-all, include-secrets, passphrase, weak-passphrase, too-many-files, protect-with-a-passphrase, warnings, estimate, parts, manifest, last-backup, choose-files, project-bundle, projects, agents, skills, flows-jobs, workspaces, memory-spaces, scheduled-tasks, contacts, chats, import-chosen-items, merge, keep, overwrite, audit-log, informational]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F4E6"
disable-model-invocation: true
---

# Backups (/admin/backups)

Three tabs and a "..." menu. **Backup** (`/admin/backups`) prepares one backup of the whole instance; **Restore** (`/admin/backups/restore`) brings one in; **Log** (`/admin/backups/log`) lists what has been backed up, restored, moved or deleted here, and when, with a Details link. The "..." menu beside the tabs (a sheet on a phone) starts with **Back up or restore everything**, the way back to the tabs, then the finer sections, each its own route; an open section shows in the tab bar as a tab of its own, after Log. The tabs work on a phone, with a note on size.

Which way fits a request, and the rules that cut across every way (fresh, secrets, the passphrase, storage, what agents may do), are in the `backup-router` skill. Moving by code is the `backup-move` skill; the Restore tab's states and everything after a restore are the `backup-restore` skill.

## Backup tab

It opens on **Back up now** and two choices, as two large cards side by side (stacked on a phone): **Download a backup** ("Save the whole instance as files on this computer.") and **Move to another Easy** ("Copy everything straight to another Easy, using a move code."). Choosing one shows only that way's area, and **Change** at its top goes back to the two choices. A move's code (shown only once) and a download already started are kept while the operator looks at the other way, and reopening the page while a download is still being prepared or a move is still going opens straight on that way's area; a finished one is under Past backups. Without a public address, **Move to another Easy** is shown off, with "This instance has no public address, so another Easy can't pull from it. Download a backup instead."

Each area, in order: **Include secrets** and its passphrase (below), the size, then the start: **Download backup**, or **Get a move code** (the `backup-move` skill). The move's area first says how to use the code: on the other Easy, open Backups, then Restore, and paste it under Pull from another Easy. The two areas share their options, so ticking Include secrets in one ticks it in the other. Once a download has started, its area shows only its progress and links.

The size reads "Download size: about 4.20 GB in 9 parts." (in the move's area, "Size to send: …"). The estimate never falls below the real backup, so the backup can come out smaller but not larger. Sizing is real work on a large instance (a minute on a big one), so the area shows "Measuring… 120 of 3,400 items, 18,200 files so far." while it runs and the size once it is done; it is done once, reused for a minute, and the backup it starts sizes again (or joins a sizing already running, ahead of any that only answer an estimate) before it decides whether the backup fits. One sizing runs at a time and three more may wait; past that the estimate says Easy is already measuring other backups and to try again in a minute (an administrator's estimate is never turned away and goes ahead of others). Each person keeps one sizing going, however many pages they have open. A sizing that runs for more than ten minutes fails rather than holding the others up, and stays failed until the operator presses **Measure again**. A folder on a network drive (a workspace on a NAS) is not measured: the area says "Not measured: a folder on a network drive (…)", the backup is larger by what it holds, and it is prepared a part or two at a time. Every size on the Backups pages is decimal (1 GB is 1,000,000,000 bytes, as disks and downloads are sized): "download size" and "downloaded" are the parts as they travel, "once restored" is what the backup unpacks to.

**Past backups** sits below, with when the last backup was made ("Last backup: …", or "No backup yet."). It is folded, and opens by itself when the last backup is ready and its links still work. Opened, it lists every backup of everything, newest first: its state, date, parts, size, how long its links still work and whether it is encrypted, **Download all** for a ready one, its parts (each with its link and SHA-256) when expanded, and **Delete** in its "..." menu. A backup of everything is never run again from the list; Back up now starts a new one.

- **Include secrets** (passwords, API keys, connected accounts and sign-ins) encrypts the backup with a passphrase and asks for the operator's password. With it off, **Protect with a passphrase** encrypts it anyway; without either, the tab reminds them the backup still holds every chat, contact and file. The passphrase fields have a confirmation, a strength meter and "If you lose this passphrase, the backup cannot be opened. Easy does not keep a copy." A passphrase is refused as `passphrase_required` (none chosen), `weak_passphrase` (fewer than 8 characters) or `passphrase_too_long` (more than 1024).
- **Download backup**, in the download area: "Preparing your backup…" at once (with "Measuring… …" while it is sized), the same after leaving the page and coming back. Then a row per part: a written part has its link and size at once, to download now or later (a broken download resumes where it stopped); the part being written spins; the rest wait. The manifest comes last, once every part is written. "Keep every part and the manifest together to restore."
  - With room for the whole backup: "Preparing your backup: part 4 of about 9", then "Your backup is ready: 9 parts, 4.30 GB to download. The links work until" a time 24 hours on. Each link shows its size, and a tick once downloaded. **Download all** downloads each ready link in turn through the browser, then each part as it is written and the manifest last, saying how many parts are ready.
  - Without room: "This instance hasn't room to keep the whole backup, so it prepares two parts at a time and deletes each part once it has been sent. Keep this page open and download each part as it appears. If a part fails to save, start the backup again." **Download all** follows the parts as they appear.
  - Keep every part and the manifest together, named as downloaded: an encrypted part is recognised only by its name.
  - If even two parts do not fit, the area says so before starting, with the space needed and free, and keeps **Download backup** and **Get a move code** off.
  - Expired links: "The links of the last backup have expired", and **Prepare a new backup**.
- **When a backup cannot start**, nothing is written and the tab says why. `too_many_files`: the backup would hold more than 500,000 files and items, the most a restore reads; the message gives the count and the five folders holding the most files (usually a `node_modules` or build folder in a workspace). Help the operator clear what can be rebuilt (a `node_modules` folder comes back with an install), then try again; a full backup never leaves files out by itself. `wont_fit`: not enough free space, with the space needed and free. `invalid_scope`: the request named something a backup cannot hold; start again from the tab. `in_progress`: a full backup is already being prepared, with other settings or another passphrase; wait for it to finish, or delete it, then start this one (pressing again with the same settings simply shows the one in progress). `start_failed`: the backup could not be sized, with the reason. The passphrase refusals are above. `invalid_scope`, `in_progress` and the passphrase refusals come back before anything starts; `too_many_files` and `wont_fit` are found while the backup is sized, so they appear as that backup failing ("The backup stopped: …", with **Try again**) and in Past backups, with the same reason.
- **Left out and flagged.** Under the links: "N items were left out of this backup", with **Show what and why**, a list a page at a time of each item and the reason it was left out (an empty chat, a Memory Space whose folder is no registered Workspace, an item that failed to pack); read the reasons with the operator before they rely on the backup. And "N files looked like they contain a password or key; the list says what was done with each": the list holds every one, grouped by the store it belongs to. Files with a credential store's name (`auth-profiles.json`, `.credentials.json`, `creds.json`, `*.token`, a bare `credentials`, cloud tools' token caches and the like, a copy in a workspace, a Memory Space or a chat upload included, and every file of a Memory Space whose own folder has such a name) are left out of a backup without secrets. An administrator's list names each file left out, flagged or failed on; anyone else's, and the audit log they read, says only which store and how many. An instance database whose values looked like a key had them masked, and says so; a database table it could not read for a key (binary data) or a search index it could not rebuild is left out and listed by name. A list longer than the export keeps ends with "and N more", counted but not listed. The flagged files carried as they are, are the operator's own files, uploads or chats, hosted sites (an agent-built site's minified bundle often holds a string that only looks like a key), and the vendored packages (`node_modules`) of installed plugins and hooks, listed once per package (a folder with a `package.json`; anything else there is listed per file), carried on purpose and flagged, never blocked; say what the files are and let the operator decide whether that matters for where they keep the backup. A key found in the instance's own settings is different: it is redacted, or, in any other store the instance itself writes (a plugin's or a hook's own code and state included, and any file with a second name elsewhere), the backup fails and names where it was. The `backup_status` tool counts the warnings as `warningCount`.

A backup's `status` in the `backup_status` tool is `building`, `ready`, `failed` or `expired` (its 24 hours passed and the files are gone: prepare it again). While it is prepared it is `preparing` (started and being sized), `packing`, `waitingForDownload` (preparing two at a time, and waiting for a part to be downloaded or moved), `finishing`, then `done` or `failed`. Each part is `preparing`, `ready`, `downloaded`, `moved` or `deleted`.

## Restore tab

**Pull from another Easy** first: a paste field and **Pull**. Below it, **Or restore from files**: the drop zone ("Drop the backup files here", or "Choose the backup files" on a phone) with **Choose files**. Both lead to the same preview, **Restore**, the restart and **Go live**, and `?import=<id>` on this route opens one import at its current state. **Import chosen items** is Restore's other mode, at `/admin/backups/restore/chosen`: "Choose a backup to import from", then the merge review.

## What a backup of everything carries

Everything of the operator's: projects, agents with their workspaces, files and skills, shared skills, chats with their uploads, jobs, flows, Memory Spaces, scheduled tasks and contact lists; and the instance itself: settings, branding, UI preferences, usage history, messaging channel set-up and allow-lists, webhooks, phone lines, plugins and scheduled task history. With **Include secrets**, also connected accounts and logins, browser sign-ins, API keys, environment variables, vault items, hosted sites (a site's link lets anyone in) and secret providers (one can run a program); without, vault items are listed by name for the checklist, and a restore keeps the new instance's own environment variables as they are. What a browser downloads or rebuilds by itself (its on-device models, downloaded components and page caches) is never carried. A Memory Space whose folder is not a registered Workspace has nowhere to be restored into, so the backup leaves it out and lists it with what it skipped, rather than failing.

What stays with each instance: its paired browsers and computers, its own address and network settings, the vault's encryption keys and the credentials the platform manages. Search indexes are rebuilt, not carried. Programs installed on the instance are listed on the checklist, not copied. A chat that came in over a messaging channel arrives as a web chat. Links bound to the old address (connections to agents on other instances, webhook URLs, sign-in return addresses, hosted-site addresses) come across only when the new instance keeps the same address; otherwise they appear on the checklist.

## The "..." menu

| Section | Route | For |
|---|---|---|
| Projects | `/admin/backups/projects` | One project or all, with its agents, workspaces, Memory Spaces, flows, jobs, scheduled tasks and contact lists; chats are an option that starts off |
| Agents | `/admin/backups/agents` | Chosen agents; private skills, workspace files and secrets are options |
| Skills | `/admin/backups/skills` | The shared skill library and the operator's notes on built-in skills; the one section without a project |
| Flows and Jobs | `/admin/backups/flows-jobs` | Chosen flows and jobs, with the workspaces, agents and flow providers they need |
| Workspaces | `/admin/backups/workspaces` | Workspace records, optionally with their files |
| Memory Spaces | `/admin/backups/memory-spaces` | Memory Spaces with their settings, access rules and content; Fold credentials never travel |
| Scheduled Tasks | `/admin/backups/scheduled-tasks` | Task definitions; one needing a delivery account arrives disabled until reconnected |
| Contacts | `/admin/backups/contacts` | Whole contact lists with their contacts and channel addresses |
| Chats | `/admin/backups/chats` | Whole conversations with their uploads, title, project and linked runs |
| Import chosen items | `/admin/backups/restore/chosen` | Bring chosen items from any backup into this instance as it is, reviewing exactly what it adds or changes first |

Lists page in as they scroll and search on the server; select all selects everything that matches, however many.

## Import chosen items (explain these)

- **Project scope and resource choice are separate.** Choosing a project limits which resources are eligible; the operator still chooses the types and items. All projects keeps shared resources once while keeping each membership.
- **Three kinds of skill, two travel.** The shared library travels from Skills. An agent's private skills travel only with that agent when selected. Built-in skills never travel; only the operator's notes on them do.
- **It keeps what is here by default.** New items are created, a clash keeps the copy here unless overwrite is chosen, and keeping an existing item does not add it to a project. Required dependencies join the plan, map to a compatible item here, or show as blockers.
- **Projects are mapped before anything is written.** Source Default maps to Default here, exact ids map automatically, same-name matches ask, and unmatched projects propose creation (or an existing project chosen instead). A project any chosen item belongs to comes across, created when it is not here, even when every one of those items is kept as it is here and not added to it; its own home Workspace, when that is already here, becomes its home again. A project whose home is mapped onto a Workspace here that is not added to it cannot be created as chosen: the plan shows it as a blocking item (`project_home_unlinked`) and **Import** stays off until "add to project" is ticked on that home, or "Don't map it" makes a new one. The reviewed plan names each project it creates, and a project row says "Will be created" only when the plan does. Memberships are written last.
- **Items the backup cannot restore are named first**, each with why; everything else is offered as usual (the `backup-restore` skill has the reasons).
- **Paths and credentials belong to this instance.** Imported workspaces and Memory Spaces get safe paths here. Fold tokens, provider credentials and delivery account sign-ins never travel.
- **Fold sources are matched, not recreated.** A project's knowledge-source connection is restored only when the source has one clear match here; a missing or ambiguous one is named in the plan, and the operator reconnects it afterwards.
- **Every part is still needed**, even to import a few items.
- **An archive from before projects asks for one target project**, and places all its project-linked items there.

## Coverage

Informational, with one read-only tool. The operator presses every button on this page, behind their password; the `backup_status` tool shows backups, moves and imports with links to the exact place. Explain, then point them at the tab or section they need.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Providers -- `/admin/providers`
- Messaging -- `/admin/channels`
- Vault -- `/admin/vault`
- Storage on Resources -- `/admin/resources#disk`
- Fold -- `/admin/fold`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.
