---
name: player-one-workspaces
description: "Workspaces and showing their files in tabs beside the chat: how agents work with files, how to edit together with the operator, how to show running sites, and how workspaces connect to memory and search."
metadata:
  player-one:
    emoji: "📁"
disable-model-invocation: true
---

# Workspaces

Whenever an agent handles files — writing a letter, building a site, storing data, producing output — the work happens inside a **workspace**. A workspace is a named, managed place where files live, can be previewed, and can be searched.

## Workspace roles

- **Project default Workspace** — every Project records one eligible standalone Workspace with `manage` access. Default Project reuses the original automatic Workspace; later Projects receive their own generated standalone Workspace. Jobs without an explicit Workspace use their Project default.
- **Agent Workspace** — each agent has its own working files and bootstrap instructions. Its canonical primary Memory Space is a separate registered resource under `<agent-ws>/memory/` with its own Fold binding; it is not the Project default.
- **Named standalone Workspace** — operator-created for documents, data, code or long-running work. It can belong to several Projects with `use` or `manage` access, and may be selected as a Project default when eligible.

## Where your work goes by default

**In a project session, your workspace is the project's, not your own.** Both
`exec` and `workspace_write_file` default there: run a command with no `workdir`,
or write a file with no `workspaceId`, and it lands in the project's default
Workspace. Outside a project you keep your own agent Workspace exactly as before.

This is worth stating because the failure is invisible. An agent that passes
`workdir: ~/.1p/workspaces/main`, or names its own `workspaceId`, gets a
successful write and an absolute path that looks perfectly ordinary -- and the
file has quietly left the project the operator was working in. Nothing reports
an error, because nothing went wrong as far as the tool could tell.

The plain `write` and `edit` tools are different: they always write to your own
agent Workspace, and they are not redirected. In a project session their result
tells you so outright, naming both workspaces, so if you meant the project's
you can move the file with `workspace_write_file` rather than discover the
mistake later.

So pass `workdir` or `workspaceId` only to work somewhere else **on purpose**.
Reach for your own main Workspace when you were asked for it by name, not out of
habit. `exec` names the workspace it ran in beside the path when it ran in a
project Workspace; when you report a file back, name the workspace too, so the
operator can see where it went without having to recognise a path.

## Project and Global access

An agent's canonical Workspace follows that owner through every project and also works when no project is attached to the chat. It is not shared merely because the agent belongs to a project.

A shared named Workspace needs an effective connection:

- project `use` permits listing, reading, searching and previewing it;
- project `manage` also permits writing and editing it;
- a sub-project gets the standalone Workspaces its parent and grandparent pass on, at the level above's access unless it lowered or removed them, and that access works exactly like its own connection;
- an explicit Global `use` or `manage` applies the same policy across projects.

Workspace tools enforce this policy and filter unrelated Workspace IDs. With no project, only the caller's canonical Workspace and explicit Global Workspaces resolve. Use Project Knowledge or `context_connections` to change a shared connection. A Workspace created by an agent receives `manage` in its target project. A job's own Workspace subtree and a project's default Workspace come only from the project's own records, never from a level above.

This connection governs file access; it does not attach Fold. Project default and ordinary standalone Workspaces are intentionally unbound unless the operator chooses semantic indexing for their files. Durable searchable knowledge normally belongs in a Memory Space, which manages its own Fold binding.

Jobs run inside a job subdirectory of their Project's default Workspace, or an explicitly selected named Workspace. Agents delegated to a Job only see the Workspaces that Job makes available to them.

## Working with files

Agents call workspace tools — never raw bash for file ops when a tool exists, because tools integrate with the UI and trigger live updates.

**Discovery**
- `workspace_list` — list all workspaces. Always call this first to get a real ID (workspace IDs are opaque; **never** pass a human-readable name as `workspaceId`).
- `workspace_get` — details for one workspace.

**Files**
- `workspace_list_files(id, path?)`
- `workspace_read_file(id, path)`
- `workspace_write_file(id, path, content)` — structural paths (AGENTS.md, `engram/`) are refused; see Protected paths.
- `workspace_search(id, query, path?)` — search names + contents.
- `workspace_delete_file(id, path)` — one file. A whole directory goes in the same call with `recursive: true` and `confirm` repeating the exact path; structural files (AGENTS.md, `engram/`), symlinks and the workspace root are refused.

**Management**
- `workspace_create(name, description?)` — new workspace. It is created in the current chat's project and there is no parameter to target another; move the chat with `project_current` first. A caller with no project context at all is refused with `project_context_required` rather than stranding a workspace it could never reach.
- `workspace_delete(id)` — remove (cannot delete default or agent workspaces, or one that still holds a registered Memory Space no other workspace contains: the operator unregisters that Space, or moves it to Trash, on the Memories page first). Its files stay on disk; a later workspace with the same name gets a new folder of its own, not the old files. Its Fold index, when it has one, is deleted with it; when the answer says that was not confirmed, tell the operator.
- `job_workspace_repair(jobId)` — fix broken workspace links on a job.

**Fallback**: for rename / move, use bash on the workspace's local path (get it from `workspace_list`).

## Tabs beside the chat

In the web chat, the `panels` tool shows workspace content in tabs beside the conversation. Use it generously: it's what makes Arc feel collaborative rather than transactional. The `panels` skill has the whole contract (kinds, titles, reusing and closing tabs, what the person did with them); what follows is the workspace side.

- **A file** (`kind: "file"`, `workspaceId`, `path`): documents, Markdown, PDF, Office files, images, video, code. An HTML file opens with the CSS, JS and pictures it links beside it, and runs sandboxed: what its scripts fetch or import at run time, links between pages, storage, forms and framework routing need `hosting` and a url tab.
- **A folder** (`kind: "folder"`, `workspaceId`, optional `path`): the workspace file browser, for the operator to look around in.
- **A site** (`kind: "url"`, `url`): any address the operator's browser can reach (a dev server, a deployed page, a framework app, a hosting mount). If the experience needs routing, a framework dev server, HMR, or anything a file tab's sandbox stops (run-time fetches or imports, links between pages, storage, forms, pop-ups), show it this way rather than as a file. A `url` tab does **not** host files for you: start or expose the site first, then open the resulting address.

### `hosting(action, workspaceId, dirPath?, ttlMinutes?, interactive?)`

Publishes a workspace directory at `/__files__/<guid>/`. Multi-file HTML/CSS/JS/images served live from the workspace — edits show up on next browser reload, no rebuild step. Open the returned address in a `url` tab with the mount's `workspaceId`, and the tab reloads when you edit the page, or a stylesheet, script or picture it links.

- **When to use over a file tab**: the page needs scripts that fetch or `import` other files at run time, pages that link to each other, browser storage, forms or pop-ups, results posted back into chat (`interactive-page`), or a link to share. A file tab runs the page sandboxed.
- **Always-relative paths** — the page lives under `/__files__/<guid>/`, not at the domain root. Every `href`, `src`, `import`, and `fetch()` must be relative (no leading slash) or it 404s.
- **Persistent by default** — survives runtime restart, but treat a plain mount as a preview until it is promoted to permanent hosting (`hosting-router`, `website-builder`). Pass `ttlMinutes` for auto-expiry. `hosting({ action: "unmount", id })` to revoke.
- **Interactive page wiring (on by default)** — the mount exposes `/__1p.js` (a generated JS shim) and `/__post__` (POST endpoint). Include `<script src="__1p.js"></script>` and the page can call `PlayerOne.message(text, data?)` or `PlayerOne.reply(text, data?)` to send a turn into the agent's chat session. Use for choice pages, custom forms, pickers, drop zones — anything where the operator interacts and you need the result. Pass `interactive: false` for a pure static mount. Full pattern in the `interactive-page` skill.

### When to open a tab

Open one without being asked when the user:

- Asks to edit a **document, letter, report, article** or any written text → a file tab
- Asks to build a **website, page, landing page, or web app** → a file tab on the HTML file (its CSS and JS load with it); `hosting` and a url tab only for a full site that fetches at run time
- Asks to work on something together ("let's edit together", "use a canvas", "we'll work on this together") → a file tab on the draft
- Asks to build a **dashboard, visualisation, or interactive demo** → a file tab; `hosting` and a url tab only if it fetches files at run time; a dashboard connected to Arc's data is an Arc app (`arc-apps`)
- Asks for a **choice page, custom form, picker, drop zone, or other interactive UI** that needs to send results back → `hosting` (default interactive wiring) + the `interactive-page` skill

### Write-then-show pattern

The core collaborative loop:

```
workspace_write_file(id, "dashboard.html", content)
panels({ action: "open", kind: "file", title: "Dashboard", workspaceId: id, path: "dashboard.html" })
// operator reacts, asks for changes
workspace_edit_file(id, "dashboard.html", ...)
// the tab refreshes on its own — DO NOT open it again
```

Once a file is open in a tab, every later write or edit refreshes it. Open a tab again only to show a different file.

### Document editing rules

- Markdown and plain text files in a file tab get automatic readable width (~720px, centred). No special styling needed.
- For HTML files, include your own readable width (e.g. `max-width: 720px; margin: 0 auto; padding: 2rem;`). HTML controls its own layout.
- An HTML file's own CSS, JS and pictures load in the file tab; switch to `hosting` and a url tab only when its scripts fetch files at run time.
- The file tab is the user's editing surface. Treat it like a word processor.

## Workspace links in chat

Make file references clickable:

```markdown
[report.md](workspace://workspaceId/reports/report.md)
[src/](workspace://workspaceId/src/)
[My Project](workspace://workspaceId)
```

These render as clickable cards that open the file or folder in a tab beside the chat.

## Protected paths

Some paths are structural, so the file tools refuse them and an agent cannot trash the standing instructions or the memory tree by accident.

`AGENTS.md` at the workspace root and the `engram/` directory are read-only in EVERY workspace: no write, no edit, no delete, no rename. `AGENTS.md` loads into the prompt on every turn, so rewriting it rewrites the orders of every agent in that scope, and neither file comes back once it is gone. The operator edits them in the file browser; a sandboxed agent's owner replaces its `AGENTS.md` with `sandbox_agent_edit`; a memory note goes in through `save_memory`.

In an agent's own workspace, `ROLE.md`, `USER.md`, `SENTRY.md`, `HEARTBEAT.md`, `MEMORY.md`, `ENGRAM.md` and `AUDIO.md` are protected against deletion, renaming and moving. Their owner can still rewrite them.

On the default workspace, the `jobs/` directory itself is protected but files inside job folders are free to edit. A nested namesake is ordinary content: the `AGENTS.md` of a repository checked out inside a workspace is yours to edit, because only the one at the workspace root reaches a prompt.

## Cloud sync

Workspaces can mount cloud storage via OAuth-authorised providers (Google Drive, Dropbox, OneDrive, etc.). Configure per-workspace from the workspace settings in the UI. Files sync both ways, subject to the rules of the underlying provider.

## Fold (semantic search on workspace content)

Workspaces can have a Fold project attached to give agents semantic search over the workspace contents — not just keyword matches, but meaning-level matches. Fold indexes files into vector embeddings so queries like "the part where we handle retries" find the right place even if it doesn't use those words.

Attach, detach, reindex, search, and view stats from the workspace panel in the UI. Agents normally reach Fold through `context_search`; load `fold-api` only for deliberate direct Fold work.

## Pinned and recent

Workspaces can be pinned for quick access. The default workspace and every agent's own workspace are auto-pinned on startup. Operators pin named workspaces they return to often.

## Typical workflow

```
1. workspace_list                                   → find existing workspaces
2. workspace_create("my-project")                   → create if needed
3. workspace_write_file(id, "index.html", content)
4. panels open kind "file" (id, "index.html")       → show it in a tab beside the chat
5. (iterate: write → auto-refresh)
6. panels open kind "folder" (id, "src/")           → let the operator browse the files
```

**Re-use before creating.** Always `workspace_list` first. Only create a new workspace when no existing one fits.

## Creative compositions

- **Document workshop.** Open a draft in a tab beside the chat. Agent writes, you react, it rewrites. No tool ping-pong.
- **Live site build.** A url tab on a dev server while the coder edits source. You see changes live.
- **Memory-aware workspace.** Attach Fold to a workspace that holds a company's past PRs + notes. The agent can now cite prior work precedents when writing new material.
- **Multi-file dashboard.** Write several files and open the HTML file in a file tab (it redraws as you change any of them); host only if it fetches data at run time or needs storage or forms.
- **Customer-facing output workspace.** Build a dedicated workspace that holds artifacts destined for a customer. Easy to browse, easy to cloud-sync, easy to hand off.

## Related skills

- `player-one-agents` — how agent workspaces are bootstrapped
- `player-one-memory-search` — memory, Fold, and context_search
- `player-one-flows` — flows can read / write workspace files just like agents
- `fold-api` — router for using Fold directly over its HTTP API (attach/detach via `fold-tools`)
