---
name: backup-restore
parent: backup-router
description: "Restoring a backup from files or a pull, and after it: every Restore tab state and preview blocker with its fix, the one restart, arriving paused and Go live, the Finish setting up checklist and reindexing. Load when a restore is refused, stuck or failed, or channels stay silent after one."
tier: deferred
tags: [restore, restoring, drop-zone, choose-files, parts, manifest, passphrase, wrong-passphrase, missing-part, damaged, not-fresh, instance-in-use, wont-fit, too-new, too-old, restart, restarting, paused, go-live, silent-bot, checklist, finish-setting-up, reconnect, reindex, needs-attention, failed]
metadata:
  easy:
    emoji: "\U0001F6DF"
disable-model-invocation: true
---

# Restoring a backup

Restore tab (`/admin/backups/restore`). The parts arrive by the drop zone or by a pull (the `backup-move` skill); from there every restore runs the same way. `/admin/backups/restore?import=<id>` opens one import at its current state, and it is the `link` the `backup_status` tool gives for each import.

## Dropping the files

One drop zone, and a **Choose files** button that does everything a drop does (the way on a phone or by keyboard). Drop every part at once or a few at a time, in any order: `export-<id>-part-001.zip` onwards, `.zip.age` when encrypted. Drop the manifest file too (`export-<id>.master-manifest.json`, `.json.age` when encrypted, the last link on the old instance's download list), and every part is checked against it. An unencrypted part is recognised even when renamed; an encrypted part is recognised only by its file name until the passphrase unlocks it, so keep encrypted parts named as downloaded.

The last part uploads first, so the instance knows what is coming before gigabytes move. Each part shows its progress and can be paused, cancelled, or resumed by dropping the same file again. Keep the page open while uploading. Once every part is in, checking and restoring run on the instance: the page can be closed, and the import's link brings it back where it was.

| What the page shows | Why | What to do |
|---|---|---|
| Wrong file ("isn't part of an Easy backup") | Not a backup part: another zip, one zip holding all the parts, or the manifest alone | Drop the part files themselves; unzip a zip of parts first |
| Missing part | Some part numbers have not arrived, and the page names them | Drop those; if they are lost, download them again on the old instance while its links last (24 hours), or prepare a new backup there |
| Duplicate ("already here") | The same part twice | Nothing; one copy is used |
| Damaged part | A part does not match the backup's checksums | Download that part again on the old instance and drop it again |
| Two different backups | Parts from two backups | Keep one set; the backup's id is in every part's name |
| Passphrase needed | The backup is encrypted | The operator types it; a wrong one is refused in about a second, before the upload |
| Won't fit | Not enough free space, with the numbers | Free space, or ask the provider for more storage |
| Too new | The backup is from a newer Easy | Update this instance first |
| Too old | The backup is too old for this Easy to bring up to date | Update the old instance and back it up again, or **Import chosen items** |
| Instance in use | Not fresh, naming what was found | A new instance, or **Import chosen items** on the same files |

Then it moves through uploading, checking, the preview ("Ready to restore"), restoring, restarting and done, or failed. From **Import chosen items** the preview is the merge review instead.

## What stops a restore

The preview lists what blocks it; the `backup_status` tool gives each as `blockers[].code`, with the numbers in `detail`.

| Code | Plain words | Fix |
|---|---|---|
| `missing_parts` | Parts of this backup have not arrived (the detail lists them) | Drop them; a pull fetches them by itself unless it was refused |
| `foreign_part` | A part belongs to a different backup | Remove it and drop the right one |
| `integrity` | A part is damaged: it does not match the backup's own checksums | Download that part again on the old instance and drop it again, or pull again with a new code |
| `passphrase_required` | The backup is encrypted and not yet unlocked | The operator types the passphrase on the Restore tab |
| `wrong_passphrase` | The passphrase does not open it | Check capitals, spaces and keyboard layout, then try again. Nobody can recover a lost passphrase: if it is lost, make a new backup on the old instance, if it still exists |
| `too_new` | The backup is from a newer Easy than this instance | Update this instance (a hosted one: the provider does it), then restore again |
| `too_old` | The instance part is too old for this Easy to bring up to date | Update the old instance, back it up again and restore that; or **Import chosen items**, which brings the items without the instance part |
| `not_fresh` | "A full restore needs a new, empty instance. This one already has 12 chats and 3 agents." | A new instance, or **Import chosen items** to merge into this one; what counts as fresh is in the `backup-router` skill |
| `wont_fit` | Not enough free space (needed against free, in the detail) | Free space, or ask the provider for more storage; a restore needs roughly the restored data plus a couple of parts |

`reauth_unavailable` when restoring means the connection has no signed-in user: sign in to the web UI with your password to do this.

## Following a restore

The `backup_status` tool reports each import's `status`:

| Status | Means |
|---|---|
| `uploading` | Parts are arriving |
| `staged` | Every part is in |
| `previewing` | Reading the backup, in the background |
| `previewed` | The preview is ready for the operator to review |
| `applying` | Restoring the items |
| `awaiting_restart` | The items are in and the instance's own files are staged; Easy restarts once |
| `applied` | Done |
| `failed` | Stopped, with the reason in `error`; nothing half-applied stays. The fix is usually one of the blockers above, and a new attempt starts on the Restore tab |
| `needs_attention` | Stopped, and undoing what was applied did not finish cleanly. Do not retry: keep what the `backup_status` tool shows, audit rows included, and use the `bug-report` skill |
| `cancelled` | The operator cancelled it |

And its `phase`, in order: `receiving`, `checking`, `previewing`, `applying`, `stagingInstance`, `restarting`, `reconciling` (recording the outcome, reconnecting search), `done`.

## The one restart

When the items are applied and the instance's own files are staged, Easy restarts once by itself, and the page says so and reconnects on its own. Every chat connection drops for that moment, this one included, so tell the operator before it happens and keep the reply short. The staged files go into place before anything opens, then everything is brought up to this Easy's version. A restart interrupted part-way is finished by the next start. If the page has not come back after several minutes, the `heal` skill is next.

## Arriving paused, then Go live

Messaging channels, scheduled tasks, flow triggers, webhooks and phone lines arrive switched off, and the restore records which of them were on at the source. Until **Go live** the instance works in the web UI but answers no channel, fires no schedule and takes no webhook call: that is the answer to "why is my bot silent after the restore". `hold.held` in the `backup_status` tool's answer counts what is waiting. Stop the old instance first (the `backup-move` skill says why), then **Go live** on the Done screen switches on exactly what was on at the source. It is the operator's button.

A channel still silent after Go live needs its account reconnected, which the checklist names.

## The Finish setting up checklist

The Done screen lists what the restore could not finish, with the counts restored against the counts in the backup. Each line links to where it is fixed; the `backup_status` tool gives the same lines with `kind`, `done` and `link`, so send the operator to the line's own link.

| Kind | Means | Where it is fixed |
|---|---|---|
| `goLive` | Channels and schedules are paused | **Go live** on the Done screen, after the old instance is stopped |
| `reconnectAccount` | A provider or connected account needs signing in again | Admin > Providers (`/admin/providers`), or the account's own page |
| `reconnectChannel` | A messaging channel needs its token or pairing again | Admin > Messaging (`/admin/channels`) |
| `webhookUrl` | The instance's address changed, so this webhook's URL did; the detail gives the new one | Paste the new URL into the service that calls it; Admin > Webhooks (`/admin/webhooks`). Phone lines' provider URLs change the same way, on Admin > Phone lines (`/admin/phone-lines`) |
| `reenterVaultItem` | A vault item came across by name only | Enter it again in the Vault from the line's link; until then, whatever used it stays switched off and is reported |
| `signInDevices` | Paired browsers and Easy Rider computers stay with the old instance | Pair them again; Admin > Devices (`/admin/devices`). The operator doing the restore stays signed in |
| `reissueApiKey` | API keys did not come across | New keys on Admin > API keys (`/admin/api-keys`), then update the apps that use them |
| `rePairA2a` | Connections to agents on other instances belong to the old address | Connect again on Admin > Agent Sharing (`/admin/agent-sharing`) |
| `installedTools` | Programs installed on the old instance are listed, not copied | Install again what is still needed; you may help with that |
| `restartForPlugins` | Restored plugins load after one more restart | **Restart Runtime** on Admin > Runtime (`/admin/gateway`) |
| `reindexing` | Search is being rebuilt, with progress in the detail | Nothing; see below |
| `customDomain` | The custom domain still points at the old instance | Moving a domain is the provider's job: the operator asks them |

## Reindexing

Search is rebuilt, not carried. After the restart every workspace and Memory Space is connected to Fold again and indexed, and chat search is rebuilt from the chats. Answers grow more complete as it runs, and nothing is lost meanwhile. Fold reads and summarises every indexed file again, which spends model tokens and takes from minutes on a small instance to hours on a large one; the Fold page (`/admin/fold`) shows its progress.

## Into an instance in use

A full restore never goes into an instance in use. **Import chosen items** (the "..." menu, `/admin/backups/import`) takes the same files without the instance part and merges item by item: new items are created, a clash keeps what is here unless the operator picks overwrite, and nothing is replaced wholesale. There is no undo. The `ui-backups` skill has the page.
