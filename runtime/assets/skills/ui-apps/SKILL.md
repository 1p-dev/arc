---
name: ui-apps
description: "Arc apps and their page (/apps/arc/<name>): small web apps (a folder with index.html and app.json) placed as a Page on the menu, a Side panel, a Dashboard tile or a Window. Load when the operator asks what an app page shows, how an app reaches Arc, why an app is not on the menu, or to write, copy, remove or place an app with the apps tool."
tags: [arc app, app.json, manifest, app page, live arc, arc-live, player one sdk, PlayerOne.connect, open the app again, dashboard tile, side panel, menu page, mini app, widget]
tier: deferred
metadata:
  player-one:
    emoji: "🧩"
    always: false
---

# Arc apps

An Arc app is a folder holding an `index.html` and an `app.json`. The operator places it in up to four places: a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, and a **Window**, the app on its own URL in a separate browser window. They are not hosting's managed apps or hosted sites (`host_site`).

Use the `apps` tool; never write `apps.placements` in ui.prefs by hand.

## The app page

Each of Arc's own apps placed as a Page has a row on the menu under its title, opening `/apps/arc/<name>`: the app's title and description over the app itself. Today only Arc's own apps open there; a project's app can be written, copied and placed, and has no page to open on yet.

- The page passes its query on to the app, so `/apps/arc/arc-live?chat=<a chat's key>` opens the live arc on that chat's arc.
- The app holds a short-lived session of its own while the page is open and closes when the page is left. If its session ends (Arc restarted, the app was removed) the page says so with **Open the app again**, which starts a new one.
- An app that tries to leave its page or to reconnect a second time is closed, and the page says why with the same button.

**Only the operator opens an app** (a stated boundary): opening one gives it Arc as the operator, so it happens because they opened the page, never for an agent. Send them the link instead.

## Arc's own apps

- **Live arc** (`arc-live`): one arc as it runs, its chats as a tree with each one's role, division, state, status line and latest journal note, and what waits in it for an answer. It shows the arc the page was opened with (`?chat=`, any chat in the arc), otherwise the arc that wrote to its journal last, with a choice of the others that wrote recently. It updates as the arc changes.

## How an app reaches Arc

An app runs in a sandboxed frame: no storage, no cookies, no network of its own, and no way to read the page around it. It reaches Arc through the Player One SDK, which Arc puts into every app's page:

```js
const gw = await PlayerOne.connect();
const res = await gw.request("arc.tree", { sessionKey });   // { ok, payload, error }
const off = gw.on("arc.changed", (change) => { /* read again */ });
gw.onStatus((status) => { /* "connecting", "connected" or "disconnected" */ });
```

- The app acts as the operator, with read and write access and nothing beyond it: no admin, approvals or pairing. What it may call is decided by Arc for every call, so an app lists no methods.
- Read only after the status says `connected`, and read again each time it does, since what changed while it was down was missed.
- Write the page with `textContent`, never `innerHTML`: what agents wrote reaches the app as text.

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

## The tool's actions

- `list`: Arc's apps and this project's, each with its manifest or its `problems`.
- `get`: one app (`source`: `arc` or `project`, and `name`).
- `add`: `name` and `files` (`{ path, content }`). Needs manage on the project's workspace.
- `copy`: `source` and `name` of the app to copy, optional `newName` (default `<name>-copy`). An app holding a link or a hard-linked file is not copied.
- `remove`: without `confirm: true` it answers the files, bytes and places it would leave; with it the folder is deleted (there is no trash) and the app leaves every place.
- `place`: `place` (`page`, `panel`, `tile` or `window`), optional `position` (0 first) and `replaces` (an app to swap out in the same spot, such as an older version). Only on the operator's own turns, when they asked.
- `unplace`: from one `place`, or every place when none is given.
- `placements`: where apps are placed now, each with its title and `missing` when the app has gone.

Placement is the operator's layout: place an app only when they asked for it. A placed app's menu row appears at once.

A coding agent may only `list`, `get`, `add` and `copy`. To remove or place an app, tell whoever gave you the task.

## Related places

- Live arc: `/apps/arc/arc-live`
- Dashboard: `/dashboard`

For any other page, the `web-ui-pages` skill is the authority; never guess a route. The `page.navigate` panel command takes the operator there.
