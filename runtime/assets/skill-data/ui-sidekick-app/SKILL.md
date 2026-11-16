---
name: ui-sidekick-app
parent: sidekick-router
description: "The Sidekick app on a person's Windows PC or Mac: its tray or menu bar menu, connection pages, access choices, setup wizard and permission steps. Load when the operator asks where a control in the app is, what it does, or how to change what Player One may do on their computer."
tier: deferred
tags: [sidekick, app, tray, menu-bar, connections, connection, access, observe-only, change-things, full-access, folders, take-control, wizard, permissions, screen-recording, accessibility, updates, windows, macos, about, add-connection, pause, idle-timeout, companion, tick-boxes, refusal]
metadata:
  player-one:
    emoji: "🧭"
disable-model-invocation: true
---

# The Sidekick app

Sidekick is a small application that lives in the tray on Windows (the notification area by the clock, sometimes behind the ^ arrow) and in the menu bar on a Mac. It has no main window of its own that stays open: a click on its icon opens the side panel with the person's chats, a right click opens its menu, and the menu opens a companion window for managing connections. Everything below is the person's to change, on their own screen; you can see the result of their choices in your standing line and in the `oc_nodes` tool, and you can guide them to the control, but nothing in the app is yours to set. A Linux server has no app, tray or window: its service is set up and managed with the `sidekick` command, which the `sidekick-setup` and `sidekick-troubleshoot` skills cover.

The words in bold are the app's own. Use them, and use "connection" for what the app pairs to, never "profile".

## The menu

Right click the icon (on a Mac, the menu is also on the panel's own header). It is built fresh from the app's real state each time it opens.

- **Connection: <instance name>** opens a submenu with one row per saved connection, named by the instance, with a status dot on the one that is active and the computer name in its help text. Clicking another row **switches** to that connection: it becomes the one controlling the computer, the previous one's work stops, and it starts at Off; clicking the active one opens its page. Below the rows, **Manage connections...** opens the companion window, which is where connections are managed rather than switched.
- **Access: <what is allowed>** is the active connection's access as text, and cannot be changed here. While paused it reads **Access: paused (<what it will be> when resumed)**.
- **Pause all access** is the emergency stop: the computer admits nothing until it is turned back on, and every connection's choices are kept as they were.
- **Take control requested...** appears only while an agent is asking for the foreground, and reopens the prompt. **Paused: Hand back** appears after the person took control, and gives the keyboard and mouse back to the agent, which looks at the window afresh first. **Agent is controlling: Take control** appears while an agent holds the foreground and pauses its input until they hand back.
- **About Sidekick** shows the version in full, the platform, and **Check for updates** with its answer in place.
- **Update to <version> and restart** is present only while an update is waiting, and does the whole thing from that one choice; the item shows its progress. While an update is waiting, or an agent is asking to take control, the whole icon turns red, and goes dark again afterwards. Nothing pops up by itself.
- **Settings...** opens the companion window (on a Mac, the Settings window, also at Command-comma). **Quit** closes every window, disconnects cleanly and leaves nothing running.

The icon's tooltip says the access and, when one applies, that an agent is controlling, that the person has paused it, or that a take control request is waiting.

## The companion window

One window, three views. Windows shows them as pages with a back arrow; a Mac shows the connections in a sidebar beside the selected one's detail.

**Connections** lists one card per saved connection, the active one first: its name, its host and status word (**Connected**, **Connecting**, **Reconnecting**, **Problem**, **Not connected** when the active one is off, and **Not selected** for every inactive one, which is in no state at all because nothing is talking to it), the active one's access, and the instance's own facts (version, agent count, sessions, uptime) once known, with the faces of its agents underneath. Clicking a face opens that agent's chat. **Add connection** is below the cards. Then **This app**: **Start with Windows** or **Start at login** (on for a fresh install; turning it off sticks), on Windows **Reserve space for the side panel** (off by default: the panel keeps its strip of the screen to itself, so a maximised window sits beside it, pinned or not) and **Reserve space when the panel is pinned** (on by default: pinning does the same, and an unpinned panel floats over windows; the Mac has neither), **Version** with **Check for updates**, and **Set up Sidekick...**, which runs the wizard again. On a Mac this section is the Settings window.

**Connection** is one connection's page, in this order:

- **Status**: one card with the status sentence ("Connected to *host* as *computer*", "Waiting to reconnect to *host*" with the attempt count, "Waiting to be approved on *host*", "Access revoked on *host*", "Not signed in", "Signed out"), who is signed in, and one button, the only two verbs the app has: **Sign in with browser** when nobody is, **Sign out** when somebody is. Signing in makes the connection and keeps it up; signing out ends it and forgets the pairing on both sides. There is no Connect or Disconnect. A chevron opens the last error in full and the device id. While a browser sign in is waiting the card says "Finish signing in in your browser, then come back" with **Cancel sign in**.
- **Instance**: the instance's name and facts and its agents' faces, the same as the card on Connections.
- **Access**: below.
- **This computer**: **Computer name**, what this computer is called on the instance and in your standing line. It takes effect when they leave the box.
- **Advanced**: a collapsed **Development** expander with a username and password sign in for a machine with no usable browser, and a shared instance token sign in marked **Development only**. A connection paired either of those ways cannot open a chat window signed in; the browser sign in is the fix.
- **Remove connection**: confirms with the instance's address, then signs out, asks the instance to forget the computer, deletes the credentials and drops the connection. If the instance kept the device, a second dialog says so and points at the Devices page.

**Add connection** takes the instance's address (tidied as they leave the box), and **Sign in with browser** (or Enter) opens their normal browser on the instance's own sign-in page. There is no way to save an address without pairing it. On success the new connection becomes the active one: the previous one stops, and the new one's access starts at **Observe only**.

## The Access section

On the connection's page. **What this connection may do** offers four choices, one under the other:

- **Off**: nothing.
- **Observe only**: what reads. **See the screen** and **Read files**; the shared folders are read only here whatever they are set to.
- **Change things**: what is ticked. **See the screen**, **Act on the screen** (ticking it ticks See the screen: an agent that may click but not look is driving blind), **Run commands**, **Files**. Ticking Run commands hides the folder list, with a line saying a shell reaches the whole file system so folder limits cannot apply while it is on; the folders come back when it is unticked.
- **Full access (YOLO)**: everything, no sandbox, a shell running as them, every file their account can reach. The card under it says exactly that.

Choosing a level applies its preset ticks (Observe only ticks See the screen; Change things ticks See and Act) and keeps the folders. Choosing anything while paused turns the pause off.

Under **Files**, one row per shared folder with **Read** or **Read and write** (read only under Observe only), **Change** and **Remove**; **Add folder** opens the system folder picker and ticks Files. Empty: "No folders yet. Player One can reach nothing on this disk until one is added." A folder's label is its name until they rename it; that label is what your standing line shows in the brackets.

Also on the page: **Idle timeout**, the minutes a shell may sit unused before it closes (0 never closes it; the card says how many are open now), and **Allow auto takeover**, available only when the connection may act on the screen: on, an agent may take the foreground without asking; off, the person is asked each time and chooses **Allow once** or **Deny**.

What each connection is set to survives a restart of the app and the computer. It goes back to Off when the person switches which connection controls the computer, and Pause all access parks everything until it is turned off.

## The take control prompt

A small always-on-top window titled **Take control requested**, with the reason in the agent's own words, what allowing means, and two buttons: **Deny** and **Allow once**. Closing the window is not an answer; the request keeps waiting for its bounded time and is reachable again from the menu. A newer request replaces the reason. Nothing is ever allowed by dismissal or timeout. When you need the foreground, say what you are about to do before you ask, because that sentence is what they read.

## The setup wizard and the Mac's permissions

A launch with no connection saved opens the wizard by itself, and **Set up Sidekick...** runs it again: **Welcome**, **Connect** (the Add connection box; skipped when a connection exists), **Access** (the four choices, starting at Observe only, each saying which grants it needs on this platform), one step per grant the chosen access needs, and **Done**, with a summary and the start-at-login box. Every step has Back, Continue and **Skip for now**; skipping leaves the access as chosen and the grant missing.

**Welcome** shows where the icon is, because a new icon is easy to miss, and a "Welcome to Sidekick" popup at the icon carries the wizard on when it is clicked. On Windows the wizard moves the icon onto the taskbar for this (where it cannot, Welcome draws the arrow, the list behind it and how to drag the icon down); on a Mac the popup stays at the menu bar icon until it is clicked, the wizard leaves Welcome or the wizard closes.

On a Mac the grants are the operating system's: **Screen Recording** for seeing the screen and **Accessibility** for clicking and typing. A grant step explains what the grant lets Player One do and has **Open System Settings**, which clears any permission an earlier build left and opens the right pane, with a live line reading **Granted**, **Not granted yet** or **Pending restart**. Screen Recording reaches a running copy only after a restart, and the wizard restarts once, at the end, not at that step: if System Settings offers to quit and reopen Sidekick, the step says to choose **Later** (**Quit & Reopen** works too, and the wizard comes back at that step). While anything the chosen access needs is pending, Done's button reads **Restart Sidekick**, and the restarted copy opens on Done with each grant's state. The steps across the top tick a granted permission and mark a pending one. The grant steps still say the grants are given again after each update until Sidekick is signed, and when a grant the chosen access needs has stopped counting after an update the wizard opens by itself at that grant's step. There is no separate permissions list in the app: to fix a grant without touching the access, run **Set up Sidekick...** again, or switch Sidekick on under Screen & System Audio Recording or Accessibility in System Settings, which is where a refusal of yours for a missing grant should send them. Windows needs no grants for seeing or acting.

## What you can see and do

- Your standing line carries the computer's name, the machine it is, its access and ticks, the shared folders and the shell; the `sidekick-router` skill reads it. The `oc_nodes` tool's `devices` action lists every computer paired to this instance with whether it is connected now, and its `forget` action removes a pairing (a connected computer's owner is asked to confirm first).
- Nothing in the app can be changed from here: no tool signs in, changes access, ticks a box, adds a folder, pauses, or answers a prompt. Name the control and wait for them.
- A computer paired but not connected needs only Sidekick opened on it and, if it says signed out, **Sign in with browser**; nothing needs reinstalling. The `sidekick-troubleshoot` skill has every refusal and its fix.

## Related places

The instance's side of the pairing is on its Devices page, where a pairing request from a reinstalled computer is approved and a computer is forgotten or revoked -- `/admin/devices`, described by the `ui-devices` skill. The route is the link target; show the operator a readable label, never the bare path. The `web-ui-pages` skill is the authority for any other route.

Coverage is info: the app is on the person's own computer, and every control in it is theirs. You explain, read the result, and act on the computer through the `oc_nodes` and `exec` tools within what they chose.
