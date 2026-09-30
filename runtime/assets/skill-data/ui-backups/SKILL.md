---
name: ui-backups
description: "The Backups page (/admin/backups): Backup and Restore tabs for the whole instance (Move to another Easy, Download backup, Pull from another Easy, drop files) and a ... menu of per-type sections, Import chosen items and the audit log. Load when the operator asks about this page."
tags: [backups, backup, restore, export, import, move, pull, download, download-all, include-secrets, passphrase, protect-with-a-passphrase, estimate, parts, manifest, last-backup, project-bundle, projects, agents, skills, flows-jobs, workspaces, memory-spaces, scheduled-tasks, contacts, chats, import-chosen-items, merge, keep, overwrite, audit-log, informational]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F4E6"
disable-model-invocation: true
---

# Backups (/admin/backups)

Two tabs and a "..." menu. **Backup** (`/admin/backups`) prepares one backup of the whole instance; **Restore** (`/admin/backups/restore`) brings one in. The "..." menu beside the tabs (a sheet on a phone) opens the finer sections, each its own route. Both tabs work on a phone, with a note on size.

Which way fits a request, and the rules that cut across every way (fresh, secrets, the passphrase, storage, what agents may do), are in the `backup-router` skill. Moving by code is the `backup-move` skill; the Restore tab's states and everything after a restore are the `backup-restore` skill.

## Backup tab

- An estimate ("About 4.2 GB in 9 parts") and a **Last backup** line.
- **Include secrets** reveals the passphrase, its confirmation, a strength meter and "If you lose this passphrase, the backup cannot be opened". With it off, **Protect with a passphrase** is offered instead.
- **Move to another Easy**, first: prepares the backup and shows the move code (the `backup-move` skill).
- **Download backup**: prepares the same backup as links, one per part and the manifest last.
  - With room for the whole backup: "Preparing your backup: part 4 of about 9", then "Your backup is ready: 9 parts, 4.3 GB. The links work for 24 hours." Each link shows its size, and a tick once downloaded. **Download all** downloads each link in turn through the browser.
  - Without room: "This instance hasn't room to keep the whole backup, so it prepares two parts at a time." The page stays open meanwhile; each link appears when its part is ready and goes once it is downloaded, and **Download all** follows them.
  - A broken download resumes where it stopped. Keep every part and the manifest together, named as downloaded.
  - If even two parts do not fit, the tab refuses before starting and gives the numbers.

A backup's `status` in the `backup_status` tool is `building`, `ready`, `failed` or `expired` (its 24 hours passed and the files are gone: prepare it again). While it is prepared it is `packing`, `waitingForDownload` (preparing two at a time, and waiting for a part to be downloaded or moved), `finishing`, then `done` or `failed`. Each part is `preparing`, `ready`, `downloaded`, `moved` or `deleted`.

## Restore tab

**Pull from another Easy** first: a paste field and **Pull**. Below it, **Restore from files**: the drop zone with **Choose files**. Both lead to the same preview, restore, restart and **Go live**, and `?import=<id>` on this route opens one import at its current state.

## What a backup of everything carries

Everything of the operator's: projects, agents with their workspaces, files and skills, shared skills, chats with their uploads, jobs, flows, Memory Spaces, scheduled tasks and contact lists; and the instance itself: settings, branding, UI preferences, usage history, messaging channel set-up and allow-lists, webhooks, phone lines, hosted sites, plugins and scheduled task history. With **Include secrets**, also connected accounts and logins, API keys and vault items; without, vault items are listed by name for the checklist.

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
| Import chosen items | `/admin/backups/import` | Bring chosen items from any backup into this instance, in use or not |
| Audit log | `/admin/backups/audit` | Every backup, move, restore and Go live, with a Details link |

Lists page in as they scroll and search on the server; select all selects everything that matches, however many.

## Import chosen items (explain these)

- **Project scope and resource choice are separate.** Choosing a project limits which resources are eligible; the operator still chooses the types and items. All projects keeps shared resources once while keeping each membership.
- **Three kinds of skill, two travel.** The shared library travels from Skills. An agent's private skills travel only with that agent when selected. Built-in skills never travel; only the operator's notes on them do.
- **It keeps what is here by default.** New items are created, a clash keeps the copy here unless overwrite is chosen, and keeping an existing item does not add it to a project. Required dependencies join the plan, map to a compatible item here, or show as blockers.
- **Projects are mapped before anything is written.** Source Default maps to Default here, exact ids map automatically, same-name matches ask, and unmatched projects propose creation (or an existing project chosen instead). Memberships are written last.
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
