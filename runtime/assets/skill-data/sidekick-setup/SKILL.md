---
name: sidekick-setup
parent: sidekick-router
description: "Install Sidekick on a Windows PC or Mac, on a Linux server, or its browser extension, and connect it to this instance: download, install, sign in, approve the device and choose the access. Load when the operator asks to set up, install or pair Sidekick, or when it will not connect."
tier: deferred
tags: [sidekick, install, setup, connect, pairing, sign-in, device, tray, windows, macos, access-mode, observe-only, change-things, full-access, download, wizard, companion, gatekeeper, smartscreen, power-user, tick-boxes, off, computer, machine, fix, approve, browser, extension, chrome, brave, edge, unpacked, web-store, side-panel, debugger, never-capture, browser-extension, chrome-web-store, connect-device, signed, smart-apps-limited, publisher, linux, server, my-server, headless, terminal, apt, dnf, sudo, login, paste-code]
metadata:
  player-one:
    emoji: "🔌"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# Getting Sidekick connected

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

**First check they do not already have it.** `oc_nodes` with `devices` lists every computer this instance has paired. A computer listed there but not connected is installed and paired already: it only needs waking, so name it and ask them to open Sidekick on it and sign in, rather than sending them to install anything. This skill is for a computer that has never been paired.

Sidekick is a small app that sits in the tray of a computer and connects it to this instance, so agents can work on that machine; a person can pair as many as they like, each with its own access. It is the same app on Windows and on a Mac (macOS 14 or later, Apple silicon or Intel); only the install and the Mac's permission grants differ, below.

You are guiding a person through their own screen, one step at a time. Plain words, no internal names, and wait for them after each step. When they are done, `sidekick-use` is the skill for actually working on the machine.

## Before anything else: they accept what this is

Sidekick is a power-user feature. Say so, in plain words, before the download link and before any step, and wait for a clear yes:

> Sidekick gives an AI real control of a computer. Depending on the access you choose, it can read what is on the screen, click and type, run commands and change files, and nothing undoes what it does. Using it means accepting the consequences of that on your own machine. It is recommended for people who already have some experience working with AI. Do you want to go ahead?

No yes, no setup: answer their questions, and stop. A "yes" given with a question inside it ("yes but is it safe?") is answered honestly first, then asked again. Do not soften it into a formality, and do not claim a safety net that does not exist. Once they have agreed, do not repeat it at every step; the access choices later are where the detail of what each level allows belongs.

## The download

The download page is **https://sidekick.1p.dev**. Give the person that address and nothing else; it carries the Windows installer and the Mac installer. The Windows one is signed; the Mac one is not signed yet. So macOS stops it once, Windows may still warn while the signature is new, and the way past is worth saying before they run it so the warning does not look like a fault:

- **Windows** may show "Windows protected your PC" with only a Don't run button: **More info**, which names the publisher that signed it, then **Run anyway**. It installs for their own account with no administrator prompt.
- **macOS** says "Apple could not verify ... is free of malware" with **Done** and **Move to Trash**. They choose **Done**, then open **System Settings**, **Privacy & Security**, scroll to **Security**, and press **Open Anyway** on the line about the blocked installer, then their password and **Open**. Control-clicking the file and choosing Open no longer works on a current Mac; the Open Anyway button appears only after that first attempt, which is why Done comes first. The installer then offers **Install for me only** (their home folder, no password) or **Install for all users**; either works and updates itself in place.

Never suggest turning Gatekeeper or SmartScreen off, and never send anyone to a download other than that page.

## The steps

1. **Install.** They run the installer. Sidekick starts, puts an icon in the tray on Windows (the notification area by the clock, sometimes behind the ^ arrow) or in the menu bar on a Mac (top right; there is no Dock icon), and opens its **setup wizard** by itself: a row of numbered steps, **Welcome**, **Connect**, **Access** and **Done**, each with Back, Continue and **Skip for now**. Walk them through it step by step; **Set up Sidekick...** under **This app** runs it again later.
2. **Connect.** The wizard's Connect step is the **Add connection** box: they type this instance's address (the app tidies it as they leave the box) and choose **Sign in with browser**, or press Enter.
3. **Sign in.** Their normal browser opens on this instance's own login page. They sign in the way they always do; the app never sees their password.
4. **Approve.** The page then asks **"Connect Sidekick on \<their computer\>?"** with Approve and Cancel. They choose Approve, the tab says they can close it, and the app shows the connection as signed in. A computer that was paired before and reinstalled shows up instead as a pairing request on this instance's Devices page, with **Approve and replace** the old row as the first offer; the `ui-devices` skill has that page.
5. **Choose the access.** The wizard's Access step, or the connection's page in the companion window afterwards, where four choices sit one under the other: **Off**, **Observe only**, **Change things** and **Full access (YOLO)**. A new connection starts at **Observe only**. The middle two show tick boxes underneath, and what is ticked is what the agent may do.
6. **Grants, on a Mac.** After the access choice the wizard adds one step per permission that choice needs: **Screen Recording** for seeing the screen, **Accessibility** for clicking and typing. Each step's **Open System Settings** opens the right pane with Sidekick listed; they switch it on and come back, and the step's line flips to **Granted**. Screen Recording reaches a fresh start only, so that step then offers **Relaunch Sidekick**. If macOS still shows Not granted after the switch is on, the step's own fallback sentence applies: in that pane select the Sidekick row, press **−**, then **+** and choose Sidekick at the path the step names, then relaunch. Until the Mac build is signed these grants lapse after every update and have to be given again; the app says so. Windows has no such step.
7. **Done.** The last step sums up the connection, the access and, on a Mac, each grant's state, with **Start at login** ticked by default.

Signing in is the only verb that connects, and signing out is the only one that disconnects and forgets the pairing. There is no separate connect or disconnect button to hunt for. Where a control is in the app, and what each part of the companion window does, is the `ui-sidekick-app` skill.

## What each choice means for you

- **Off**: the computer is connected but will do nothing. Everything is refused.
- **Observe only**: the boxes that read. **See the screen** is screenshots, the window list and reading a window's elements; **Read files** is the folders they add, always read-only here whatever they granted.
- **Change things**: every box. **See the screen** and **Act on the screen** (clicking, typing, keys, dragging) are ticked when they choose it; **Run commands** and **Files** are theirs to tick. Ticking Run commands hides the folder list, because a shell reaches the whole file system and folder limits cannot apply while it is on.
- **Full access (YOLO)**: everything on, every file their account can reach, a shell running as them, no sandbox. Say so honestly if they ask what they are agreeing to.

A person can change any of this at any moment. It survives a restart of the app and of the computer; it goes back to Off when they switch which connection controls the computer, and **Pause all access** in the tray parks everything until it is turned off again.

## A Linux server

On a Linux server Sidekick is a service with no screen: it starts at boot with nobody logged in and gives the agent a shell and files, the way SSH would, over the same outbound connection as any other computer. It runs as an account of its own, `sidekick`, and the package gives that account every command through sudo with no password, so an agent that writes `sudo -n` runs as root there. Say that plainly with the consent above, before they install: on a server, Full access with sudo is root.

1. **Install.** `curl -fsSL https://pkg.1p.dev/sidekick.sh | sh` adds the signing key and the repository and installs the package. For someone who will not pipe a script to a shell, the repository lines are published beside it; after adding them by hand it is `sudo apt install sidekick` or `sudo dnf install sidekick`. The machine's own upgrades keep it up to date from then on.
2. **Sign in.** `sudo sidekick login <this instance's address>`, with the address they use for this instance in their browser. The terminal prints an address to open.
3. **Approve and paste the code back.** They open that address in any browser, on any device, sign in as usual and approve **"Connect Sidekick on \<the server\>?"**. The page then shows a sign-in code with a **Copy** button; they paste it into the terminal that asked. The code works once, for five minutes, and pairs that server and nothing else, so it is never read out to anyone.

The server then appears on the Devices page like any computer, and revoking or forgetting it there works as it does for one.

## The browser extension

Sidekick also comes as a browser extension, which pairs the browser itself rather than the computer it runs on. It is a pairing of its own: a person can have both, or either, and page work belongs to the extension where there is one. One Chromium build serves Chrome, Brave and Edge.

**It is in the Chrome Web Store**, as **Sidekick**, and the store keeps it up to date. Chrome and Brave install it from there as they would any extension; Edge installs it too once **Allow extensions from other stores** is on. Then they pin the Sidekick icon from the puzzle-piece menu and click it to open the side panel. The store's copy has the id `flnabefpklgfgenlnjgkibgiieliholn`, which is the id the approval page shows when they sign in. An unpacked build (**Developer mode** and **Load unpacked** on `chrome://extensions`) is for development; do not offer it to a customer.

The browser's install prompt names the **debugger** permission, and the browser shows "Sidekick started debugging this browser" for as long as Player One is on a page. That banner is the point: it is how they see when an agent is working in their tab, and cancelling it takes control back.

**Signing in** is the instance's own page, as on a computer. In the panel they put this instance's address in **Instance URL** and press **Sign in**; an ordinary tab opens on this instance's `/connect-device`, they sign in there however they normally do, and the page asks **"Connect Sidekick in <their browser>?"** with the extension's id underneath, the one line they can check against their own extensions page. **Approve** sends the tab back with the pairing done, and the extension closes it. No password reaches the extension. The browser asks once to allow the extension on that instance's address, and it has to be allowed for the sign-in to finish. **Advanced** holds a username and password fallback for an instance whose page cannot do this yet.

**The access** is the same ladder cut to what a browser has: **Off**, **Observe only** and **Change things**, with **See the page**, **Act on the page** and **Open and close tabs** under them, the third off unless they tick it. No Full access, no Run commands and no Files, because there is no shell and no disk. No wizard, no tray and no operating-system grants either. One thing worth pointing out while they are in there: **Sites Player One never sees** in the panel is a list of sites Player One is refused on whatever the access says, which is where a bank or a work mailbox belongs. It covers every connection in that browser, and **Pause all access** and **Stop** are both there too.

## When it does not work

A companion or an extension that will not connect, a refusal, a device removed on the instance or a missing OS permission: `sidekick-troubleshoot` has each one and its fix.
