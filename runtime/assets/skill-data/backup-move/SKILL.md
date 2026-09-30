---
name: backup-move
parent: backup-router
description: "Moving to another Easy by code: Move to another Easy on the old instance, Pull from another Easy on the new one, the code's hour and Revoke, every move and pull state and refusal with its fix, and stopping the old instance before Go live."
tier: deferred
tags: [move, move-code, pull, transfer, migrate, new-instance, old-instance, revoke, expired, already-used, own-code, unreachable, no-public-address, part-too-large, too-new, waiting, sending, pulling, claimed, stop-old-instance, go-live]
metadata:
  easy:
    emoji: "\U0001F69A"
disable-model-invocation: true
---

# Moving to another Easy by code

The old instance prepares one backup and hands out a one-time code. The new instance pastes it and pulls the parts straight from the old one, resuming by itself after a network break or a restart, so the operator's computer carries nothing and the page can be closed once the pull has started. When the parts are in, the restore is the same as a dropped backup: the `backup-restore` skill.

## On the old instance

Backup tab (`/admin/backups`), **Move to another Easy**. It shows the estimate, asks for the password again, prepares the backup with the secrets and passphrase chosen on the tab, then shows the code with a copy button, when it expires, and **Revoke**.

- **The code** is one long string starting `easy-move-1.`, made to be copied and pasted, never typed. It holds the old instance's address and a secret that allows pulling this one backup. It never holds the passphrase, which the operator types on the new instance.
- **One hour, one instance.** It must be used within an hour, and the first instance to pull claims it; nobody else can use it after that. Once claimed, each part stays available to that instance for up to 12 hours, so a slow or interrupted pull still finishes.
- **It is a key.** Anyone holding it within its hour can pull the backup; an encrypted one stays unreadable without the passphrase. It goes straight from one instance's page to the other's. If it went anywhere else, **Revoke** it and issue a new one.
- **Move greyed out** with "This instance has no public address; download the backup instead" means the instance has no public HTTPS address, which is usual when self-hosted. **Download backup** and restore from files instead.

The move's state, which the `backup_status` tool reports as the backup's `move.state`:

| State | What the tab says | What to do |
|---|---|---|
| `preparing` | The backup is being prepared | Wait; the code appears when the backup can be offered |
| `waiting` | "Waiting for the new instance": issued, not yet claimed | Paste it on the new instance within the hour |
| `sending` | "Sending part 3 of 9" | Nothing; a break resumes by itself |
| `done` | "Moved: all 9 parts confirmed" | Restore on the new instance; stop this one before Go live there |
| `expired` | Nobody used the code within the hour | **Move to another Easy** again for a new code |
| `revoked` | Someone pressed **Revoke** | A new code, if the move is still wanted |
| `failed` | The move stopped; the refusal says why | The refusals below |

Each part is `waiting`, `sending`, `confirmed` (arrived on the new instance and checked) or `failed`. When the instance prepares two parts at a time, each confirmed part is deleted so the next can be prepared, so keep the old instance running until every part is confirmed.

## On the new instance

Restore tab (`/admin/backups/restore`), **Pull from another Easy**: paste the code, press **Pull** and confirm the password. It claims the code and shows what is coming (the source's name, the date, the size, encrypted or not), checks that this instance is fresh, has room and is not older than the backup, and asks for the passphrase when the backup is encrypted, all before any data moves. Once the operator starts the pull the parts arrive, and the page says it can be closed.

The pull's state, which the `backup_status` tool reports as `pullState` on an import whose `source` is `pull`:

| State | Means |
|---|---|
| `claiming` | Checking the code with the old instance and claiming it |
| `awaitingConfirmation` | Claimed, with the summary and the checks shown; nothing moves until the operator presses **Start pulling**, which the checks (fresh, room, version, passphrase) must pass first |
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
| `expired` | The code was not used within its hour | **Move to another Easy** on the old instance again and paste the new code |
| `revoked` | The code was revoked on the old instance | Ask for a new code, if the move is still wanted |
| `already_claimed` | Another instance, or an earlier pull, already used this code | If an earlier pull on this instance is still running, follow that one; otherwise ask for a new code, and if nobody knows who used this one, check the old instance's audit log |
| `own_code` | This instance issued the code itself | Paste it on the new instance |
| `unreachable` | This instance cannot reach the old one | Check the old instance is running and opens in a browser from outside its own network; the pull keeps retrying. If it never gets through, download the backup there and restore from files |
| `no_public_address` | The old instance has no public HTTPS address | Download the backup there and restore from files |
| `part_too_large` | One part is larger than a move can carry, usually because of one very large workspace file; the detail names the part and its size | Download the backup there and restore from files |
| `too_new` | The backup comes from a newer Easy than this instance | Update this instance first (a hosted one: the provider), then pull with a new code |

A pasted string that cannot be read as a code is refused before anything is sent: `not_a_move_code` (it does not start `easy-move-1.`), `too_long`, `malformed` (cut short or altered while copying), `insecure_origin` (the address inside is not HTTPS), `bad_export_id`, `bad_peer_id` or `bad_secret`. To the operator they all mean one thing: copy the whole code again with the copy button, or ask for a new one.

`reauth_unavailable` on **Move to another Easy** or **Pull** means the connection has no signed-in user: sign in to the web UI with your password to do this.

After the pull the restore can still stop for its own reasons (not fresh, no room, the passphrase): the `backup-restore` skill has those.

## Stop the old instance before Go live

The new instance arrives paused, and **Go live** is the last step. Before it, stop the old instance. Two instances on one Telegram or Discord bot, one WhatsApp session or one mailbox both answer, or fight over every message; every scheduled task fires twice; and a connected account whose sign-in renews itself stays signed in on only one of them, so whichever renews second loses it. A hosted instance is stopped by its provider or in the provider's control panel, a self-hosted one by stopping its server or container. Stopping is not deleting: keep the old instance's data until the new one is confirmed working.
