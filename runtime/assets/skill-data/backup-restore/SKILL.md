---
name: backup-restore
parent: backup-router
description: "Restoring a backup from files or a pull, and after it: every Restore tab state and preview blocker with its fix, the one restart, arriving paused and Go live, the Finish setting up checklist and reindexing. Load when a restore is refused, stuck or failed, or channels stay silent after one."
tier: deferred
tags: [restore, restoring, drop-zone, choose-files, parts, manifest, passphrase, wrong-passphrase, missing-part, damaged, check-again, cannot-restore, not-fresh, instance-in-use, wont-fit, too-new, too-old, restart, restarting, paused, go-live, silent-bot, checklist, finish-setting-up, reconnect, reindex, needs-attention, failed, not-encrypted, plugins, hooks, hosted-apps, api-keys, left-behind]
metadata:
  player-one:
    emoji: "\U0001F6DF"
disable-model-invocation: true
---

# Restoring a backup

Restore tab (`/admin/backups/restore`). The parts arrive by the drop zone or by a pull (the `backup-move` skill); from there every restore runs the same way. `/admin/backups/restore?import=<id>` opens one import at its current state, and it is the `link` the `backup_status` tool gives for each import.

## Dropping the files

One drop zone, and a **Choose files** button that does everything a drop does (the way on a phone or by keyboard). Drop the single file from **Download as one file** (`export-<id>.tar`) on its own, or every part at once or a few at a time, in any order: `export-<id>-part-001.zip` onwards, `.zip.age` when encrypted. Drop the manifest file too (`export-<id>.master-manifest.json`, `.json.age` when encrypted, the last link on the old instance's download list), and every part is checked against it. The single file's parts and manifest are read out of it in the browser and go on exactly as if dropped one by one; a single file cut short names what is missing. The note that comes with a backup (`export-<id>-info.txt`, or `info.txt` inside the single file) is for people and is passed over. An unencrypted part is recognised even when renamed. An encrypted part is recognised by its file name until the passphrase is in and by its own contents after, so keep encrypted parts named as downloaded when they go in first. The passphrase can come before the parts, after them or between them: the restore reaches "every part is in" either way.

The last part uploads first, so the instance knows what is coming before gigabytes move. Each part shows its progress and can be paused, cancelled, or resumed by dropping the same file again. Keep the page open while uploading. Once every part is in, checking and restoring run on the instance: the page can be closed, and the import's link brings it back where it was.

| What the page shows | Why | What to do |
|---|---|---|
| Wrong file ("isn't part of an Arc backup") | Not a backup part: another zip, one zip holding all the parts, a `.tar` with folders, links or anything but Arc's own files in it, or the manifest alone | Drop the part files themselves, or the single file exactly as downloaded; unzip a zip of parts first |
| Missing part | Some part numbers have not arrived, and the page names them | Drop those; if they are lost, download them again on the old instance while its links last (24 hours), or prepare a new backup there |
| Duplicate ("already here") | The same part twice | Nothing; one copy is used |
| Damaged part | A part does not match the backup's checksums | Download that part again on the old instance and drop it again |
| Two different backups | Parts from two backups | Keep one set; the backup's id is in every part's name |
| Passphrase needed | The backup is encrypted, or Arc restarted mid-restore and forgot it (a passphrase is only ever held in memory) | The operator types it; a wrong one is refused in about a second, before the upload. After a restart the page asks again in place and carries on with the parts already sent; nothing is dropped again |
| Won't fit | Not enough free space, with the numbers | Free space, or ask the provider for more storage |
| Too new | The backup is from a newer Arc | Update this instance first |
| Too old | The backup is too old for this Arc to bring up to date | Update the old instance and back it up again, or **Import chosen items** |
| Instance in use | Not fresh, naming what it already has by kind under Your work, Accounts and keys, Things added to Arc, and Settings and history | Go on with the old instance, or **Import chosen items** on the same files; a new instance may be refused too (the `backup-router` skill says why) |
| The backup couldn't be checked | Reading the backup stopped, with the reason (the import is back at `staged`, with its `error`). A project whose home Workspace in the backup is missing or damaged stops it, and the reason names the project | **Check again**: every part is still there. If it stops the same way, start over with a fresh copy of the backup, or make a new backup on the old instance |

Then it moves through uploading, checking, the preview ("Ready to restore"), **Restore** with the password, restoring, restarting and done, or "The restore stopped". **Import chosen items** (`/admin/backups/restore/chosen`, also in the "..." menu, and offered on the page when the instance is in use or the backup is too old) takes the same files to the merge review instead.

## What stops a restore

The preview lists what blocks it; the `backup_status` tool gives each as `blockers[].code`, with the numbers in `detail`.

| Code | Plain words | Fix |
|---|---|---|
| `missing_parts` | Parts of this backup have not arrived (the detail lists them) | Drop them; a pull fetches them by itself unless it was refused |
| `foreign_part` | A part belongs to a different backup | Remove it and drop the right one |
| `integrity` | A part is damaged: it does not match the backup's own checksums | Download that part again on the old instance and drop it again, or pull again with a new code |
| `integrity`, on the instance part (`detail.instanceOnly`, with `detail.problems`) | "This backup asks to change parts of Arc that a restore never touches, so it can't be restored whole" (for example this instance's own sign-ins or keys, or a store Arc does not carry), or it says it carries secrets but its parts are not encrypted | Arc never makes such a backup, so treat it as changed by someone: restore only a backup the operator made. **Import chosen items** can still bring its chats, agents and other items |
| `passphrase_required` | The backup is encrypted and not yet unlocked | The operator types the passphrase on the Restore tab |
| `wrong_passphrase` | The passphrase does not open it | Check capitals, spaces and keyboard layout, then try again. Nobody can recover a lost passphrase: if it is lost, make a new backup on the old instance, if it still exists |
| `too_new` | The backup is from a newer Arc than this instance | Update this instance (a hosted one: the provider does it), then restore again |
| `too_old` | The instance part is too old for this Arc to bring up to date | Update the old instance, back it up again and restore that; or **Import chosen items**, which brings the items without the instance part |
| `not_fresh` | "A full restore needs a new, empty instance", then what this one already has, each kind by name ("12 chats and 3 agents", "808 team chat threads") | Go on with the old instance, or **Import chosen items** to merge into this one; what counts as fresh, and why a new instance may be refused too, is in the `backup-router` skill |
| `wont_fit` | Not enough free space (needed against free, in the detail) | Free space, or ask the provider for more storage; a restore needs roughly the restored data plus a couple of parts |
| `check_failed` | "Arc could not check that this instance can take this backup": the space, fresh or passphrase check could not run (`detail.check`, with `detail.message`), so nothing may start | Try again in a moment; if it persists, restart Arc and try again. Arc never starts a pull past a check that did not run |

The `backup_status` tool gives what the fresh check found in the `not_fresh` blocker's `detail.findings[]`: an item type in `area.entityType`, or a store in `area.store`, each with a `count` and a few `examples`:

| `area.store` | What the operator has here |
|---|---|
| `channels` | Messaging channel accounts |
| `providerAccounts` | AI provider accounts (sign-ins and keys for model providers) |
| `providerConnections` | Providers they set up themselves |
| `apiKeys` | API keys they issued |
| `vaultItems` | Items in the vault |
| `a2aPairings` | Paired Arc instances |
| `webhookEndpoints` | Webhooks |
| `phoneLines` | Phone lines |
| `hostedSites` | Hosted sites |
| `dynamicTools` | Tools their agents built |
| `installedHooks` | Installed hooks |
| `installedPlugins` | Installed plugins |
| `teamChat` | Team chat threads |
| `modelRouting` | Model routing settings |
| `teams` | Teams of agents they made |

`reauth_unavailable` when restoring means the connection has no signed-in administrator: sign in to the web UI as an administrator to do this. The other re-check refusals are in the `backup-router` skill.

## What the preview shows

"Ready to restore" lists what is in the backup, then:

- **Not encrypted**: when the parts are not encrypted the preview says "This backup is not encrypted, so it could have been changed. Only restore a backup you made." Arc reads this from the parts themselves, not from what the backup says about itself. An encrypted backup cannot be changed without its passphrase.
- **This restore brings**: what runs code or lets others in, with how each arrives. The `backup_status` tool gives each as `preview.brings[]` with `kind`, `count`, a few names in `examples`, and `arrival`: `paused` (switched off until Go live), `live` (on as soon as Arc restarts) or `notRestored` (set up again afterwards). Walk the operator through anything they do not expect before they press **Restore**.

| Kind | What it is | How it arrives |
|---|---|---|
| `plugins` | Plugins installed on the old instance, and plugins in a Workspace's own plugin folder | Kept aside, put in place at Go live, which restarts Arc so they load |
| `hooks` | Hooks installed on the old instance, and its hook switches (incoming hooks, event hooks) | Installed hooks as plugins; the switches arrive off and Go live turns them on |
| `hostedApps` | Apps the old instance hosted | They do not start until Go live; each one's public address stays with the old instance (the checklist says which) |
| `mcpServers` | MCP servers in the settings | Live |
| `execPermissionMode` | The permission mode for running commands | Live; check it is the mode the operator wants here |
| `apiKeys` | API keys, including coding-harness keys (only with secrets) | Revoked: a key from a backup never opens this instance. Issue new ones afterwards |
| `a2aPairings` | Connections to agents on other instances | Paused until Go live when this instance has the old one's address; otherwise they stay behind, to pair again |
| `secretProviders` | Secret providers that run a program on this instance to fetch a secret (only with secrets) | Not run until Go live, which restarts Arc so the settings that use them come on |

- **This restore replaces built-in items**: what this instance started with that the backup's versions replace, by group, said before the operator confirms, and shown only when nothing blocks the restore (a fresh target; while a check blocks, the blockers take its place): "Agents: Main and General, with their settings and files", "Memory: ..." (the core Memory Spaces), "Contacts: everyone in the Main list", "Workspaces: Default and Memory systems, with their files", then "Engram stays as it is here." The password ask repeats it. A full restore always brings the old instance's built-in items across in place of the new instance's own, so the new instance is the old one again; a fresh instance holds nothing else for it to replace. Engram's agent, Workspace and memory are never written. There is no keeping one of them in a full restore: walk the operator through the list before they press **Restore**. The `backup_status` tool does not carry this list; the page shows it.
- **The old Arc**: with secrets in the backup, the page says above **Restore everything** "If the old Arc is still running, stop it before you restore. Two running Arcs with the same accounts can sign each other out."
- **Can't be restored**: items the backup lists whose own file it cannot use; the restore leaves them out and brings everything else, and anything that needs one shows as missing something it needs. The page names each (at most 200, then a count) with its problem: `missing_file` (the file is not in the backup), `checksum_mismatch` (the file was changed after the backup was made), `too_large` (larger than a restore reads) or `unsafe_path` (it names a place outside the backup). The `backup_status` tool lists them as the import's `unrestorable.items[]` (`type`, `id`, `name`, `problem`) with `unrestorable.total`; 50 come per call, and passing `unrestorable.nextCursor` back as `unrestorableCursor` with the `importId` gives the next ones. One or two such items are usually a fault in the backup; many, or a changed file, mean the backup is not as it was made, so restore only a backup the operator made. To bring a missing item, make a new backup on the old instance.
- **Left behind at the old instance**: stores the old instance had that Arc does not yet know how to move safely (`preview.leftBehind`, as `root:path` or `config:key`, at most 200 by name; `preview.leftBehindCount` counts them all). They were not in the backup. If one matters, the operator copies it by hand, or asks for help to find what it is.

## The passphrase when restoring

An encrypted backup asks for its passphrase on the Restore tab ("Arc checks it before any part is sent"). When it is refused, the page says why:

| Code | Plain words | Fix |
|---|---|---|
| `passphrase_required` | No passphrase was entered | Enter the backup's passphrase |
| `wrong_passphrase` | It does not open this backup | Check capitals, spaces and keyboard layout, then try again. Nobody can recover a lost passphrase: make a new backup on the old instance, if it still exists |
| `too_many_attempts` | Ten wrong passphrases for this backup | Wait 15 minutes, then try again |
| `not_encrypted` | This backup is not encrypted | Nothing: it needs no passphrase |
| `no_part` | No part of the backup is here yet to check against | Add the parts first |
| `integrity` | A part is damaged, so the passphrase cannot be checked | Download that part again and drop it again |
| `unsupported` | Encrypted in a way this Arc cannot open | Update this instance, then try again |
| `invalid_request` | Arc could not check the passphrase | Start the restore again |

## Following a restore

The `backup_status` tool reports each import's `status`:

| Status | Means |
|---|---|
| `uploading` | Parts are arriving |
| `staged` | Every part is in. With an `error` and no preview, the check stopped: the page says why and offers **Check again** |
| `previewing` | Reading the backup, in the background |
| `previewed` | The preview is ready for the operator to review |
| `applying` | Restoring the items |
| `awaiting_restart` | The items are in and the instance's own files are staged; Arc restarts once |
| `applied` | Done. There is nothing to cancel: the instance refuses to (`already_applied`) |
| `failed` | Stopped, with the reason in `error`; nothing half-applied stays, unless `stoppedRestoreLeft` is set (below). It cannot be tried again from the same upload, because its parts were used up: fix the cause (usually a blocker above), then upload the backup again, or pull it again with a new code |
| `needs_attention` | Stopped with something to look at: undoing what was applied did not finish cleanly, some of the instance's own files could not be put in place at the restart, or the restart could not be scheduled. Do not retry: keep what the `backup_status` tool shows, audit rows included, and use the `bug-report` skill. What did come across is still paused, so the page offers **Go live** here too, and **Start over** only once it is live and `stoppedRestoreLeft` (below) isn't set: the instance refuses to cancel a restore that still holds anything, because nothing else would switch it back on |
| `cancelled` | The operator cancelled it |

When an import waits for the operator, `errorCode` says what: `passphrase_required` while its parts are encrypted, still to be read, and Arc holds no passphrase for them (none entered yet, or a restart forgot it). `unlockedBefore` beside it says which: present when the passphrase was entered before and a restart forgot it. The Restore tab asks for it in place, in first-time words unless `unlockedBefore` says it is asking again.

`stoppedRestoreLeft` on a `failed` or `needs_attention` import means that a full restore began and stopped, and that this Arc now refuses another full restore (`not_fresh`). The page then has **Close** in place of **Start over**: it only clears the restore from the page, whose address would bring it back after a reload. A new Arc may refuse the whole backup too (the `backup-router` skill says why), so don't send the operator to one. **Two Arcs with the same accounts running at once can sign each other out.** If the old Arc still exists: stop this one, then go on with the old one, started again if it was stopped; don't delete the old one. What was done here after **Go live** won't be on it. If only the backup file is left: keep the file and its passphrase outside this Arc, don't delete this Arc, and write to support. While items are still switched off (`hold.held` above 0), the operator can also keep this Arc: the old one is stopped, then **Go live** here; what didn't come across stays missing. The field is null while another full restore can start here, and when the only thing in the way is a store that can't be read just now. If an agent started the restore and the field is null, that agent can try again from the same chat; the page says so, with **Close**, because its own check counts that chat.

| `stoppedRestoreLeft` | What is here |
|---|---|
| `items` | The backup's items are saved, but its settings, accounts and account pools may be missing. The page leaves out the `chooseAccountPools` lines: the backup's pools aren't here to choose |
| `most` | Only some of the steps after the restart failed; `error` names them |
| `unknown` | Arc can't tell: a restart cut the restore short, undoing it did not finish, or the restart's outcome was not recorded. Projects, agents or files from the backup may be here |

And its `phase`, in order: `receiving`, `checking`, `previewing`, `applying`, `stagingInstance`, `restarting`, `reconciling` (recording the outcome, reconnecting search), `done`.

## The one restart

When the items are applied and the instance's own files are staged, Arc restarts once by itself: "Arc restarts once to put the restored settings in place. This page reconnects by itself." A self-hosted Arc started by hand, with nothing to start it again, cannot restart itself: the import waits at `awaiting_restart` until the operator restarts Arc, and that start finishes the restore. Every chat connection drops for that moment, this one included, so tell the operator before it happens and keep the reply short. The staged files go into place before anything opens, then everything is brought up to this Arc's version. A restart interrupted part-way is finished by the next start. If the page has not come back after several minutes, the `heal` skill is next.

## Arriving paused, then Go live

Messaging channels, scheduled tasks, flow triggers, webhooks, phone lines, hooks, hosted apps, installed plugins and hooks, A2A pairings and secret providers that run a program arrive switched off, and the restore records which of them were on at the source. Until **Go live** the instance works in the web UI but answers no channel (not even a bot whose token is only in the environment), fires no schedule, takes no webhook or hook call, starts no hosted app (not even when an agent asks), lets no paired instance in and runs no secret provider's program, so settings that take their key from one stay off: that is the answer to "why is my bot silent after the restore". `hold.held` in the `backup_status` tool's answer counts what is waiting. The Done screen lists them by kind and says "If the old Arc is still running, stop it before you press Go live" (the `backup-move` skill says why). **Go live** switches on exactly what was on at the source, nothing more, then starts every channel and hosted app. It is the operator's button, except after an agent's full restore (the `import-export` skill): that one goes live by itself once applied, and one that ends in `needs_attention` stays held.

What the hold records, by `kind`: `channelAccount`, `scheduledTask`, `flowTrigger`, `webhook`, `phoneLine`, `hooks` (the incoming-hooks and event-hooks switches), `hostedApp`, `installedCode` (a plugin or hook kept aside until Go live, including a plugin from a Workspace's own plugin folder), `secretProvider` (a secret provider that runs a program) and `a2aGrant` (a connection to an agent on another instance, pending until Go live).

Go live always releases the hold, even when something could not be switched on: it lists those (`failed` in its answer, and the import's `error`), and the operator switches them on by hand. A restored plugin whose name is already installed here is one of them: the one here is kept, never overwritten.

When the restore brought plugins, hooks, event hooks or secret providers that run a program, Go live answers `restarting` and the page says "Arc restarts once when you go live, so the restored plugins and hooks load. This page reconnects by itself." Every chat connection drops for that moment, as at the restore's own restart. Hooks from a backup without secrets have no token, so they stay off after Go live, with a checklist line: turning them on without one would stop Arc starting.

A channel still silent after Go live needs its account reconnected, which the checklist names.

## The Finish setting up checklist

The Done screen shows the counts restored against the counts in the backup, then **Finish setting up**: what the restore could not finish. The `backup_status` tool gives the same lines with `kind`, `done` and `link`. Send the operator to a line's own link when it has one, and otherwise to the page this table names.

| Kind | Means | Where it is fixed |
|---|---|---|
| `goLive` | Channels and schedules are paused | **Go live** on the Done screen, after the old instance is stopped |
| `chooseAccountPools` | The backup doesn't say which account pools a project allows, because they couldn't be read when it was made ("Choose the account pools of ..."). Until the operator chooses, that project's chats use connected accounts only where the operator picked a pool for the chat. The voice-call plugin's phone line still uses Default Pool unless its `responsePoolId` names another pool. | The project's **Advanced** tab, **Account pools**: the operator chooses and saves |
| `reconnectAccount` | A provider or connected account needs signing in again | Admin > Accounts & Pools (`/admin/accounts`), or the account's own page |
| `reconnectChannel` | A messaging channel needs its token or pairing again | Admin > Connections (`/admin/connections`) |
| `webhookUrl` | The instance's address changed, so this webhook's URL did (the detail gives the new one); or "Webhooks were not included; create them again." (a backup without secrets); or "Hooks stay off until they have a token" | Paste the new URL into the service that calls it, or create the webhooks again, on Admin > Webhooks (`/admin/webhooks`). Phone lines' provider URLs change the same way, on Admin > Phone lines (`/admin/phone-lines`). Hooks need a token set before they can be turned on |
| `reenterVaultItem` | A vault item came across by name only ("Re-enter ... in the vault"): the backup was made without secrets | Enter it again by hand on Admin > Vault (`/admin/vault`). It is a new item with a new id, so whatever used the old one stays switched off and reported until it is pointed at the new one, usually by reconnecting that account or channel. With secrets included, vault items come across with their ids and nothing needs re-entering |
| `signInDevices` | Paired browsers and Sidekick computers stay with the old instance | Pair them again; Admin > Devices (`/admin/devices`). The operator doing the restore stays signed in |
| `reissueApiKey` | API keys did not come across, or came across revoked ("Issue a new key in place of ...") | New keys on Admin > API keys (`/admin/api-keys`), then update the apps and coding harnesses that use them |
| `rePairA2a` | Connections to agents on other instances belong to the old address, so they stayed behind | Connect again on Admin > Sharing, under Pairing (`/admin/agent-sharing/pairing`) |
| `installedTools` | Programs installed on the old instance are listed, not copied | Install again what is still needed; you may help with that |
| `restartForPlugins` | Restored plugins load after one more restart | **Restart runtime** on Admin > Runtime (`/admin/gateway`) |
| `reindexing` | Search is being rebuilt, with progress in the detail | Nothing; see below |
| `customDomain` | The custom domain, or a hosted app's public address ("Give the hosted app at ... a public address here"), still points at the old instance | Moving a domain is the provider's job: the operator asks them. A hosted app gets a new address when it is hosted again |

## Reindexing

Search is rebuilt, not carried. After the restart every workspace and Memory Space is connected to Fold again and indexed, and chat search is rebuilt from the chats. Answers grow more complete as it runs, and nothing is lost meanwhile. Fold reads and summarises every indexed file again, which spends model tokens and takes from minutes on a small instance to hours on a large one; the Fold page (`/admin/fold`) shows its progress.

## Into an instance in use

A full restore never goes into an instance in use. **Import chosen items** (`/admin/backups/restore/chosen`, also in the "..." menu) takes the same files without the instance part and merges item by item: new items are created, a clash keeps what is here unless the operator picks overwrite (built-in agents, Memory Spaces and the Main list included), and nothing is replaced wholesale. There is no undo. The `ui-backups` skill has the page.
