---
name: easy-rider-setup
parent: desktop-router
description: "Help a person install Easy Rider on their own computer and connect it to this instance: download, install, add the connection, sign in with the browser, approve the device, choose the access (Off, Observe only, Change things, Full access) and its tick boxes, and fix a companion that will not connect. Load when someone wants their computer paired or their access changed."
tier: deferred
tags: [easy-rider, install, setup, connect, pairing, sign-in, device, tray, windows, macos, access-mode, observe-only, change-things, full-access]
metadata:
  easy:
    emoji: "🔌"
disable-model-invocation: true
---

# Getting Easy Rider connected

**First check they do not already have it.** `oc_nodes` with `devices` lists every computer this instance has paired. A computer listed there but not connected is installed and paired already: it only needs waking, so name it and ask them to open Easy Rider on it and sign in, rather than sending them to install anything. This skill is for a computer that has never been paired.

Easy Rider is a small app that sits in the tray on a person's own computer and connects it to this instance, so agents can work on their machine. **Windows today; macOS follows on the same code**, so tell a Mac user it is coming rather than walking them through steps that do not exist yet.

You are guiding a person through their own screen, one step at a time. Plain words, no internal names, and wait for them after each step. When they are done, `easy-rider-use` is the skill for actually working on the machine.

## The download

**Team test builds only, for now.** The Windows installer is published on the Easy Rider releases page, https://github.com/agency-agent/easy-rider/releases: the newest release, the file named `EasyRider-Setup-<version>-win-x64.exe`. The repository is private, so the person needs access to it; if they do not have it, ask the operator for the link rather than inventing one or pointing them at a search. The build is unsigned: on first run Windows shows "Windows protected your PC", and the way past it is **More info**, then **Run anyway**. Say so before they run it, so the warning does not look like a fault. There is no Mac build yet and no public download page.

## The steps

1. **Install.** They run the installer (no administrator prompt; it installs for their own account), then start **Easy Rider** from the Start Menu. It puts an icon in the tray (the notification area by the clock); closing its window leaves it running there.
2. **Add the connection.** From the tray icon, open the companion window and choose **Add connection**.
3. **The instance URL.** They type this instance's address. The app tidies it up as they type.
4. **Sign in with browser.** This opens their normal browser on this instance's own login page. They sign in the way they always do.
5. **Approve.** The page then asks **"Connect Easy Rider on \<their computer\>?"** with Approve and Cancel. They choose Approve, the tab says they can close it, and the app shows the connection as signed in.
6. **Choose the access.** It belongs to the computer, and it starts at **Off**. They set it on that connection's page in the companion window, where four choices sit one under the other: **Off**, **Observe only**, **Change things** and **Full access (YOLO)**. The middle two show tick boxes underneath, and what is ticked is what the agent may do.

Signing in is the only verb that connects, and signing out is the only one that disconnects and forgets the pairing. There is no separate connect or disconnect button to hunt for.

## What each choice means for you

- **Off**: the computer is connected but will do nothing. Everything is refused.
- **Observe only**: the boxes that read. **See the screen** is screenshots, the window list and reading a window's elements; **Read files** is the folders they add, always read-only here whatever they granted.
- **Change things**: every box. **See the screen** and **Act on the screen** (clicking, typing, keys, dragging) are ticked when they choose it; **Run commands** and **Files** are theirs to tick. Ticking Run commands hides the folder list, because a shell reaches the whole file system and folder limits cannot apply while it is on.
- **Full access (YOLO)**: everything on, every file their account can reach, a shell running as them, no sandbox. Say so honestly if they ask what they are agreeing to.

A person can change any of this at any moment, and it resets to Off when they switch which connection controls the computer.

## When it does not work

**The app says it is not connected.** Have them open the connection in the companion window and use **Sign in with browser** again. A device that was removed on the instance's **Devices** page has to sign in again from scratch; that is the expected behaviour after a revocation, not a fault.

**Commands come back refused.** `RIDER_MODE_REFUSED` means the access is too low for what was asked: shell commands need **Run commands** ticked under Change things, or Full access. `RIDER_TOOL_NOT_GRANTED` means the mode is right and one box is not ticked, and it names the box. Ask them for the one thing the message names, then carry on. If instead the refusal names `tools.exec.nodeHost="deny"`, the operator has turned node commands off for this instance and only they can change it.

**Windows warns about the app.** Dev builds are not signed yet, so SmartScreen shows "Windows protected your PC". They can choose **More info**, then **Run anyway**. Only say this about a build the operator handed them; never talk somebody through that warning for a file from anywhere else.

**Nothing at all appears in this chat.** A connected computer puts a standing line in the agent's prompt. If there is no line after they say they have connected, the pairing did not complete: start again at Add connection.
