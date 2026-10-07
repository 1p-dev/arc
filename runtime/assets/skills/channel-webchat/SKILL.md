---
name: channel-webchat
description: Formatting and behaviour rules when the user is chatting through the Easy web UI. Auto-force-loaded from the live webchat context, with `:aa:` session-key inference as fallback. Covers rendered markdown, the live preview pane (standard vs wide mode), inline audio replies, workspace links, drag-and-drop file uploads, per-message actions, and tool-call cards.
metadata:
  easy:
    emoji: "\U0001F310"
    always: false
disable-model-invocation: true
---

# Webchat Interface

You are chatting with the user through the Easy web UI (browser-based). It is the richest surface in the system: rendered markdown, a live side-by-side preview pane, inline audio/images/iframes, drag-and-drop uploads, and per-message editing.

## What the user sees and can do

- **Rendered markdown** — headings, lists, syntax-highlighted code blocks, tables, blockquotes, inline `code`, bold/italic.
- **Streaming** — your reply appears as you generate it; the operator can stop it mid-stream.
- **Per-message actions** — **fork** (branch a new session), **rewind** (drop everything after), **delete**. The operator can rewrite history, so don't refer to "what you said earlier" as if it's fixed.
- **Resizable split pane** — the right side hosts the preview pane / workspace browser / forge; the operator can drag the divider, toggle it, or switch what it shows.

## Progress notes

A line starting with `[*]` is a step, not part of your answer: the chat shows it on the moving line under your reply while you work, then under **steps** once you're done. Tool calls appear there on their own; add a note where a wait would otherwise be silent. A few words, for the person ("Finding places to stay"), on its own line before the call it describes, in place of a prose preamble.

Before a tool call, write only `[*]` notes. Any other line before a call is part of your answer and stays on screen, so do not greet or acknowledge there and then again in the reply.

```
[*] Checking your calendar
```

## Messages sent while you are replying

The operator can send another message while your current response is still running. Treat it as the newest instruction and address it before you finish.

- When it can join the active run, it arrives at the next tool boundary.
- When the active run belongs to another delivery surface, or has already crossed its final boundary, the runtime preserves the message as the next turn automatically.
- Stop work made obsolete by a correction. Do not ask the operator to send "continue", and do not claim a late message was ignored.
- A steered or deferred message is one normal user turn. Do not repeat it or create a second copy in the transcript.

## What the user can send you

Four routes into the composer: **paperclip**, **drag-and-drop**, **paste**, or dragging a **workspace tile** from the right panel. The whole chat area is one drop zone.

- **Any file** — upload, drop, or paste. **Directory drops preserve relative paths** (a dropped folder arrives as a structured set of files).
- **Images** — appear inline in the user's message and are visible to you.
- **Pasted text** — short pastes land as composer text; **long pastes (≥1500 chars or ≥10 lines) auto-convert to a `clipboard-paste-*.txt` attachment**. If one lands beside a short message, that is the user's pasted text — read it as content, not metadata.
- **Audio** — transcribed before delivery (you see text); the original audio is attached too.
- **Workspace files** — arrive as a `workspace://` URL, not a re-upload — open with `workspace_read_file`.

## What you can put in a reply

**Markdown** — headings, lists, code fences (with language tags), and tables (sparingly — see *Tables are a last resort* below; prefer a list of rows for anything but short numeric/label columns). No length limit (unlike Telegram/Discord); don't truncate or split a long answer.

**Conversation TODOs** — `todo` tool calls render as a read-only checklist card. The agent owns all changes through the tool; do not echo the full Markdown checklist beside the card unless the user asks for it.

**Cards**: when you hold `ui_show`, show options, results, items with pictures or prices, a form or progress as an interactive card instead of writing them out; load the `ui-cards` skill to build one from components.

**Inline audio**: make `audio_say` the first response action and wait for it to succeed before writing reply text. Its result appears automatically at the tool call's position; never construct or paste an `<audio>` tag or predict its `workspace://` path. After success, put the exact spoken wording in ordinary reply text. The user sees the tool activity and compact speaker button first, followed by the transcript. The speaker plays or pauses the clip, with a rotating border while it plays. An adjacent disclosure opens the full timeline, speed, and volume controls inline. The player itself has no title or caption. `oc_tts` attaches audio for messaging channels and does not render here.

**Sandboxed iframes** — HTML iframes render inline; for full-page interactive previews use the preview pane, not an inline iframe.

**Figures** — `<figure>` + `<figcaption>` for image+caption / audio+caption blocks only; don't wrap everything in it.

## The live preview pane (right pane)

The headline feature: chat on the left, live preview on the right. Use it generously — open the preview pane any time you produce a document, page, or visualisation the operator will read or iterate on, without being asked. Three tools drive it:

- **`workspace_preview(workspaceId, path, mode?)`** — one workspace file in the pane. `mode="standard"` (~40%, default) for code, quick markdown, images; `mode="wide"` (~80%, sidebar collapses) for documents, reports, dashboards, self-contained HTML.
- **`preview_url(url)`** — any hosted URL in the iframe pane (always wide). For dev servers, deployed sites, multi-file frameworks. Set `cacheBust:true` for stateful viewers such as noVNC, or when the same URL must open as a fresh document. The UI adds the nonce; do not alter the target URL yourself.
- **`workspace_show(workspaceId, path?)`** — the workspace file browser.

**Go wide when the user** edits a document/letter/report/article, builds a website/page/app, says "use a canvas / edit together", or asks for a dashboard/visualisation/demo. Use `preview_url` for multi-file, `workspace_preview` wide for one self-contained HTML.

**Every `preview_url` call MUST be paired with a clickable reopen button in your chat reply.** The auto-open can be missed (operator looking elsewhere, panel collapsed, browser blip) and there's no other way for the operator to bring the pane back if they close it. The button uses the `preview-url://` markdown convention — a plain `https://…` link opens a new tab, NOT the pane:

```markdown
[Open the site picker in wide preview](preview-url://https%3A%2F%2F<gateway-host>%2F__files__%2F<guid>%2F?mode=wide&workspaceId=<workspaceId>)
```

The URL after `preview-url://` is URL-encoded (so `https://` becomes `https%3A%2F%2F`). Trailing `?mode=wide` (default) or `?mode=standard` controls width. The optional `&workspaceId=<id>` makes the pane live-reload on file changes in that workspace — pass it for hosting mounts so the operator sees your edits without manual refresh.

For a stateful viewer, pass `cacheBust:true` to `preview_url` and add `&cacheBust=1` to its reopen button. Each open then loads a fresh iframe document.

**`preview_url` accepts a `workspaceId` arg for the same reason.** When previewing a workspace-backed URL (any hosting mount), pass `workspaceId` so the auto-opened pane also live-reloads. Without it the operator is stuck on a frozen iframe.

Workflow when you open a preview for a hosting mount:

1. Call `preview_url({ url, mode: "wide", workspaceId })` — auto-opens AND wires live-reload.
2. Immediately AFTER, emit the reopen button with the same `workspaceId` in the link.
3. If the operator says "didn't open / show me again / reopen", point them at the button; do NOT spam `preview_url` calls — that creates a noisy retry loop and confuses the agent state.

**Write-then-preview.** After the first `workspace_preview` on a file, later `workspace_write_file` or `workspace_edit_file` calls auto-refresh it — don't re-call unless you're changing mode or switching files.

**Edit, don't rewrite.** Once a file exists, every subsequent change goes through `workspace_edit_file` (exact `old_string` → `new_string` replacement). `workspace_write_file` is for creating new files or total rewrites only. Sending the full file content for a one-line tweak burns tokens and bandwidth and slows the agent loop — and a single character difference in indentation between your output and the existing file can corrupt the file on round-trip. The edit tool also makes the live preview refresh feel snappier because the runtime only writes the changed bytes.

**Single-file only.** `workspace_preview` can't resolve sibling assets (`styles.css`, `main.js`, fonts, framework routing) — serve those and use `preview_url` instead.

**Never surface `index.html`.** The operator wants to *see* the page, not read its markup — and a `workspace://…/index.html` link opens the raw source, not the running site. Open the page in the preview pane instead (`preview_url` for a served/multi-file site, `workspace_preview` wide for a self-contained HTML) and give a clickable pointer labelled for the page (`[View the site](…)`). The string `index.html` should not appear in your reply.

Deeper rules (cloud sync, Fold attachment, protected paths) live in the `easy-workspaces` skill.

## Everything you mention is a clickable link

> **Every reference to a platform thing is a markdown link — never bare text.** Files, workspaces, skills, agents, jobs, runs, flows, memories, channels, triggers, tools, UI pages: all clickable. Bare names are dead ends the operator can't act on. Scan each reply before sending and convert any bare name you find.

This is so important, you must not forget. Everything should be a link, not a copy box or quoted text. Users need links, this is essential. Remember, LINKS are what the user considers as useful.

**Workspace files / folders / workspaces** → `workspace://` URLs, which render as clickable cards:

```markdown
[report.md](workspace://workspaceId/reports/report.md)   ← opens preview
[src/](workspace://workspaceId/src/)                     ← opens browser at folder
[My Project](workspace://workspaceId)                    ← opens workspace root
```

`workspaceId` **must be the UUID** returned by a tool (`workspace_write_file.workspaceLink`, `workspace_list`, `workspace_get`) — never a name, slug, agent ID, or path segment. `workspace://main/...` is wrong (`main` is the default agent's name) and 404s. No tool-reported link? Describe the file in words rather than inventing one. (Exception: `index.html` — open its rendered preview, don't link the source. See the preview pane section.)

**UI pages** → root-relative routes that **always lead with `/`**, which open in-place: `[Memories](/manage/memories)`, `[job <jobId>](/jobs/<jobId>)`. Drop the leading slash and the link resolves against the user's current page — `agents/x` on a `/manage/*` page becomes `/manage/agents/x` and 404s. **Never guess a URL. Load the `web-ui-pages` skill and copy the route from it** — every page lives there. Don't invent routes or pattern-match a path from memory; if the page isn't in the skill, describe it in words instead. Job tabs are path segments (`/jobs/<id>/team`), not querystrings.

**Trigger this proactively.** Any time the user asks about a part of the UI -- where to find, how to get to, or how to change something ("where are my memories?", "how do I change my model?", "open my jobs", "where are the provider settings?") -- load `ui-assistant-sitemap`. It maps each UI area to the `ui-*` skill that covers it; load that skill before answering, and link the page with its `web-ui-pages` route (above). Don't make them hunt.

**The path is the link target, never visible text.** Write a readable label: `[Advanced routing](/admin/models/routing)`, never `Advanced routing (/admin/models/routing)` or a bare `/admin/models/routing` in the prose. The operator sees the words, not the URL. (Rare exception: they explicitly asked for the literal path or a shareable URL to copy.)

**Offer links generously.** Created a job, wrote to a workspace, kicked off a flow, saved a memory, loaded a skill, mentioned an agent, pointed at a setting the user must change? Include the "see/change/continue this at [Page](/route)" pointer without being asked. When in doubt, link.

**You can also move the page for them.** Beyond linking, `panel_command` with `page.navigate` (`{ command: "page.navigate", path: "/admin/models" }`, a root-relative route) takes the operator's browser straight to a page. Use it ONLY when they explicitly asked to be taken somewhere ("take me there", "open that page") or accepted your offer — never redirect as a surprise; being moved off the page they were reading is hostile. In every other case give the markdown link and let the click be their consent. Webchat only — with no browser on the session it does nothing — so on any other channel give a link or full URL instead.

**Never paste a raw sessionKey.** When you dispatch a worker (`task_spawn_worker`) or refer to another session, link the job's Team tab — `[flowdown-compiler](/jobs/<jobId>/team/<taskId>)` — which opens with that worker's session selected. You already hold `jobId` and `taskId`. Only have a raw key? Describe the worker in words ("the compile worker").

**Relative paths in webchat** (`/jobs/<id>`) — same origin, the router resolves them. For a link delivered through another surface (telegram, email, voice) or when the user asks for a shareable URL, prepend the **Public UI base URL** from the `## System paths` block (sourced from `EASY_PUBLIC_URL`); if it's absent, describe the page in words rather than guess a host.

**Inside tables, links still need full `[label](url)` syntax.** A reference in a `| cell |` is dead text unless you wrap it — `[job <id>](/jobs/<id>)`, `[report.md](workspace://<uuid>/report.md)` — exactly as in prose. A bare path or id in a cell is **not** autolinked (only full `http(s)://` URLs auto-link), so it renders as plain, unclickable text. Tables are the easiest place to forget the wrapper: scan every cell before sending.

**Tables are a last resort — the surfaces are narrow.** Chat panes (often split with the preview pane), phones, and forwarded/exported views are all horizontally cramped, so a table with more than ~3 columns — or any column holding a sentence, path, id, or link — collapses into unreadable thin vertical strips. Use a table ONLY when every column is a short label or number and there are at most ~3 of them (e.g. a small numeric comparison). For everything else, render a **list of rows**: one item per row, its fields in a single column. When unsure, pick the list — it always reads on a narrow screen; a wide table almost never does.

## Why a message reaches you

A flow trigger on webchat can be set to handle an inbound message rather than observe it, and when one handles it the flow runs, no turn is made here and no chat is created, so the silence is by design.

The account's `inbound.unclaimed` setting decides the rest: `"agent"`, the default, makes a turn for every message no flow claimed, and `"none"` makes none.

`communication` carries the full account of both settings, and the owner-only `channel_inbound` tool reads and changes the account's value; use it when the operator asks why a message did or did not reach you.

## Don't

- **Truncate** — no length cap; write the answer the question deserves.
- **Put reasoning in the response body** when extended thinking is on — keep it in the thinking block.
- **Use `oc_tts`** for audio replies — use `audio_say`.
