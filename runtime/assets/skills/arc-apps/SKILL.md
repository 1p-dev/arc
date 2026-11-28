---
name: arc-apps
description: "Arc apps, apps connected to Arc the product (not to arcs, the teams of sessions). For an arc (a project run as an organisation of sessions), load `arc-router` by name. Writing a small web app that works with the Arc data and agents of whoever opens it (a folder with index.html and app.json, through the apps tool and the Player One SDK), placed as a Page on the menu, a Side panel, a Dashboard tile or a Window, and installable anywhere as a PWA; not a hosted app for people outside Arc (website-builder) or an app not connected to Arc. Also the Apps page (/apps, under Manage), with an Open link and an On the menu switch, and an app's own page (/apps/arc/<name>). Load when asked to make an app, tool or dashboard connected to Arc, or when the operator asks what apps they have, how to get an app, put an app on the menu or take it off, open one, what an app page shows, or to write, copy, remove or place an app with the apps tool."
tags: [arc app, make an app, build an app, my own app, pwa, apps, apps page, manage apps, my apps, app list, on the menu, menu switch, put on the menu, take off the menu, open app, preview, project app, app.json, manifest, app page, live arc, arc-live, player one sdk, PlayerOne.connect, open the app again, dashboard tile, side panel, menu page, mini app, widget]
tier: deferred
metadata:
  player-one:
    emoji: "🧩"
    always: false
---

# Arc apps

An Arc app is a folder holding an `index.html` and an `app.json`. The operator places it in up to four places: a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, and a **Window**, the app on its own URL in a separate browser window. They are not hosting's managed apps or hosted sites (`host_site`).

Use the `apps` tool; never write `apps.placements` in ui.prefs by hand.

## The Apps page

**Manage > Apps** (`/apps`) lists every app, one row each: Arc's own first, then the apps of the project on screen (every project's in All projects). A row shows the app's title, one line on what it is, and where it comes from: **Arc's own** or **Project: <the project's name>**. The page updates by itself when an app is added, fixed or placed.

- An Arc app that opens as a page has **Open**, which goes to its page, and an **On the menu** switch. On gives the app a row in the main menu, off takes it out. The switch changes the Page place only: an app also placed as a tile, side panel or window stays there. It applies at once; if the runtime refuses (a place holds at most 20 apps) the switch goes back and says why.
- A project's app opens as Arc's own do, with no approval step: an app of this installation, Arc's or a project's, acts as the operator's own UI does (Frank's ruling). Its row has Open and the **On the menu** switch when it is made to open as a page. It stays with its own project: it opens in that project and its calls are held to it, whatever project is selected or whichever chat it opens beside, unless a call names another project, as any of this installation's apps may. Only apps downloaded from somewhere else, when there are such apps, will stay outside.
- An Arc app whose manifest does not list `page` has neither: it says it is not made to open as a page.
- An app that does not read says it cannot open and lists what is wrong with its `app.json` or folder. Read the same problems with the `apps` tool's `get` and fix the files in the project's `apps/<name>` folder; it appears as readable on the page as soon as it reads.
- There is no editor and no add or copy form on the page: agents make, copy and remove apps with the `apps` tool, and a new app shows up in the list when it is ready. An empty list says to ask your agent.

What the page does, the tool does: the list is the `apps` tool's `list` (Arc's own and the chat's own project's apps only: the page can also show other projects' apps in All projects) and `placements` (which apps are on the menu), and the switch is `place` and `unplace` with `place: page`. Putting an app on the menu or taking it off is the operator's layout, so do it only when they asked, on their own turn. Opening an app stays the operator's alone (below), so Open has no tool: send them the link.

## The app page

Each app placed as a Page has a row on the menu under its title (the **On the menu** switch on the Apps page puts it there): one of Arc's own opens at `/apps/arc/<name>`, a project's at `/apps/project/<projectId>/<name>`, and in a window of its own at `/apps/window/arc/<name>/` or `/apps/window/project/<projectId>/<name>/`.

- The page passes its query on to the app, so `/apps/arc/arc-live?chat=<a chat's key>` opens the live arc on that chat's arc.
- The app holds a short-lived session of its own while the page is open and closes when the page is left. If Arc restarts, the page opens a new session for it under the same frame, so nothing typed in it is lost, and says "Reconnecting…" over it while that takes longer than a few seconds. Only an app Arc refuses (the app was removed) shows **Open the app again**, over the frame, which starts a new one.
- An app that tries to leave its page or to reconnect a second time is closed, and the page says why with the same button.

## Beside a chat, and in a window

**The app menu is Arc's, not the app's.** In the preview pane and in a window the app shows under a slim bar Arc draws above it, with the app menu (⋯) at its right. On a page there is no bar and no header: the app fills the page as any page's content does, and its ⋯ is one of the round controls at the page's top right, beside the notifications bell. The menu holds: **Beside the chat**, **As a page** or **In its own window** (the current one ticked; choosing another moves the app there and closes where it was), **Full screen** (the bar then slides away and comes back when the pointer nears the top), and, for Live arc open in the preview pane, **In the preview pane** (whole, or one tab alone), which turns the open pane that way at once and is how the pane opens it from then on; on a page or in a window it is not there, as there is no pane to change. In an app's own window, while the browser offers it (Chrome, Edge, Brave), it also has **Install as an app**: the window names the app's own web manifest (served at `/__apps__/arc/<name>/manifest.webmanifest`, scoped to `/apps/window/arc/<name>/`), so the browser installs that app, under its own title and a letter icon, not the whole of Arc. Where the browser offers nothing, or the app is already installed, there is no item. An installed app is the same window page: it opens with a fresh session of its own each time, at the device's authority, and keeps nothing. An app never draws its own menu, pop-out or full screen button: when writing one, leave that corner and those controls to the frame.

An app made for a side panel opens as a tab beside the chat, live and in its own frame; **Open full map** in the Organisation pop-up opens Live arc there. A side panel asked to show an app's page (`/apps/arc/<name>`, as a link or a preview) shows the app's tab instead, since Arc's own pages never sit in a frame. The tab's pop-out moves the app to a window of its own (`/apps/window/arc/<name>`) that the person can drag to any screen, still live. Live arc is on the menu from the start, until the operator takes it off.

**Whole app or one tab: the person's choice.** Live arc opens in the side panel either whole, its own tab row inside, or as one of its tabs alone (Now, Organization, Activity, Tasks, Decisions or Chats), whichever the person chose. They choose on the Apps page (**In the side panel** on Live arc's row: **Whole app**, or **<tab> alone**), or tell you, and you set it with `prefer` (below) on their own turn. Full map opens it that way; an open that way already is brought forward. A link opens one tab alone too: `/apps/arc/arc-live?tab=decisions&single=1`.

**Answers from an app are the operator's.** An app that answers or cancels a question the operator was asked does so as the operator, and the request records it as from that app by its title (Alerts shows "App · Live arc", and the agent reads that the operator answered from the Live arc app).

**Only the operator opens an app** (a stated boundary): opening one gives it Arc as the operator, so it happens because they opened the page, never for an agent. Send them the link instead.

## Arc's own apps

- **Live arc** (`arc-live`): one arc as it runs, on a row of pages: **Now**, and beside it each page once it is built (a page still to come has no tab, and with Now alone there is no row). Now draws the arc as lanes of time. **Needs you** lists the questions agents asked the operator through the operator inbox, oldest first, each with the asker's context line (its recommendation and what happens with no answer) and who asked in which division; journal waits and blocks are not in it (they show on their lane). Each question has its choices as buttons and a box with **Send** for the operator's own words: an answer goes back as theirs, marked as from the Live arc app, and the answered card leaves. The question and its context keep the asker's formatting (bold, short lists, and https links, which open in a new tab); the asker's recommended answer is the first button, highlighted with a tick, past four choices the rest fold behind a counted "N more", and **Explain more**, last, asks the chat that asked to explain the question without answering it, after which the card says "Asked to explain". An urgent question's answer opens the asking chat with it typed instead, for them to send. When no question is open it says all clear, and when it cannot read them it says so. Under it, **Write to** the arc's own chat sends a message there as the operator's, to be answered in that chat. **The arc, over time** gives each division a lane (first the lane of the chats in no division, named after the arc's own chat, then each division under the one its lead sits in) with the last 30 minutes flowing towards a "now" line: a mark per journal entry (working, finished, waiting, still waiting, failed or blocked, a chat starting work) and a thread per task that closes when the task ends. A new entry drops into its lane as it is written; pressing a mark opens the chat that wrote it. Beside them: **Running now** (the chats whose run is in progress and whose latest entry has not ended their work, each with its own status line, else a plain headline from this run, never its note; six cards in fixed slots, a chat that comes in cross-fading into the slot of one that went, so nothing below moves), **Blocked and on hold** (the newest six, the blocked first, and the rest behind a counted "N more" that opens them in place) and **Recently done**. Now holds only what waits on the operator, what runs and what just finished: the journal is the Activity page's, the latest chats the Chats page's and the decisions the Decisions page's. A title or a name is the way into its chat (there are no separate open buttons); a row in Blocked and on hold or Recently done opens in place to its whole note. A chat with no title is named as the Organisation pop-up names it: a lead by its division and role ("Ops lead"), else its label, description or first line, else "<agent> chat", and never by an id; a row names a chat's division beside it, but not the management chat's lane (no division) nor a lead's own ("Ops lead" alone). Each chat shows its agent's own picture. Nothing moves under the operator's typing or pointer: a change waits behind a "new" pill. Nothing takes a box or a choice from them either: a box keeps its focus, caret and words through every read, a resize and a list's reorder, and a choice is never redrawn while it has focus. It shows the arc the page was opened with (`?chat=`, any chat in the arc), otherwise the arc that wrote to its journal last, in any project but a pretend one (the runtime finds it, and the page opens the app in that arc's project), with a choice of the others in that project that wrote recently; except from a pretend project (the operator names them in the `arc` settings, the test project Harness Testing among them), where it opens on that project's own arc, built from its own chats and records, and an app opened there reaches nothing outside the project: it cannot answer a question another project asked, nor name another project, so a check can answer cards and press every button there without touching the real arc's records or the operator's Now: a question a chat of that project asks goes to no channel of the operator's and shows only in that project's own Now, never in Alerts, the bell or Activity. When the settings could not be read at boot, a bare Live arc says so and opens nothing until it is open from a chat; the runtime's own start and finish rows count, so a coding harness that writes nothing itself still puts its tree on the list. One column at a phone's, a side panel's or a narrow pane's width, Needs you first and Recently done straight after what runs; on a page with room, two columns: what waits on the operator, the write box and Recently done on the left, beside the lanes and what runs or is held, each column a stack of its own so neither leaves a hole for the other. Times read as a person says them ("just now", "5 min ago", "today 14:21", "yesterday 09:40", "Mon 23 Nov"), in the viewer's own time, with the exact moment on hover; how long something has waited stays a span ("for 41 min"). It follows Arc's light or dark theme where it is open: the Arc page around it in a panel or on a page, and that browser's Arc theme in its own window (System resolves to the device's setting, as Arc does), and changes with it at once.
- **Organization**, Live arc's page beside Now: a diagram of the arc, not of its workers, drawn as a tree. The arc's own chat is the top node, its divisions sit side by side under it joined by lines, and a division whose lead sits in or reports into another sits under that one. Where the tree does not fit across (a phone, a side panel, beside the open detail when there are many divisions), it is an indented list with the same lines. A division node shows only its lead (face and name, with a blue dot while the lead is at work) and a short status: the tasks under way in it (as the Tasks page counts them), how many of its chats are at work, how many chats it has, and when it was last active ("just now", "12 min ago", "9h ago", "yesterday", then the day). A count of none is left out. The arc's node says how many divisions it has. A division the arc's map (`arc/ARC.md`) names on its records-repos list that no session leads shows as one with **No lead yet**, with its filed tasks. A division the map's serves list says serves others (`<!-- serves -->`, then `- Ops: \`ops-…\` \`*\``, `*` for every division, or the ids it serves) says **Serves every division** (or names them) and is joined to those it serves by a dashed line. Every other arc that wrote lately is drawn too, from its own tree, the one on screen first; a chat with helpers and no division is not an arc and is left out. The diagram fills the page's width with no frame of its own; its nodes are cards. A lead's face or name opens the lead's chat, and the arc's face or name opens the arc's own chat. A division's name shows its detail beside the diagram, or as a sheet from the bottom at a side panel's or a phone's width: its **People and chats** (its lead first, then the running, the waiting, the idle and the ended, each the latest first). Each name there opens its chat, and the detail's own name opens the lead's; there are no Open buttons. Names are never ids. A search above the diagram lists the agents, divisions and chats that match and lights the node each sits in.
- **Activity**, beside Organization: everything the arc's agents write to its journal, newest first under a line for each day, fifty at a time with **Show older** for more, with filters for status, division, person, kind (updates or events), notable and above, and words in the notes, every choice by name. A title opens the chat that wrote it, and the rest of the row opens in place to the whole note, where its task stands now, its files and its task's history. A decision filed in the arc's record also stands in the list, as a line that says "Decision filed", in the day its file is dated; its title goes to that decision on Decisions, so nobody writes a decision in the journal as well. A status, kind, person or notable filter hides those lines.
- **Chats**, beside Activity: every chat in the arc, each with its agent's picture, its name, its role and division, how its run stands and what it says it is doing; the running come first, then the waiting (on its own entry, a question to the operator or a task that waits), the idle and the ended (finished, stopped, failed), each the latest to speak or write first. The search narrows it by name, role, division or status line, and from three letters also finds the arc's chats whose own messages hold the words ("matched in the chat"), beside a choice of division and of run state. A chat's name opens it; the rest of its row opens in place to what waits on it when its pill says "Waiting" (a question for the operator, or a task of its own that waits or is blocked, each with how long), its latest journal entry (headed "Latest journal entry, 4 h ago" when it is half an hour or more older than the chat's last activity), when it was last active and when its work started ("Running for" while that run goes on; nothing when the journal does not say), the chat it reports to, the chats under it and its agent, each name again the way in. The chats under it come in the list's order, each with how it stands; the ended ones wait behind a counted "N more" that opens them in place, and two of one name say when each was last active.
- **Tasks**, beside Activity: every task, running, waiting, blocked, open and done (Done folded until asked for): the arc's filed tasks merged with what the journal says of each, and the tasks only the journal names, marked from the journal. A title opens the chat that holds the task, and the rest of the row opens in place to its record and its whole history; where the filed tasks cannot be read, one calm line says so and the list is what the journal says.
- **Decisions**: the questions waiting on the operator first, answered exactly as on Needs you, then the arc's filed decisions, the settled ones newest first and then those not decided yet. It reads the most the records method answers (1000; the method lists the asking arc's own division first, then the others), sorts them newest first itself and shows 24 settled; a counted "N more" shows the next ones in place. When the records come from more than one record repo (the arc's and the company's), tabs group them: All first, then each repo by its name and count, each tab newest first with its own 24 and "N more". A repo the first read cut short is read again on its own (up to 1000), so a small repo's decisions are never crowded out by a big one's; a repo that could not be read is named in one line. With the records feed live, the journal adds only an entry that says it is a decision ("Decided:", "Ruling:") that no filed decision covers, each said once. A title opens the chat that holds the decision, and the rest of the row opens in place to why, who decided, when, and what it replaces or was replaced by.
- **A page on its own:** `?tab=<id>` opens Live arc at that page (`?tab=organization`), and `single=1` with it shows that page alone, with no row, as a panel of its own; the whole app, row and all, can be a side panel too. The app keeps its arc and page, so it opens again where it was.

## How an app reaches Arc

An app runs in a sandboxed frame: no storage, no cookies, no network of its own, and no way to read the page around it. It reaches Arc through the Player One SDK, which Arc puts into every app's page:

```js
const gw = await PlayerOne.connect();
const res = await gw.request("arc.tree", { sessionKey });   // { ok, payload, error }
const off = gw.on("arc.changed", (change) => { /* read again */ });
gw.onStatus((status) => { /* "connecting", "connected" or "disconnected" */ });
gw.openChat(sessionKey);                                     // asks the page to open that chat; no answer
gw.open("chat", sessionKey, { draft: "..." });               // a chat, session, agent or job; a draft is never sent
gw.open("link", "https://example.com/page");                 // an outside https page, in a new tab
```

- `open` and `openChat` are the one way an app sends the person anywhere. The page opens only what the person may open in this app's project, and ignores anything else without an answer, so an app cannot tell which chats exist. A link to another site does nothing in the frame (no popups, no top navigation): open it with `gw.open("link", url)` from the click itself. Only an `https:` address opens, in a new tab that cannot reach back to Arc. The page takes an open only on the person's own click or key in the app itself (its frame has the focus), so never call it on load or from a timer.
- The frame runs scripts and nothing else that acts: no form submission (the sandbox has no `allow-forms`, and `form-action` is closed), no popups, no `alert` or `confirm`, no top navigation. It is the same frame on a page, in a side panel tab and in a window. So never wrap a box in a `<form>`: send on a button's click or on Enter in your own script, and show the result in the page.

- The app acts as the operator, with read and write access and nothing beyond it: no admin, approvals or pairing. It reaches the paired computers, their browsers and the Trash as the operator's own page does, since the operator or their own agents wrote it. Apps downloaded from someone else will later be outside by default, with per-app permissions; that is not available yet. What it may call is decided by Arc for every call, so an app lists no methods.
- Read only after the status says `connected`, and read again each time it does, since what changed while it was down was missed.
- Write the page with `textContent`, never `innerHTML`: what agents wrote reaches the app as text.
- `openChat` is the one way an app sends the person anywhere. The page opens the chat only when it is in the person's own chat list and not in the Trash, and ignores anything else without an answer, so an app cannot tell which chats exist. Leaving for the chat closes the app.
- An app follows Arc's theme where it is open, not the device's: style dark from `:root[data-theme="dark"]`, which the SDK sets from the page's light or dark before the app's first paint (the frame is named with it) and changes when the page does, including a change made in another tab (`gw.onTheme` for script). Never `@media (prefers-color-scheme)`: on a phone whose system is dark and whose Arc is light, the app would be dark.
- The frame loads no font from the web: an app that wants Inter, or any face, ships the file in its folder, as the live arc app does.

## app.json

```json
{
  "name": "standup",
  "title": "Standup",
  "description": "Today's journal, one line per agent.",
  "places": ["page", "tile"],
  "version": "1.0.0",
  "icon": "calendar"
}
```

- `name`: a lowercase slug (a-z, 0-9, dashes, at most 40), the same as the folder's name.
- `title`: at most 80 characters. `description`: one line, at most 280.
- `places`: one or more of `page`, `panel`, `tile`, `window`. The app can only be placed where this lists.
- `version` (optional) and `icon` (optional, an icon name from the chat card catalogue, never a file).
- Any other key is refused, with the nearest field named. Fix every listed problem in one pass.

## Where apps live

- **Arc's own** ship with Arc and are read only. Copy one (`copy`) to change it.
- **This project's** live in `apps/<name>/` in the project's default workspace. A project with no default workspace has no apps.

The tool always works on the chat's own project; it takes no project argument.

## Writing an app

- Every `href` and `src` is relative (`js/app.js`, never `/js/app.js` or a full URL to this instance). Load scripts with `defer`, so they run after the SDK.
- At most 30 files and 1 MB in all. No `.env`, `.git` or other secret-bearing files.
- `add` refuses a name already taken: pick another, or `remove` the old one first.
- After `add`, call `get` and read `problems` if it does not read.
- A live list of work shows what matters now: running, then waiting, then idle, then finished, each by latest activity; the latest ~24, then a counted "N more" that opens in place.
- A waiting question has its option buttons and an answer box with Send, sent from script: the app's frame has no allow-forms, so a `<form>` never submits.
- An app draws no frame controls of its own (open, close, pop out): Arc's app menu has them.
- **The org chart is ready made.** Load Arc's own, the one the web UI draws, instead of writing a map: `<link rel="stylesheet" href="__ui/org-chart.css">` and `<script src="__ui/org-chart.js" defer></script>` (the runtime serves both, in any folder, as it serves the SDK), then `PlayerOneUI.orgChart(element, { nodes, focusId, onOpenNode })`. `element` needs a height. A node is `{ id, label, sublabel?, detail?, warning?, face?, kind?, count?, badge?, children? }`; `face` is an image address, and the name's first letter shows if the picture will not load. `kind: "division"` wears a division mark instead; `kind: "more"` with `count` is a group of boxes left out ("+69"), and a press on it should open them in place. It returns `{ update(nodes, { now? }), focus(id), fit(), destroy() }`: `update` with `now` shows the tree at once, for a change the person asked for (opening a group), where a plain update waits until the pointer leaves; `focus` brings a node into view each time it is called (false for an id it does not hold); and `fit`, or the option `fit: true` on open, fits the chart in the box, never below a zoom where a name reads, the rest reached by dragging. Many boxes under one sit in rows as wide as the box suits. It drags, zooms at the wheel and the pinch, has + − and fit, and a Full page button; a press on a node is the click (`onOpenNode`), with a hover tone and a keyboard ring; it holds a new tree while the pointer is on it or a node has focus. It needs the accent, popover, sidebar and radius tokens beside the usual ones (`arc-live/tokens.css` has them) and brings React with it (about 93 KB gzipped).

## The tool's actions

- `list`: Arc's apps and this project's, each with its manifest or its `problems`.
- `get`: one app (`source`: `arc` or `project`, and `name`).
- `add`: `name` and `files` (`{ path, content }`). Needs manage on the project's workspace.
- `copy`: `source` and `name` of the app to copy, optional `newName` (default `<name>-copy`). An app holding a link or a hard-linked file is not copied.
- `remove`: without `confirm: true` it answers the files, bytes and places it would leave; with it the folder is deleted (there is no trash) and the app leaves every place.
- `place`: `place` (`page`, `panel`, `tile` or `window`), optional `position` (0 first) and `replaces` (an app to swap out in the same spot, such as an older version). Only on the operator's own turns, when they asked.
- `prefer`: how an app opens in the side panel, `panel: "whole"` or `panel: "tab"` with `tab` (the app's own name for it: `now`, `organization`, `activity`, `tasks`, `decisions` or `chats` for Live arc). Only on the operator's own turns, when they asked: it is their choice. With `fullMap` (`panel`, `window` or `browser`; `scope: "chat"` for this chat alone, where `default` follows every chat again) it sets where the Organisation pop-up's Open full map shows Live arc, the same choice as Chat settings › Organisation.
- `unplace`: from one `place`, or every place when none is given.
- `placements`: where apps are placed now, each with its title and `missing` when the app has gone.

Placement is the operator's layout: place an app only when they asked for it. A placed app's menu row appears at once.

A coding agent may only `list`, `get`, `add` and `copy`. To remove or place an app, tell whoever gave you the task.

## Related places

- Apps: `/apps`
- Live arc: `/apps/arc/arc-live`
- Dashboard: `/dashboard`

For any other page, the `web-ui-pages` skill is the authority; never guess a route. The `page.navigate` panel command takes the operator there.
