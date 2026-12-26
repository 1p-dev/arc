---
name: ui-devices
parent: ui-admin
description: "The Devices page (/admin/devices): every browser and Sidekick computer paired to this installation, pairing requests waiting for approval, and per device Rename, Forget and Revoke. Load when the operator asks about a pairing request, an unknown or lost device, signing a browser out, or clearing old devices."
tags: [devices, device, paired, pairing, approve, approval, reject, rename, forget, revoke, stale, sign-out, signed-in, browser, sidekick, computer, security, lost, replace, oc-nodes, revoke-all-others, phone, qr-code]
metadata:
  player-one:
    emoji: "💻"
disable-model-invocation: true
---

# Devices (/admin/devices)

In the sidebar: Admin → Security → Devices. One list of everything that holds a credential for this installation: each browser a person signed in from, and each computer or browser paired through Sidekick. The page re-reads itself every fifteen seconds while open, so a request or a reconnect shows without a reload. From the top: the requests waiting (only while there are any), a **This device** card for the browser the operator is in, a **System device** card for the installation's own internal network, then **Other devices** with its count.

Talk about "this computer" and "this browser", and about forgetting and revoking in the page's own words below; a device is a security matter and the two verbs mean different things.

While phone controls are unlocked, a notice at the very top of the page, **Phone controls are unlocked**, says what the phone can do and when it locks by itself (within 24 hours), with **Lock phone controls** to lock it now.

## Pairing requests

A device asking to pair sits at the top, with the name and hardware it claims and when it asked. A request from a machine that is already paired is a reinstall, and the row says so: "Same machine as *name*, new install". Its first offer is **Approve and replace *the old pairing***, which keeps one row for the computer instead of two; **Approve as a new device** is beside it for the rare case the person wants both. A pairing that is connected at that moment is never replaced, so two live computers set up from one image stay two rows. Any other request offers **Approve** and **Reject**; **Reject** (which asks first) leaves it unpaired. A browser sign in from Sidekick pairs by itself and never appears here; what appears is a computer whose key the installation does not know, and the request expires after a few minutes if nobody answers.

## Sign in a phone

**Sign in a phone**, beside Refresh at the top of the page, opens `/connect-phone`: a QR code the Sidekick phone app scans to sign in as the person on the page, with no password on the phone. The person picks **iPhone or iPad** or **Android**. The code works once, for five minutes, and **New code** makes another. The phone that scans it does not sign in yet: the code disappears, and the page shows the name the phone gave, the kind of phone, and six digits the phone shows too, with **Approve** and **Not mine**. The page says to approve only when the phone in hand shows the same digits. **Not mine** spends the code, and so does a second phone scanning the same code; either way no phone is signed in ("That code is spent"). A device already paired here cannot use such a code. A phone signed in this way is listed below like any other device, and Forget or Revoke on it ends its sign-in, renewal included.

## The list

One row per device: its name (the operator's own label wins over the machine's name everywhere on the page, and a device with neither is named by its platform), when it was added and when it was last used. No two devices show the same name. The device in use keeps the plain one and the others are numbered, "Brave on Windows (2)". A name moves, when a device pairs or connects, only off a device that is not connected and is stale, so two computers in use never swap names: a numbered device takes its plain name back once the device showing it is stale or forgotten. A Sidekick computer or browser keeps a name before a browser someone only signed in from, because the Sidekick one is what an agent names. A name given with Rename is never changed. It is the name on the device's standing line in a chat, and the name an agent passes as `node` to work in that browser or computer. A row is marked **Connected** while it holds a live connection; a row not connected and not seen for fourteen days is marked stale, with how long it has been away or "never connected". A phone that registered for push notifications on an installation without push configured for its platform is marked **push not set up on this installation**.

Each row has **Forget** beside it and a "..." menu (also on right-click) with **Rename**, **Forget** and **Revoke**:

- **Rename** gives the device a label of the operator's own; Enter keeps it, Escape cancels. A name another device already has is refused ("Another device is already called ..."), and a cleared name goes back to the machine's, numbered when another device shows it.
- **Forget** drops the pairing. "This computer can pair again with the same identity; use this for housekeeping." That is the verb for a stale row, a duplicate after a reinstall, or a computer that is simply gone.
- **Revoke** bans the device identity for good. "Use this if the computer is lost or not yours." It cannot pair again as the same device; a stolen laptop is the case.

Both confirm first, and each confirm says which of the two it is. The System device (the installation's own internal network) is marked Reserved and cannot be revoked.

Above the list of other devices: **Forget stale devices** forgets every stale row in one go, saying how many; **Revoke all others** revokes every device except the browser the operator is using, which stays signed in. On the **This device** card, **Sign out** signs this browser out (after a confirm) and returns to the login screen.

## Linked chats and command permissions

Below the devices, and only while there is something to list:

- **Chat conversations tied to a chat**: each Telegram, Discord or Matrix conversation whose messages go to a particular chat here. **Unlink** ends the tie. The delivery binding that makes a channel share an agent's main chat is not listed here (see `config-session-commands`).
- **Chats with wider command permissions**: each chat with its own setting to run commands without asking, or on the installation's computer or a paired device. **Reset permissions** puts it back to the default.

## Your half

- The `oc_nodes` tool's `devices` action lists the Sidekick computers with their name, platform, hardware, whether connected now and the access each is on, or when it was last seen, and the browsers the Sidekick extension paired. It does not list a browser someone only signed in from.
- The `oc_nodes` tool's `forget` action removes one Sidekick pairing, immediately for a computer that is offline and, for a connected one, only after its owner confirms a prompt on that computer. It is the page's Forget, never its Revoke.
- The `oc_nodes` tool's `rename` action is the page's Rename for a Sidekick computer or browser (`node`, `name`): it answers with the name the device now has, refuses a name another device shows with the page's own words, and an empty `name` gives the device its own name back.
- No tool approves a request, revokes a device, signs a browser out, makes or approves a phone's QR code, locks phone controls, or does the page's Unlink or Reset permissions. Name the control and wait.
- A computer forgotten here can pair again with a browser sign in from the app; one revoked here cannot, and the person needs a fresh install identity. When a Sidekick owner says their app reads "Access revoked", this page is where it happened.
- A phone signed in to the Player One platform, rather than paired here, appears in the list like any other device and connects again by itself after Forget. Revoke shuts out that phone's platform sign-in too, so it stays out until the person signs out of Player One in the app and in again, which makes it a new device on the platform. Ending it everywhere at once is on the person's own account page on the platform, not here.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label, never the bare path. Or use the `page.navigate` panel command when they ask to be taken there:

- Vault, where an agent's standing permissions are granted -- `/admin/vault`
- API keys, the other credentials external things hold -- `/admin/api-keys`
- Sign in a phone, the QR code for the Sidekick phone app -- `/connect-phone`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one. The Sidekick app's own side of a pairing (sign in, sign out, remove connection) is the `ui-sidekick-app` skill.

Coverage is partial: you list, rename and forget Sidekick computers and browsers with the `oc_nodes` tool; approving, revoking and anything about a browser someone only signed in from are the operator's, on the page.
