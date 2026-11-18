---
name: sidekick-troubleshoot
parent: sidekick-router
description: "What each Sidekick refusal and failure means and what fixes it, on a paired computer, a Linux server or in a paired browser. Load when something there does not work: refused, not connected, a missing Mac grant, an installer that will not open, an app that never starts, a blank snapshot, or on a server a stopped service, a forgotten sign-in, a pause, the ceiling, sudo or a refused sign-in code."
tier: deferred
tags: [sidekick, troubleshoot, refused, not-connected, disconnected, revoked, permissions, screen-recording, accessibility, smartscreen, pairing, devices, failure, fix, gatekeeper, keychain, stale, duplicate, node-commands, went-away, offline, tick, windows, mac, warning, turned-off, paired-computer, browser, extension, blank-snapshot, empty-snapshot, depth, sign-in, connect-device, redirect, missing-tick, device-removed, installer, instance-too-old, capture, sign-in-no-longer-valid, signed, smart-apps-limited, publisher, install-partially-succeeded, will-not-start, does-not-open, no-tray-icon, reinstall, fresh-download, linux, server, systemd, journalctl, service-stopped, paused, ceiling, access-toml, forgotten, removed, invalid-code, expired-code, status]
metadata:
  player-one:
    emoji: "🩺"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# When Sidekick does not do what was asked

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

Every refusal names its cause, and almost every fix is one thing the person does in the app. Read the message, ask for that one thing, and carry on when they say it is done. Retrying a refusal changes nothing.

## Two refusals that look alike

- `SIDEKICK_MODE_REFUSED` names a mode: the access is too low for what was asked. Shell commands need **Run commands** ticked under Change things, or Full access; screenshots and file reads need Observe only or higher; input and file writes need Change things or higher. Ask them to choose that access. (A Linux server has no ticks: see "A Linux server" below.)
- `SIDEKICK_TOOL_NOT_GRANTED` names a box: the access is already right and that one box under it is not ticked. Ask them to tick it. Raising the access is not the control that fixes this. A box ticked while the computer is connected counts at once; if the same refusal repeats after the tick, the instance is on a build from before mid-September 2026 that dropped tick changes made while connected, and **Pause all access** followed by resuming sends the whole set again.

## The rest, by message

| What you see | What it means, and what fixes it |
|---|---|
| `this computer does not offer screen capture` / `does not offer clicking, typing and scrolling` / `does not offer dragging and drawing` / `does not offer Vault substitution` | That Sidekick is too old for the verb. No access change helps; say so, or ask them to update the app. |
| `update Sidekick (1.1.1 or later) to capture a region` / `... to act on a capture's image pixels` | That Sidekick takes neither `region` nor `capture`, so nothing was sent. Capture the whole window and work out window pixels with the capture's own line, and ask them to update. |
| A `capture` refused (`SIDEKICK_INVALID_PARAMS`): an id Sidekick no longer holds (`take a new capture`), a capture of another window, a capture of a display, or a point outside the image; or `the window has changed size since that capture` (`capture_stale`) | The capture does not describe this window now: too old (it keeps the last 32), of another window or a display (only window captures take points), or the window was resized. Take a new capture of the window and act with its id. |
| Captures take seconds, or the result says the link is slow | The person's upload is slow. Take fewer, smaller pictures (`maxLongEdge: 800`, `quality: 60`, a `region`), and check with `ui_verify` instead of looking. |
| `that display or window is not there any more` (`SIDEKICK_TARGET_NOT_FOUND`) | It closed or moved. List displays or windows again and pick from what comes back. |
| `the computer cannot capture its screen` (`SIDEKICK_DRIVER_UNAVAILABLE`) | On a Mac, the OS grant is missing: Screen Recording for seeing, Accessibility for acting. Send them to the **Permissions** card in Sidekick's settings, whose **Open System Settings** opens the right pane and whose row shows Granted or Not granted; Screen Recording needs **Relaunch Sidekick** afterwards. Until the Mac build is signed the grants lapse after every update, so a grant that worked last week is not a contradiction. Wait until they say it is done. |
| `Sidekick does not have the Screen Recording permission on this Mac` / `... the Accessibility permission on this Mac` (`SIDEKICK_PERMISSION_REQUIRED`) | The message names the one grant missing: Screen Recording when the window list came back empty with windows open, Accessibility when a window's elements cannot be read or driven (a screenshot still works then). Send them to the **Permissions** card, as above. |
| `the capture failed on the computer` (`SIDEKICK_CAPTURE_FAILED`) | One more attempt is reasonable, then tell them. |
| `this action needs the foreground` (`SIDEKICK_TAKEOVER_REQUIRED`) | Ask them to press Allow once on the prompt Sidekick shows, or to turn on auto takeover, then retry with `foreground: true`. |
| `the user has taken control; wait for them to hand back` (`SIDEKICK_PAUSED_BY_USER`) | They are driving. Stop and say what you were part-way through. |
| `snapshot the window again before acting` (`SIDEKICK_REOBSERVE_REQUIRED`) | They handed back. Look at the window as it is now. |
| `snapshot again, the element token is stale` (`SIDEKICK_STALE_ELEMENT`) | The token came from a superseded snapshot. Take a fresh one. |
| `this window does not take background input for that action` (`SIDEKICK_BACKGROUND_UNAVAILABLE`) | Retry with `foreground: true`, which asks them to allow it once. |
| `Sidekick could not confirm the action took effect` (`SIDEKICK_ACTION_UNVERIFIED`) | The action went out and could not be proven. `ui_verify` or a snapshot first; never repeat the action on the strength of this. |
| `the action failed before anything was delivered` (`SIDEKICK_ACTION_FAILED`) | Usually a hotkey the app does not expose. Snapshot and click the element instead. |
| `that path is outside the folders the user granted (...)` (`SIDEKICK_FS_OUTSIDE_ROOTS`) | The message names the granted folders. Ask them to add the one you need on the connection page (on a server, a `[[folder]]` entry, below); another spelling will not get in. |
| `<folder> is read-only; ask the user to change the grant` (`SIDEKICK_FS_READ_ONLY`) | They chose read-only. Ask them to change the grant. Never write it through the shell instead. |
| `there is nothing at that path` (`SIDEKICK_FS_NOT_FOUND`) | List the folder it should be in and read the name from what comes back. |
| `that read is more than the computer will send in one call` (`SIDEKICK_FS_TOO_LARGE`) | Read a range with `offset` and `maxBytes`. |
| `exec host not allowed (requested node; tools.exec.nodeHost="deny")` | The operator has turned node commands off for this instance. Only they can change it: say so and continue without the command. |
| `<computer> is paired but disconnected since <time>` | Tell them which computer went and when, then stop: it comes back only when they open Sidekick there. Polling does nothing. |
| `exec host=node requires a paired node (none available)` | Nobody has connected a computer: `sidekick-setup`. |
| `exec host=node has N attached computers to choose from` | Ask which computer they mean, then pass `node`. |
| `process log` says the output is no longer retained | The 30 minute window passed. That is an expired id, not an invented one: do not re-run a command that already did its work on someone's machine. |

## A Linux server

A server is a service, so its fixes are commands for someone with root to run on it, and the person has to run them: you have no connection to a stopped, forgotten or removed one, and a refusal is not yours to lift. The first look is `sidekick status`, which any account may run: instance, connection, access, ceiling, folders, account and its sudo, sessions, and a Problem line for anything wrong (`--json` for a script). The log is `sudo journalctl -u sidekick`, and `systemctl status sidekick sidekick.socket` shows the two units.

| What you see | What it means, and what fixes it |
|---|---|
| A refusal that says to ask whoever administers the computer to run `sudo sidekick access change`, or names a `[[folder]]` entry in `/etc/sidekick/access.toml` | `SIDEKICK_MODE_REFUSED`, `SIDEKICK_TOOL_NOT_GRANTED` and the file refusals read this way on a server, which has no ticks and no connection page. Root runs the command it names, or adds the folder: a full `path` and `access = "r"` or `"rw"`, read only when `access` is left out. The screen and input verbs are never available. Retrying changes nothing, and the command is the person's to run, not yours. |
| `the Sidekick service is stopped` | Someone ran `sudo systemctl stop sidekick`. It stays stopped until root runs `sudo systemctl start sidekick`, and `systemctl status sidekick` says why it stopped. A reboot starts it again unless it was disabled; `sudo sidekick pause` is the stop that also survives a reboot. |
| The server is listed as disconnected and nothing else is wrong | The machine is off, its network is out, or the service is stopped (above). The service reconnects by itself after a reboot or a restart of this instance, so nothing needs reinstalling. |
| Connection reads `forgotten by the instance (device unpaired)` | It was forgotten on the Devices page, and everything it was running was ended. It signs in again with `sudo sidekick login <address>` (the address is in the status line), the same sign-in as `sidekick-setup`. |
| Connection reads `removed by the instance (...)` | It was revoked on the Devices page, which bans that sign-in identity for good, and everything it was running was ended. The line also says to sign in again, but the ban holds: the server needs a fresh identity, which means removing the package completely (`apt purge`, or `dnf remove`) and installing it again. It was the operator's decision, so say so before suggesting that. |
| Access reads `... (paused by root; ... when root resumes)` or `... (paused; ... when root resumes)` | A pause. Only root resumes it, `sudo sidekick resume`, including one a plain user started with `sidekick pause`. |
| Access reads `... asked for, held down by the ceiling`, or the Ceiling line reads `Off: <file> is not believed`, `does not parse` or `cannot be read` | The ceiling in `/etc/sidekick/access.toml` caps the access. Root raises it with `sudo sidekick ceiling <choice>` (off, observe, change or full). A file that is not believed is owned by someone but root, or writable by another account (or its folder is); one that does not parse has a mistyped line or no `access` line; root fixes the file. A missing file means Off. |
| The line says `no sudo` or `for some commands`, or `sudo -n` fails | `/etc/sudoers.d/sidekick` was emptied by `sudo sidekick login --no-sudo` or narrowed by an administrator. That is their decision, not a fault, and it is checked again every 15 minutes. |
| At the sign-in: `Invalid or expired code` | The code is over five minutes old or already used. `sudo sidekick login` again prints a new address. |
| At the sign-in: `that sign in was not the one this computer started` | The pasted address came from an earlier run of `sidekick login`. Use the newest one. |
| At the sign-in: `the sign in was refused in the browser` | They chose Cancel on **"Connect another computer?"**. |
| A cloned server missing from the Devices page | Servers cloned from one image share a machine id and each signs in on its own. One that is connected keeps its row when another signs in; one that was offline at that moment is forgotten and has to sign in again. |
| The install script says the system has neither apt nor dnf | It is not a supported system. The script points at a plain archive with its own instructions, https://pkg.1p.dev/tarball/. |

## The app itself

**Paired but not connected.** `oc_nodes devices` lists it with a last-seen time. It only needs waking: ask them to open Sidekick on that computer and, if the app says signed out, use **Sign in with browser** on the connection's page. When the standing line appears, carry on.

**Removed on the instance.** The Devices page has two verbs, and the app reads differently after each. A computer that was **forgotten** there can pair again with the same identity: **Sign in with browser** on the connection's page, and it is back. A computer that was **revoked** there is banned as that identity for good; the app reads "Access revoked", and only the operator can decide otherwise, on that page. Either is the expected result of the operator's action, not a fault. The `ui-devices` skill has the page.

**Nothing appears in the chat after they say they connected.** The pairing did not complete. Start again at Add connection in the app.

**Windows warns about the app.** The installer is signed, but SmartScreen can still show "Windows protected your PC" on first run while that signature is new; **More info** names the publisher that signed it, then **Run anyway**. Say this only about the installer from https://1p.dev/downloads/, never about a file from anywhere else.

**Windows: the app never opens, or setup said "Install Partially Succeeded".** Version 1.0.0 needed a Microsoft component that a new or freshly set up Windows PC may not have. On such a PC its setup ended with "Install Partially Succeeded", every start closed before any window or tray icon appeared, and it cannot update itself, because the updater is inside the app that will not start. Ask them to download the installer again from https://1p.dev/downloads/ and run it: version 1.0.1 and later carry that component themselves and install over the broken copy, with nothing to remove first. An installer saved from before fails the same way, so it has to be a fresh download. A PC where 1.0.0 opened was never affected and updates itself as usual.

**macOS will not open the installer.** The Mac build is not signed yet: "Apple could not verify ... is free of malware". **Done**, then System Settings, Privacy & Security, down to Security, **Open Anyway**, password, **Open**. Control-click and Open does not work on macOS 15 and later, and Open Anyway only appears after that first refused attempt. Never suggest turning Gatekeeper off.

**A Mac asks about the keychain after an update.** "Sidekick wants to use your confidential information stored in Sidekick:device-token", once per item: **Allow** is the right answer, and Always Allow lasts until the next update. An unsigned build is a new identity to macOS each time, which is also why its Screen Recording and Accessibility grants come back as Not granted after an update; the Permissions card is where they are given again.

**Duplicate or stale pairings.** A reinstall or a fresh sign-in can leave a second row for the same machine in `oc_nodes devices`. Offer to `forget` entries not seen for a long time. Never forget a connected computer unless the person asks for that computer by name; for a connected one the app asks its owner to confirm.

**Access dropped to Off by itself.** Switching which connection controls the computer puts it at Off on purpose, and the tray's **Pause all access** parks it and says so in the Access line. A restart keeps what each connection was set to. Ask them to choose the access again on the connection's page, or to turn Pause off.

## The browser extension

**The instance cannot sign a browser in.** The extension says "This instance cannot sign a browser extension in yet: it needs the Player One update that accepts this extension's redirect." That instance is on a build from before browser sign-in accepted an extension's return address; no retry helps and nothing in the browser fixes it. Until it is updated, **Advanced** on the sign-in card takes a username and password instead. The same fault often shows as a sign-in tab that closed on its own, because an instance that will not redirect answers its own page rather than sending the browser back, so read "the sign-in tab was closed before it finished" against an old instance as this rather than as the person cancelling.

**Approve says this tab's sign in is no longer valid.** The page reads "This tab's sign in is no longer valid, which usually means the instance restarted. Sign in again here and the connection carries on; nothing else on the page changes." and shows a username and password: **Sign in and approve** there finishes the approval. Being signed in inside the Sidekick panel does not count in that tab, because the panel keeps a sign in of its own. The same page serves the app's sign in, so the answer is the same there.

**The chat under the strip stays blank.** An instance on a build from before 2026-09-20 does not know the Chrome Web Store's copy of the extension and will not show its chat there. Nothing in the browser fixes it; the instance needs the update.

**A snapshot came back with nothing in it.** Almost always a filter, not a page that cannot be read: a small `depth` on a deeply nested site keeps no element at all, measured on x.com on 2026-09-20 where a `depth` of 3 met seventeen levels of nesting. The snapshot now answers with what was asked for, how many elements the page really has and how deep they go, so read that line and ask again with no filters. Do not conclude that the tab cannot be driven.

**The page shows something the outline does not.** A date picker drawn as plain cells, a canvas, a control a site never labelled. The element is still reachable: act on it by CSS selector, and the call goes over the whole DevTools protocol by itself rather than over the routes the extension serves. It needs Change things with **Act on the page**, and refuses by name if that is not ticked. Reaching for the site's own URLs instead of trying a selector leaves the person watching a page that does nothing.

**Anything else a browser refuses** has its own table in `sidekick-use`, under "When a browser refuses". The codes are the computer's, plus `SIDEKICK_SITE_NEVER_CAPTURED` and `SIDEKICK_PAGE_NOT_ATTACHABLE`, and every remedy is in the Sidekick panel in the browser rather than in the app.
