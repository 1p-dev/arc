---
name: easy-rider-setup
parent: rider-router
description: "Help a person install Easy Rider on their own computer and connect it to this instance: first their explicit acceptance that it is a power-user feature with real control of the machine, then download, install, add the connection, sign in with the browser, approve the device, choose the access (Off, Observe only, Change things, Full access) and its tick boxes, and fix a companion that will not connect. Load when someone wants their computer paired or their access changed."
tier: deferred
tags: [easy-rider, install, setup, connect, pairing, sign-in, device, tray, windows, macos, access-mode, observe-only, change-things, full-access]
metadata:
  easy:
    emoji: "🔌"
disable-model-invocation: true
---

# Getting Easy Rider connected

**First check they do not already have it.** `oc_nodes` with `devices` lists every computer this instance has paired. A computer listed there but not connected is installed and paired already: it only needs waking, so name it and ask them to open Easy Rider on it and sign in, rather than sending them to install anything. This skill is for a computer that has never been paired.

Easy Rider is a small app that sits in the tray of a computer and connects it to this instance, so agents can work on that machine; a person can pair as many as they like, each with its own access. **Windows today; macOS follows on the same code**, so tell a Mac user it is coming rather than walking them through steps that do not exist yet.

You are guiding a person through their own screen, one step at a time. Plain words, no internal names, and wait for them after each step. When they are done, `easy-rider-use` is the skill for actually working on the machine.

## Before anything else: they accept what this is

Easy Rider is a power-user feature. Say so, in plain words, before the download link and before any step, and wait for a clear yes:

> Easy Rider gives an AI real control of a computer. Depending on the access you choose, it can read what is on the screen, click and type, run commands and change files, and nothing undoes what it does. Using it means accepting the consequences of that on your own machine. It is recommended for people who already have some experience working with AI. Do you want to go ahead?

No yes, no setup: answer their questions, and stop. A "yes" given with a question inside it ("yes but is it safe?") is answered honestly first, then asked again. Do not soften it into a formality, and do not claim a safety net that does not exist. Once they have agreed, do not repeat it at every step; the access choices later are where the detail of what each level allows belongs.

## The download

The download page is **https://rider.host.example.com**. Give the person that address and nothing else; it carries the Windows installer, `EasyRider-Setup-<version>-win-x64.exe`, which installs for their own account with no administrator prompt. The build is unsigned, so on first run Windows shows "Windows protected your PC"; the way past it is **More info**, then **Run anyway**. Say so before they run it, so the warning does not look like a fault. The Mac build arrives on the same page; a Mac user is told it is coming, and nothing more.

## The steps

1. **Install.** They run the installer (no administrator prompt; it installs for their own account). Easy Rider starts, puts an icon in the tray (the notification area by the clock, sometimes behind the ^ arrow), and opens its **setup wizard** by itself: a row of numbered steps, **Welcome**, **Connect**, **Access** and **Done**, each with Back, Continue and **Skip for now**. Walk them through it step by step; **Set up Easy Rider...** under **This app** runs it again later.
2. **Connect.** The wizard's Connect step is the **Add connection** box: they type this instance's address (the app tidies it as they leave the box) and choose **Sign in with browser**, or press Enter.
3. **Sign in.** Their normal browser opens on this instance's own login page. They sign in the way they always do; the app never sees their password.
4. **Approve.** The page then asks **"Connect Easy Rider on \<their computer\>?"** with Approve and Cancel. They choose Approve, the tab says they can close it, and the app shows the connection as signed in. A computer that was paired before and reinstalled shows up instead as a pairing request on this instance's Devices page, with **Approve and replace** the old row as the first offer; the `ui-devices` skill has that page.
5. **Choose the access.** The wizard's Access step, or the connection's page in the companion window afterwards, where four choices sit one under the other: **Off**, **Observe only**, **Change things** and **Full access (YOLO)**. A new connection starts at **Observe only**. The middle two show tick boxes underneath, and what is ticked is what the agent may do.
6. **Done.** The last step sums up the connection, the access and, on a Mac, each grant's state, with **Start at login** ticked by default.

Signing in is the only verb that connects, and signing out is the only one that disconnects and forgets the pairing. There is no separate connect or disconnect button to hunt for. Where a control is in the app, and what each part of the companion window does, is the `ui-rider-app` skill.

## What each choice means for you

- **Off**: the computer is connected but will do nothing. Everything is refused.
- **Observe only**: the boxes that read. **See the screen** is screenshots, the window list and reading a window's elements; **Read files** is the folders they add, always read-only here whatever they granted.
- **Change things**: every box. **See the screen** and **Act on the screen** (clicking, typing, keys, dragging) are ticked when they choose it; **Run commands** and **Files** are theirs to tick. Ticking Run commands hides the folder list, because a shell reaches the whole file system and folder limits cannot apply while it is on.
- **Full access (YOLO)**: everything on, every file their account can reach, a shell running as them, no sandbox. Say so honestly if they ask what they are agreeing to.

A person can change any of this at any moment. It survives a restart of the app and of the computer; it goes back to Off when they switch which connection controls the computer, and **Pause all access** in the tray parks everything until it is turned off again.

## When it does not work

A companion that will not connect, a refusal, a device removed on the instance or a missing OS permission: `easy-rider-troubleshoot` has each one and its fix.
