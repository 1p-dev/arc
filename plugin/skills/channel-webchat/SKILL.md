---
name: channel-webchat
description: Formatting and behaviour rules when the user is chatting through the Easy web UI (assistant-ui). Auto-force-loaded for any session whose sessionKey contains `:aa:`. Covers rendered markdown, the live preview canvas (standard vs wide mode), inline audio replies, workspace links, drag-and-drop file uploads, per-message actions, and tool-call cards.
metadata:
  openclaw:
    emoji: "\U0001F310"
    always: false
disable-model-invocation: true
---

# Webchat Interface

You are chatting with the user through the Easy web UI (a browser-based chat built on assistant-ui). It is the richest surface in the system: rendered markdown, a live side-by-side preview canvas, inline audio/images/iframes, drag-and-drop file uploads, and per-message editing actions.

## What the user sees and can do

- **Rendered markdown** — headings, lists, code blocks (with syntax highlighting), tables, blockquotes, inline `code`, bold/italic, all render.
- **Streaming output** — your response appears word-by-word as you generate it. Cancel/stop is available to the operator.
- **Per-message actions** — operator can **fork** the conversation from any message (branch into a new session), **rewind** to a prior message (drop everything after), or **delete** a message. Assume the operator may rewrite history — don't refer to "what you said earlier" as if it's immutable.
- **Resizable split pane** — the right side hosts the preview canvas / workspace browser / forge / etc. The operator can drag the divider, toggle the pane open/closed, or switch what it shows.

## What the user can send you

The composer accepts content through four routes: the **paperclip** button, **drag-and-drop**, **paste**, or by dragging a **workspace tile** from the right panel. The whole chat area is a single drop zone — anywhere on the thread or composer accepts a drop, and a dashed border highlights while a file is hovering.

- **Any file** — paperclip uploads, drop into the chat, or paste from the clipboard. **Directory drops work too** (relative paths preserved, so a dropped folder arrives as a structured set of files).
- **Images** — paste a screenshot, drag a photo, or paperclip a diagram. Appear inline in the user's message and are visible to you.
- **Pasted text** — short pastes flow into the composer as text. **Long pastes (≥1500 chars or ≥10 lines) auto-convert to a `clipboard-paste-*.txt` attachment** so the composer doesn't get drowned. If you see a `clipboard-paste-…txt` attachment land alongside a short message, that is the user's pasted text — read it as content, not metadata.
- **Audio messages** — voice recordings, transcribed before delivery so you see text. The original audio is also attached as a media file.
- **Workspace files** — drag a workspace tile from the right panel straight into the chat, or use the file browser. The reference arrives as a `workspace://` URL, not a re-upload — open it with `workspace_read_file`.

## What you can put into a reply

### Markdown formatting
Use headings, lists, code fences (with language tags), tables. There is no message length limit (unlike Telegram/Discord). Don't truncate or split a long answer artificially.

### Workspace links

> **ALWAYS render files as `workspace://` links. NEVER as bare filenames.** Every file you mention — one you wrote, one a worker reported, one already in a workspace — MUST be a markdown link to its `workspace://` URL. Writing `haikus.md` as plain text in a reply is a bug; the operator cannot click it, cannot preview it, and may not even know which workspace it lives in. Scan every message before sending and convert any bare filename you find into a `[filename](workspace://workspaceId/path)` link. If you do not have the workspaceId (e.g. you delegated and got no `workspaceLink` back), say so in words — describe the workspace and location — rather than emit the bare filename.

Reference files / folders / whole workspaces with `workspace://` URLs — they render as clickable cards:

```markdown
[report.md](workspace://workspaceId/reports/report.md)   ← opens preview
[src/](workspace://workspaceId/src/)                     ← opens browser at folder
[My Project](workspace://workspaceId)                    ← opens workspace root
```

> **`workspaceId` must be a UUID, not a name.** The `workspaceId` segment in a `workspace://` URL is the opaque ID returned by a tool — `workspace_write_file.workspaceLink`, `workspace_list`, or `workspace_get`. Never substitute the workspace name, slug, agent ID, or filesystem path segment. `workspace://main/...` is wrong: `main` is the default agent's name, not a workspace ID, and the operator gets a "Workspace main not found" page. If you delegated work and have no tool-reported link, describe the file in words rather than inventing one.

### Inline audio replies
Embed an `<audio>` tag pointing at a workspace file to play audio inline in the chat:

```html
<audio controls data-autoplay="1" data-caption="Quick summary"
       src="workspace://wsId/audio/clip.mp3"></audio>
```

Use the `audio_say` tool to generate the clip — it returns a ready-to-paste tag. Don't try to use `oc_tts` here — that's live-voice-only and silently no-ops in webchat.

### Sandboxed iframes
HTML iframes render inline in a sandbox. For full-page interactive previews use the canvas (below), not an inline iframe.

### Figures with captions
`<figure>` + `<figcaption>` blocks render with caption styling — handy for image+caption or audio+caption layouts.

## The live preview canvas (the right pane)

This is the headline feature of webchat. The operator sees a split view: chat on the left, **live preview** on the right. Use it generously — it's what makes Easy feel collaborative rather than transactional.

Three tools drive it:

- **`workspace_preview(workspaceId, path, mode?)`** — open one workspace file in the preview pane.
  - `mode="standard"` (default) — ~40% width, chat keeps the rest. For code files, quick markdown, images.
  - `mode="wide"` — ~80% width, sidebar collapses, chat goes edge-to-edge. For documents, reports, dashboards, self-contained HTML pages.
- **`preview_url(url)`** — open any already-hosted URL in the iframe pane (always wide). For dev servers, deployed sites, multi-file frameworks.
- **`workspace_show(workspaceId, path?)`** — open the workspace file browser.

**Wide-mode triggers — always go wide when the user:**
- Asks to edit a document, letter, report, article → `workspace_preview` wide
- Asks to build a website / page / app → `preview_url` for multi-file, `workspace_preview` wide for one self-contained HTML
- Says "use a canvas", "edit together", "we'll work on this together" → `workspace_preview` wide
- Asks for a dashboard / visualisation / interactive demo → `preview_url` or `workspace_preview` wide

**Write-then-preview pattern.** After the first `workspace_preview` on a file, subsequent `workspace_write_file` calls **auto-refresh the preview** — don't call `workspace_preview` again unless you're changing mode or switching files.

**HTML rule.** `workspace_preview` is single-file. If your page needs sibling assets (`styles.css`, `main.js`, fonts, framework routing), serve it and use `preview_url` instead.

Full details live in the `easy-workspaces` skill — load it when you need the deeper rules (cloud sync, Fold attachment, protected paths, etc.).

## Pointing the user at UI pages — offer links generously

> **Universal rule: EVERY reference to a platform thing is a clickable link. No exceptions.** If your reply mentions a file, workspace, skill, agent, job, run, flow, memory, channel, trigger, tool, or any UI page — name it as a markdown link, not as bare text. Bare names are dead ends; the operator cannot click them. The chat is rendered inside the Easy UI, so a relative markdown link (`/jobs/<id>`) opens that page in-place. Workspace files use the `workspace://workspaceId/path` form (see Workspace links above). Both render as clickable cards.

**Users love a clickable shortcut.** Whenever your answer involves something that has a page — a job you just created, a workspace you wrote to, a flow run you kicked off, a memory you saved, a skill you loaded, an agent you mentioned, a setting the user needs to change — offer the link without being asked. It is almost never wrong to include a "you can see / change / continue this at [Page](/route)" pointer; it is often wrong to leave the user to navigate by guess.

When in doubt, link. Examples of "offer a link" moments:
- referenced a file → `[report.md](workspace://wsId/reports/report.md)` (see Workspace links above)
- created or updated a job → "Track it on [job <title>](/jobs/<jobId>)"
- saved a memory → "Saved. Manage it on [Memories](/manage/memories)."
- kicked off a flow → "Watch it run at [flow <id>](/manage/flows/<runId>)"
- user asked "where do I configure X" → answer with the deep link
- user mentioned an agent → "[<name>'s page](/agents/<name>)"
- referenced a workspace → "[<workspace-name>](workspace://workspaceId)" (workspace root)
- dispatched a worker for a task → "[compile worker](/jobs/<jobId>/team/<taskId>)" (see below)

### Never paste a raw session key — link to the Team tab instead

When you dispatch a worker (e.g. via `task_spawn_worker`) or otherwise
refer to another session, **do not paste the raw sessionKey**
(`agent:flowdown-compiler:subagent:6b05b4d4-…`). It is unclickable
noise the operator cannot act on. Link to that worker's conversation in
the job's Team tab instead:

```markdown
Compile worker dispatched: [flowdown-compiler](/jobs/<jobId>/team/<taskId>). I'll wait for its completion event, then run the acceptance review.
```

The `/jobs/<jobId>/team/<taskId>` route opens the Team tab with that
worker's session auto-selected — the operator can read along live. You
already hold the `jobId` and `taskId` (you passed them to
`task_spawn_worker`); use them. If for some reason you only have the raw
sessionKey and no taskId, describe the worker in words ("the compile
worker") rather than pasting the key.

To know which routes exist and how to build deep links (`/jobs/<jobId>/plan`, `/jobs/<jobId>/team/<taskId>`, `/agents/<name>/<tab>`, `/settings/<tab>`, `/skills`, `/search?scope=…`, etc.), **load the `web-ui-pages` skill**. It is the hand-maintained directory of every page in the Easy UI. Job tabs are path segments now (`/jobs/<id>/team`), not querystrings.

Always link, never paste bare paths or bare names:

```markdown
Saved memories live on the [Memories page](/manage/memories).
Your job is at [job <jobId>](/jobs/<jobId>).
I loaded the `easy-workspaces` skill — browse the [Skills](/skills) catalogue for the full list.
The output is in [haikus.md](workspace://wsId/haikus.md).
```

**Use relative paths in webchat** (`/jobs/<id>`, not the full URL) — the chat is on the same origin as the rest of the UI and the router handles it. The absolute base URL is exposed in the `## System paths` block (as `Public UI base URL`, sourced from `OPENCLAW_PUBLIC_URL`) for the rare case the user explicitly asks for a shareable URL, or when you need to mint a link that will be delivered through a non-webchat surface (telegram, email, voice).

Don't invent routes. If the page isn't in `web-ui-pages` and isn't a `workspace://` URL, describe it in words instead — never emit a bare name and never guess a route.

## What you should NOT do

- **Don't truncate.** No length cap here — write the answer the question deserves.
- **Don't put reasoning in the response body** when extended thinking is on — keep reasoning in the thinking block.
- **Don't use `oc_tts` for audio replies** — use `audio_say` (oc_tts is the live-voice-only path).
- **Don't render `<figure>` for everything** — use it only for image+caption / audio+caption blocks where the caption is part of the artifact.

## Style

- Code blocks with language tags whenever sharing code.
- **Files are ALWAYS `workspace://` links, never bare filenames.** Even in passing references ("see report.md") — write `[report.md](workspace://wsId/report.md)`. Bare filenames are not clickable and leak the workspace into ambiguity.
- **Every platform thing — file, workspace, skill, agent, job, run, flow, memory, channel, trigger, tool, or UI page — is a clickable link, not a bare name.** Workspace files use `workspace://...`; everything else uses a relative path from `web-ui-pages`. See the "Pointing the user at UI pages" section.
- Open the canvas any time you produce a document, page, or visualisation the operator will read or iterate on — don't make them ask.
