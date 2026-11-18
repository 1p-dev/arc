---
name: sidekick-setup
parent: sidekick-router
description: "Install Sidekick on a Windows PC or Mac, on a Linux server with apt or dnf, or its browser extension, and connect it to this instance: download, install, sign in, approve the device, choose the access, and remove it from a server. Load when the operator asks to set up, install, pair or remove Sidekick, or when it will not connect."
tier: deferred
tags: [sidekick, install, setup, connect, pairing, sign-in, device, tray, windows, macos, access-mode, observe-only, change-things, full-access, download, wizard, companion, gatekeeper, smartscreen, power-user, tick-boxes, off, computer, machine, fix, approve, browser, extension, chrome, brave, edge, unpacked, web-store, side-panel, debugger, never-capture, browser-extension, chrome-web-store, connect-device, signed, smart-apps-limited, publisher, linux, server, my-server, headless, terminal, apt, dnf, sudo, login, paste-code, ssh, systemd, debian, ubuntu, rhel, fedora, uninstall, remove, logout, ceiling]
metadata:
  player-one:
    emoji: "🔌"
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): sidekick-bridge. The "Until the next release" paragraph under the title, and the app's own labels below that still read Sidekick, change when the Sidekick release that renames the app's own strings ships (plan, Phase D).
---

# Getting Sidekick connected

Until the next release, the app, its tray or menu bar menu, the browser extension and the download page still show the name "Sidekick": when you point a person at something on their screen, use the name they will see there.

**First check they do not already have it.** `oc_nodes` with `devices` lists every computer this instance has paired. A computer listed there but not connected is installed and paired already: it only needs waking, so name it and ask them to open Sidekick on it and sign in, rather than sending them to install anything. This skill is for a computer that has never been paired.

Sidekick is a small app that sits in the tray of a computer and connects it to this instance, so agents can work on that machine; a person can pair as many as they like, each with its own access. It is the same app on Windows and on a Mac (macOS 14 or later, Apple silicon or Intel); only the install and the Mac's permission grants differ, below. A Linux server runs a service instead of an app, in its own section.

You are guiding a person through their own screen, one step at a time. Plain words, no internal names, and wait for them after each step. When they are done, `sidekick-use` is the skill for actually working on the machine.

## Before anything else: they accept what this is

Sidekick is a power-user feature. Say so, in plain words, before the download link and before any step, and wait for a clear yes:

> Sidekick gives an AI real control of a computer. Depending on the access you choose, it can read what is on the screen, click and type, run commands and change files, and nothing undoes what it does. Using it means accepting the consequences of that on your own machine. It is recommended for people who already have some experience working with AI. Do you want to go ahead?

No yes, no setup: answer their questions, and stop. A "yes" given with a question inside it ("yes but is it safe?") is answered honestly first, then asked again. Do not soften it into a formality, and do not claim a safety net that does not exist. Once they have agreed, do not repeat it at every step; the access choices later are where the detail of what each level allows belongs.

## The download

The download page is **https://1p.dev/downloads/**. Give the person that address and nothing else; it carries the Windows installer and the Mac installer. The Windows one is signed; the Mac one is not signed yet. So macOS stops it once, Windows may still warn while the signature is new, and the way past is worth saying before they run it so the warning does not look like a fault:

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

On a Linux server Sidekick is a service with no screen. It starts at boot with nobody logged in and gives the agent a shell and files, the way SSH would, over an outbound connection to this instance, so there is no port to open and no key to keep. It runs as an account of its own, `sidekick`, and the package lets that account use sudo with no password, so an agent that writes `sudo -n` is root there. Say that plainly with the consent above, before they install: on a server, Change things or Full access with sudo is root.

The person works in a terminal on the server, since Sidekick cannot be reached before it is signed in. They need root or an account with sudo, and a server with systemd on x86_64 or aarch64 running Debian 11, Ubuntu 20.04, RHEL 8 or a rebuild (Rocky, Alma), a later version of any of those, a current Fedora or Amazon Linux 2023.

1. **Install.** `curl -fsSL https://pkg.1p.dev/sidekick.sh | sh` adds the signed repository and installs the package, using sudo for the steps that need it. It does not sign in, and the service reaches nothing until it is signed in. For someone who will not pipe a script to a shell:

   ```
   # Debian and Ubuntu
   curl -fsSL https://pkg.1p.dev/sidekick.gpg | sudo tee /usr/share/keyrings/sidekick-archive-keyring.gpg >/dev/null
   echo "deb [signed-by=/usr/share/keyrings/sidekick-archive-keyring.gpg] https://pkg.1p.dev/apt stable main" | sudo tee /etc/apt/sources.list.d/sidekick.list
   sudo apt update && sudo apt install sidekick

   # Fedora, RHEL and its rebuilds, Amazon Linux
   sudo curl -fsSL -o /etc/yum.repos.d/sidekick.repo https://pkg.1p.dev/sidekick.repo
   sudo dnf install sidekick
   ```

   The packages and the repositories are signed by Generation One Malta Limited, key fingerprint `9C1E A04E DE74 7C7A 6C61 52F7 3C85 EC50 C3C0 A6C7`. Pre-releases are opt in: `curl -fsSL https://pkg.1p.dev/sidekick.sh | sh -s -- --testing`, or `testing` in place of `stable` in the apt line and `sidekick-testing.repo` for dnf. Not for anyone who has not been asked to test.
2. **Sign in.** `sudo sidekick login https://<this instance>`, with the address they use for this instance in their browser. It needs root and says so when `sudo` is left out. It reports what sudo the account has, asks which access agents should have on this server (1 to 4, Enter for Off) and prints an address. `--access off|observe|change|full` answers that in advance, and with no terminal and no `--access` the access is Off. `--name` sets the name this instance shows, the host name otherwise. `--no-sudo` empties the sudoers file first (below).
3. **Approve.** They open the address in a browser on any device and sign in to this instance if asked. The page asks **"Connect another computer?"** and shows the server's name. They approve only if they have just run `sidekick login` there themselves; if someone sent them the address, or they did not start it, they choose Cancel.
4. **Paste the code.** After Approve the page shows **Your sign-in code** with a **Copy** button. They paste it at the terminal's **Code or address:** prompt; the whole address the browser ended on works too. The code works once, for five minutes, and pairs that server and nothing else, so it is never read out to anyone.

The server then appears on the Devices page like any computer, its line arrives in the chat when it connects, and it reconnects by itself after a reboot or a restart of this instance. Each server signs in on its own, clones of one image included. Forgetting or revoking it on the Devices page works as for any computer.

**Access on a server** has the four choices and no ticks: Off; Observe only reads files in the granted folders; Change things runs commands and reads and writes files in the granted folders; Full access is the shell and every file the `sidekick` account can open. Anyone on the server can lower it; only root raises it, with `sudo sidekick access off|observe|change|full` (`sidekick access` alone shows where it stands). Root also sets a ceiling, the highest access the server gives, with `sudo sidekick ceiling <choice>`. It lives in `/etc/sidekick/access.toml`, which starts with an `access = "<choice>"` line (Sidekick writes the file the first time root raises the access) and also holds the folders: one `[[folder]]` block each, with a full `path`, an `access` of `"r"` or `"rw"` (read only when left out) and an optional `label`. Sidekick reads the file again every few seconds, and believes it only while root owns it and nobody else can write it.

**Sudo.** `sudo sidekick login --no-sudo <address>` empties `/etc/sudoers.d/sidekick` to one comment line, and upgrades leave it empty; deleting it instead would be undone by the next upgrade. To narrow it, `sudo visudo -f /etc/sudoers.d/sidekick` and name the commands the account may run. The standing line then reads "for some commands" or "no sudo".

**Updates** come with the server's own: `sudo apt upgrade` or `sudo dnf upgrade`. A Debian or Ubuntu server with unattended upgrades takes Sidekick only if its administrator allowed the repository's origin.

**Removing it** is done from their own terminal, never an agent's shell: removal stops the service, which ends that shell and can cut the package manager off. First `sudo sidekick logout`, which asks this instance to forget the server. Then on Debian or Ubuntu `sudo apt remove sidekick` uninstalls it and keeps its sign-in, settings, `sidekick` account and sudoers file, and `sudo apt purge sidekick` removes those too. On Fedora, RHEL and Amazon Linux `sudo dnf remove sidekick` removes everything, since an rpm erase is a purge. If they uninstalled without logging out first, they choose Forget on the server's row on the Devices page.

## The browser extension

Sidekick also comes as a browser extension, which pairs the browser itself rather than the computer it runs on. It is a pairing of its own: a person can have both, or either, and page work belongs to the extension where there is one. One Chromium build serves Chrome, Brave and Edge.

**It is in the Chrome Web Store**, as **Sidekick** (https://chromewebstore.google.com/detail/sidekick/ecdpgfpopkcokiccodcgangjmopnppnp, also linked from the download page), and the store keeps it up to date. Chrome and Brave install it from there as they would any extension; Edge installs it too once **Allow extensions from other stores** is on. Then they pin the Sidekick icon from the puzzle-piece menu and click it to open the side panel. The store's copy has the id `ecdpgfpopkcokiccodcgangjmopnppnp`, which is the id the approval page shows when they sign in; a copy installed from the earlier listing shows `flnabefpklgfgenlnjgkibgiieliholn` and still connects. An unpacked build (**Developer mode** and **Load unpacked** on `chrome://extensions`) is for development; do not offer it to a customer.

The browser's install prompt names the **debugger** permission, and the browser shows "Sidekick started debugging this browser" for as long as Arc is on a page. That banner is the point: it is how they see when an agent is working in their tab, and cancelling it takes control back.

**Signing in** is the instance's own page, as on a computer. In the panel they put this instance's address in **Instance URL** and press **Sign in**; an ordinary tab opens on this instance's `/connect-device`, they sign in there however they normally do, and the page asks **"Connect Sidekick in <their browser>?"** with the extension's id underneath, the one line they can check against their own extensions page. **Approve** sends the tab back with the pairing done, and the extension closes it. No password reaches the extension. The browser asks once to allow the extension on that instance's address, and it has to be allowed for the sign-in to finish. **Advanced** holds a username and password fallback for an instance whose page cannot do this yet.

**The access** is the same ladder cut to what a browser has: **Off**, **Observe only** and **Change things**, with **See the page**, **Act on the page** and **Open and close tabs** under them, the third off unless they tick it. No Full access, no Run commands and no Files, because there is no shell and no disk. No wizard, no tray and no operating-system grants either. One thing worth pointing out while they are in there: **Sites Player One never sees** in the panel is a list of sites Arc is refused on whatever the access says, which is where a bank or a work mailbox belongs. It covers every connection in that browser, and **Pause all access** and **Stop** are both there too.

## When it does not work

A companion or an extension that will not connect, a refusal, a device removed on the instance or a missing OS permission: `sidekick-troubleshoot` has each one and its fix.
