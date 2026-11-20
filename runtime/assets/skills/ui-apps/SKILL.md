---
name: ui-apps
description: "Write, check, copy, remove and place Arc apps with the apps tool: a small web app (a folder with index.html and app.json) that the operator places as a Page on the menu, a Side panel beside a chat, a tile on the Dashboard or a Window on its own URL. Covers the app.json manifest and its fields, the apps/ folder in the project's default workspace, relative paths only, which runtime methods an app may ask for, and why an app does not show up. Not hosting's managed apps or a hosted site (host_site)."
tags: [arc app, app.json, manifest, dashboard tile, side panel, menu page, mini app, widget]
tier: deferred
metadata:
  player-one:
    emoji: "🧩"
    always: false
---

# Arc apps

An Arc app is a folder holding an `index.html` and an `app.json`. The operator places it in up to four places: a **Page** on the menu, a **Side panel** offered in the tabs' add menu beside a chat, a **Dashboard** tile, and a **Window**, the app on its own URL in a separate browser window. They are not hosting's managed apps or hosted sites (`host_site`).

Use the `apps` tool; never write `apps.placements` in ui.prefs by hand. If the tool is not attached, load it with `tools_load`.

## Where apps live

- **Arc's own** ship with Arc and are read only. Copy one (`copy`) to change it.
- **This project's** live in `apps/<name>/` in the project's default workspace. A project with no default workspace has no apps.

The tool always works on the chat's own project; it takes no project argument.

## app.json

```json
{
  "name": "standup",
  "title": "Standup",
  "description": "Today's journal, one line per agent.",
  "places": ["page", "tile"],
  "methods": ["journal.query"],
  "version": "1.0.0",
  "icon": "calendar"
}
```

- `name`: a lowercase slug (a-z, 0-9, dashes, at most 40), the same as the folder's name.
- `title`: at most 80 characters. `description`: one line, at most 280.
- `places`: one or more of `page`, `panel`, `tile`, `window`. The app can only be placed where this lists.
- `methods`: what the app asks to call. Empty for an app that only shows things.
- `version` (optional) and `icon` (optional, an icon name from the chat card catalogue, never a file).
- Any other key is refused, with the nearest field named. Fix every listed problem in one pass.

## Methods an app may ask for

| Method | Access | What it does |
|---|---|---|
| `session_team.tree` | read | The team tree under a chat |
| `journal.query` | read | The arc journal, a page at a time |
| `sessions.send` | change | Send a message into a chat |

Nothing else can be listed. Arc's own apps are trusted and never ask. A project's app, a copy of one of Arc's included, starts with no access: listing a method grants nothing, and the operator decides once per app. No agent can grant access.

## Writing an app

- Every `href`, `src` and `fetch` is relative (`js/app.js`, never `/js/app.js` or a full URL to this instance).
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

Placement is the operator's layout: place an app only when they asked for it.

A coding agent may only `list`, `get`, `add` and `copy`. To remove or place an app, tell whoever gave you the task.
