---
name: backup-router
description: "Back up, move or restore a whole Player One instance, or import chosen items into one: move to a new Player One by code, download a backup to keep, restore from files, and why a restore is refused, stuck or still paused. Use for backup, restore, migrate, move to another Player One, export everything."
tier: deferred
tags: [backup, backups, restore, move, migrate, migration, transfer, export, import, new-instance, move-code, pull, passphrase, secrets, go-live, fresh, download, archive, recovery, backup-status, storage, self-hosted, hosted]
metadata:
  player-one:
    emoji: "\U0001F4E6"
disable-model-invocation: true
---

# Backups, moves and restores

Everything happens on Admin > Backups, and the operator drives every step. **Backup** (`/admin/backups`) prepares one backup of the whole instance: **Back up now** offers two choices, **Download a backup** or **Move to another Player One**, and shows only the chosen one; **Restore** (`/admin/backups/restore`) brings one in, with **Pull from another Player One** first; **Log** (`/admin/backups/log`) lists what was done. The "..." menu beside the tabs holds the way back (**Back up or restore everything**), the finer sections (backing up chosen projects, agents, skills and the rest) and **Import chosen items** (`/admin/backups/restore/chosen`).

## Which way

One walk, first match wins; do not revisit.

1. **Moving to another Player One** (a new instance, a new provider, a bigger plan): **Move to another Player One** by code. The old instance's Backup tab prepares the backup and shows a one-time code; the new instance's Restore tab takes it under **Pull from another Player One**, shows what is coming and moves nothing until the operator starts the pull. Then the parts travel between the two instances by themselves, with nothing passing through the operator's computer. The old instance needs a public address for this. The `backup-move` skill.
2. **Moving, but Move is not offered or is refused** (the old instance has no public address, a part is too large to move, the new instance cannot reach the old one, or one side is on a release without Move): **Download a backup** on the old instance, then drop the files on the new instance's Restore tab. The `backup-move` skill says which refusal means this; the `backup-restore` skill takes it from the drop.
3. **Keeping a copy** (before a big change, or for peace of mind): **Download a backup** (into a folder in Chrome or Edge, or as one file in any browser), and keep every file somewhere safe. The links work for 24 hours. The `ui-backups` skill has the page.
4. **Restoring from files the operator already has**: the Restore tab's drop zone. The `backup-restore` skill.
5. **Bringing some things into an instance already in use** (one project, a few agents, some chats): **Import chosen items** in the "..." menu (`/admin/backups/restore/chosen`), the merge that keeps or overwrites item by item. The `ui-backups` skill.

## What cuts across all of them

- **A full restore goes only into a fresh instance.** Fresh means nothing beyond what a new instance starts with: no chats, agents, jobs, flows, scheduled tasks, contact lists, skills, Memory Spaces, projects or workspaces of the operator's own, and no connected accounts, API keys, vault items, hosted sites, agent-built tools, installed hooks or plugins, A2A pairings, webhooks, phone lines, team chat threads, model routing or provider connections the operator set up. Usage and logs do not count. A store the check cannot read (a locked vault, say) counts as not fresh. A full restore replaces only what a new instance starts with: the built-in agents (Main, General and the others) with their settings and files, the core Memory Spaces, the contacts in the Main list and the Default and Memory systems Workspaces, each with the backup's version, so the new instance is the old one again. Engram, which curates memory, is never touched: its agent, Workspace and memory stay the new instance's own. The review lists exactly which built-in items will be replaced before the operator confirms, and so does the pull's confirm screen. Beyond those a restore replaces nothing, and it has no undo, which is why the rule is strict. When the check refuses (`not_fresh`), it names what it found, and the ways on are a new instance for the full restore, or **Import chosen items** to merge into this one. If what it found is only something the operator made while trying the new instance out, removing it is their decision; never suggest it for anything else.
- **Secrets are chosen at backup time.** **Include secrets** carries connected accounts, logins, API keys and vault items, and makes a passphrase mandatory: every part is encrypted with it. Without secrets the backup still holds every chat, contact and file, so **Protect with a passphrase** is offered and worth using. The passphrase is kept nowhere, on neither instance and not by the provider: **a lost passphrase is a lost backup**, and nobody can open it. A backup without secrets restores with a Finish setting up checklist of what to reconnect and re-enter by hand. Either way, a file of the operator's own that looks like it holds a password or key (a workspace file, an upload, a chat) is included as it is and flagged as a warning, never blocked; a key found in the instance's own settings fails the backup, which names where it was.
- **The password check.** A backup with secrets, issuing a move code, pulling and every restore ask for the operator's password again. `reauth_required`: enter it. `reauth_failed`: it was wrong, try again. `reauth_locked`: five wrong passwords lock it for 15 minutes, then try again. `reauth_unavailable`: the connection has no signed-in administrator, as with a token-only or command-line client or a user who is not an administrator, so sign in to the web UI as an administrator to do this.
- **A full restore restarts Player One once and arrives paused**: messaging channels, scheduled tasks, flow triggers, webhooks and phone lines wait for **Go live**. The old instance is stopped first, because two instances on one bot, WhatsApp session or mailbox fight over every message, fire every schedule twice and lose a sign-in. The `backup-restore` skill has the detail.
- **Hosted or self-hosted.** Sending a move needs the old instance to have a public HTTPS address. A hosted instance has one; a self-hosted one on a home network or a laptop usually does not, and then Move is greyed out with "This instance has no public address, so another Player One can't pull from it. Download a backup instead." Receiving a move needs only that the new instance can reach the old one. Both sides need a release that has Move; an older instance can only download.
- **Storage.** A backup is prepared on the instance's own disk. With room for the whole backup every part is ready at once; without it the instance prepares two parts at a time and deletes each once it is downloaded or moved, so each part is downloaded as it appears, and one that fails to save means starting the backup again. If even two parts do not fit, Backup refuses before starting and gives the numbers. A restore needs roughly the restored data plus a couple of parts free. A hosted instance's storage is set by its provider, and only the provider can raise it: the operator asks them. A self-hosted operator frees disk space. The `oc_resource_status` tool shows the disk.

## What you may do

Explain, diagnose and link. Starting a backup, issuing or pasting a move code, typing a passphrase, restoring and pressing **Go live** are the operator's own, on the page, behind their password. Say so plainly when asked to do one, and link them to the exact place. Never ask for a passphrase or a move code in a chat. If a code is pasted into one, tell them to revoke it on the old instance's Backup tab and issue a new one; a passphrase pasted into one should not be used for the next backup.

The `backup_status` tool reads what is happening: recent backups and moves, recent imports with their phase, what blocks a restore (`blockers`), what an import waits for from the operator (`errorCode`), the items it cannot restore (`unrestorable`, a page at a time), where a pull is (`pullState`) and why it stopped (`pullRefusal`), how many items wait for Go live (`hold`), the Finish setting up checklist and the audit tail, each with a `link` to the exact page, import or audit log. Read it before guessing, give the link as a readable label, and pass `importId` for one import. It never returns a passphrase, a code or a download link.

## Where next

| The question | Skill |
|---|---|
| Moving by code: issuing and pasting the code, its hour, revoking, a move or pull refused or stuck, stopping the old instance | `backup-move` |
| Restoring from files or a pull: a refused or failed restore, the restart, Go live, the Finish setting up checklist, reindexing | `backup-restore` |
| The page itself: the three tabs, Download a backup, the "..." sections, Import chosen items, the Log | `ui-backups` |
| Something broken after the restore that is not about the restore | `heal` |
