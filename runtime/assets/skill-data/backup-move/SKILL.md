---
name: backup-move
parent: backup-router
description: "Moving to another Arc by code: Move to another Arc on the old instance, Pull from another Arc on the new one, the code's hour and Revoke, every move and pull state and refusal with its fix, and stopping the old instance before the restore."
tier: deferred
tags: [move, move-code, pull, transfer, migrate, new-instance, old-instance, revoke, expired, already-used, own-code, unreachable, no-public-address, part-too-large, too-new, waiting, sending, pulling, claimed, stop-old-instance, go-live]
metadata:
  player-one:
    emoji: "\U0001F69A"
disable-model-invocation: true
---

# Moving to another Arc by code

The old instance prepares one backup and hands out a one-time code. The new instance pastes it, shows what is coming, and moves nothing until the operator starts the pull; then it pulls the parts straight from the old one, resuming by itself after a network break or a restart, so the operator's computer carries nothing and the page can be closed. When the parts are in, the restore is the same as a dropped backup: the `backup-restore` skill.

An agent does the whole move itself, without either page: `backup_export` with `for: "move"` on the old Arc and `import_pull` on the new one, as the `import-export` skill says. This skill is the page's side, and what every state and refusal means.

## On the old instance

Backup tab (`/admin/backups`), **Back up now**, choose **Move to another Arc**, then **Get a move code**, which can be pressed straight away, while the size is still being measured. It asks the operator to confirm it is them (their password, or a fresh sign-in where the installation signs in with Player One), shows "Preparing your backup…" until the code is there, starts preparing the backup with the secrets and passphrase chosen in that area, and shows the code at once with a copy button, when it expires, and **Revoke**. The new instance can use the code while the backup is still being prepared.

- **The code** is one long string starting `player-one-move-1.`, made to be copied and pasted, never typed. It holds the old instance's address and a secret that allows pulling this one backup. It never holds the passphrase, which the operator types on the new instance.
- **One hour, one instance.** It must be used within an hour, and the first instance to pull claims it; nobody else can use it after that. Once claimed, each part stays available to that instance for up to 12 hours, so a slow or interrupted pull still finishes.
- **It is a key.** Anyone holding it within its hour can pull the backup; an encrypted one stays unreadable without the passphrase. It goes straight from one instance's page to the other's. If it went anywhere else, **Revoke** it and issue a new one.
- **A move needs this instance to have a public HTTPS address.** Without one, which is usual when self-hosted, the **Move to another Arc** choice is shown off and says to download a backup instead: **Download a backup**, then restore from files.
- **Getting a code prepares the backup first**, so it can be refused for the same reasons as a download, before any code exists: `too_many_files` (more than 500,000 files and items, with the folders holding the most named) and `wont_fit` (not enough free space). The `ui-backups` skill has each fix.

The move's state, which the `backup_status` tool reports as the backup's `move.state`:

| State | What the tab says | What to do |
|---|---|---|
| `preparing` | "Preparing the backup. The new instance can already use the code." | Paste the code on the new instance |
| `waiting` | "Waiting for the new instance" until the code is pasted; then "An instance that says it is new.example.com has the code. Waiting for it to start." The name is what the claiming instance says about itself, not checked | Paste it within the hour; once claimed, the operator starts the pull on the new instance. If the claimer is not the operator's new instance, **Revoke** the code |
| `sending` | "Sending part 3 of 9" | Nothing; a break resumes by itself |
| `done` | "Moved: all 9 parts confirmed" | Stop this instance, then restore on the new one |
| `expired` | "The code expired before the new instance used it.", or, once claimed, "The move ran out of time before every part arrived." (a claimed move sends for at most 36 hours after its code was issued) | **Get a move code** again |
| `revoked` | Someone pressed **Revoke** | A new code, if the move is still wanted |
| `failed` | The move stopped; the refusal says why, or "Get a new code to try again, or download the backup instead" | The refusals below |

Each part is `waiting`, `sending`, `confirmed` (arrived on the new instance and checked) or `failed`. When the instance prepares two parts at a time, each confirmed part is deleted so the next can be prepared, so keep the old instance running until every part is confirmed.

## On the new instance

Restore tab (`/admin/backups/restore`), **Pull from another Arc**, shown first: paste the code, press **Pull** and confirm the password. It claims the code, asks for the passphrase first when the backup is encrypted, then shows what is coming (the old instance's address, taken from the code, its Arc version, the size once restored, encrypted or not, whether it is the whole instance). For the whole instance, when nothing blocks the pull (a fresh instance), it also lists which of this instance's built-in items the restore will replace with the backup's (its built-in agents with their settings and files, the core Memory Spaces, the contacts in the Main list, the Default and Memory systems Workspaces), and that Engram stays as it is; while a check blocks, the screen shows the blockers instead. The review after the pull lists them again, narrowed to what the backup holds. **Nothing moves until the operator presses Start pulling**, and the button stays off while any of these checks fails, each named with its detail:

- `too_new`: the backup is from a newer Arc; update this instance first.
- `wont_fit`: not enough free space for the restored data and the parts; free space, or ask the provider for more storage.
- `not_fresh`: this instance doesn't count as empty, and a new one may not either (the `backup-router` skill says why); go on with the old instance, or **Import chosen items**.
- `passphrase_required`: the backup is encrypted and the passphrase has not been entered yet.
- `check_failed`: a check could not run at all (`detail.check` says which: `space`, `fresh` or `passphrase`, and `detail.message` why), so Arc cannot say the restore is safe; try again in a moment, and if it persists, restart Arc and pull again. Until the checks have answered, the screen says it is checking and **Start pulling** stays off; Arc refuses to start a pull whose checks failed or did not run.

Once started, the parts arrive and the page can be closed. **Cancel** ends the pull; a pull that stopped cannot be picked up again, so paste a new code.

The pull's state, which the `backup_status` tool reports as `pullState` on an import whose `source` is `pull`:

| State | Means |
|---|---|
| `claiming` | Checking the code with the old instance and claiming it |
| `awaitingConfirmation` | Claimed, with the summary and the checks shown; nothing moves until the operator presses **Start pulling**, which stays off until the checks have answered and while a check above (`too_new`, `wont_fit`, `not_fresh`, `passphrase_required`, `check_failed`) fails |
| `waitingForParts` | The old instance is still preparing, and offers each part when it is ready |
| `pulling` | Parts arriving |
| `pulled` | Every part is here, and the restore takes over (the `backup-restore` skill) |
| `refused` | Stopped for the reason in `pullRefusal`, below |
| `failed` | Stopped for another reason, given in `error` |

## Refusals, and what fixes each

`pullRefusal` on the new instance and the move's refusal on the old one use the same codes. Retrying the same code fixes none of them.

| Code | Plain words | Fix |
|---|---|---|
| `invalid_code` | That is not a working move code | Copy it again with the copy button and paste the whole string; if it still fails, ask for a new code on the old instance |
| `expired` | The code was not used within its hour | **Get a move code** again on the old instance and paste the new one |
| `revoked` | The code was revoked on the old instance | Ask for a new code, if the move is still wanted |
| `already_claimed` | Another instance, or an earlier pull, already used this code | If an earlier pull on this instance is still running, follow that one; otherwise ask for a new code, and if nobody knows who used this one, check the old instance's Log tab |
| `own_code` | This instance issued the code itself | Paste it on the new instance |
| `unreachable` | This instance cannot reach the old one | Check the old instance is running and opens in a browser from outside its own network; the pull keeps retrying. If it never gets through, download the backup there and restore from files |
| `no_public_address` | The old instance has no public HTTPS address | Download the backup there and restore from files |
| `part_too_large` | One part is larger than a move can carry, usually because of one very large workspace file; the detail names the part and its size | Download the backup there and restore from files |
| `too_new` | The backup comes from a newer Arc than this instance | Update this instance first (a hosted one: the provider), then pull with a new code |

A pasted string that cannot be read as a code is refused before anything is sent: `not_a_move_code` (it does not start `player-one-move-1.`), `too_long`, `malformed` (cut short or altered while copying), `insecure_origin` (the address inside is not HTTPS), `bad_export_id`, `bad_peer_id` or `bad_secret`. To the operator they all mean one thing: copy the whole code again with the copy button, or ask for a new one.

`reauth_unavailable` on **Move to another Arc** or **Pull** means the connection has no signed-in administrator: sign in to the web UI as an administrator to do this.

After the pull the restore can still stop for its own reasons (not fresh, no room, the passphrase): the `backup-restore` skill has those.

## Stop the old instance before the restore

The old instance is stopped once every part has arrived, and before the restore starts on the new one. Two instances running with the same accounts can sign each other out. A backup without secrets doesn't include your sign-ins, so you connect your accounts again on the new Arc. From Go live, two instances on one Telegram or Discord bot, one WhatsApp session or one mailbox both answer, or fight over every message, and every scheduled task fires twice. An agent's full restore goes live by itself once the operator has confirmed the card, so the old instance is stopped before that.

The unlock code of an encrypted backup an agent made is in the old instance's Vault, out of reach once that instance is stopped. The new instance holds the code for the import only in memory, so a restart before the restore forgets it and the import has to be unlocked again. A code saved as a Vault item on the new instance is still there. So the code is copied out before the old instance is stopped.

A hosted instance is stopped by its provider or in the provider's control panel, a self-hosted one by stopping its server or container. Stopping is not deleting: keep the old instance's data until the new one is confirmed working.
