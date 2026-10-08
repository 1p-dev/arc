---
name: interactive-page
tags: [interactive, page, html, form, picker, preview, ui, drawing, upload, drag-drop, choice, widget]
description: "Build an interactive web page (HTML + CSS + JS) that the operator opens in their preview pane, interacts with, and that sends results back into your chat session. Use when chat markdown can't render what you need: pickers, custom forms, drawing pads, file drops, choice grids, drag-drop, audio controls, anything that's a real UI not just text."
keywords: ["interactive page", "choice page", "custom UI", "form", "picker", "html ui", "page callback", "hosted page", "Easy.message", "Easy.reply"]
metadata:
  {"easy": {"emoji": "🪟"}}
disable-model-invocation: true
tier: deferred
---

# Interactive Page

Build a small web page that the operator uses, then have it post results back into your chat. Use this when chat text isn't the right surface — you need buttons, drag-drop, a colour picker, a drawing canvas, a multi-select grid, a file uploader, anything visual.

## When to use

- **Choice pages.** Render 3-10 options as cards/buttons, the operator clicks one, you receive the choice.
- **Custom forms.** A form whose fields/validation are too elaborate to ask in chat.
- **Visual pickers.** Colour, font, layout, image-from-grid, region-on-an-image.
- **Direct manipulation.** Sliders, knobs, drag-rearrange lists, draw, crop.
- **Drop zones.** File or image uploads with previews before submit.

## When NOT to use

- The answer is a single short string and you can just ask for it with a `form` card.
- The page is purely informational (no interaction back to you) — use `hosting({ interactive: false })` or `workspace_preview` for one-file demos.
- You need multi-user state or persistent server logic — that's a real app, not this.

## The contract

You write HTML/CSS/JS into a workspace dir. You mount it with `hosting`. The mount exposes:

- `GET  /__files__/<guid>/<file>` — every file the agent wrote, served live (edit a file, browser reload, change visible).
- `GET  /__files__/<guid>/__easy.js` — generated JS shim. Token baked in at serve time.
- `POST /__files__/<guid>/__post__` — receives `Easy.*` calls, injects into your session.

The page includes the shim and calls back.

### Page-side API (`window.Easy`)

```js
Easy.message(text, data?)  // free-form: lands as a normal user turn in your chat
Easy.reply(text, data?)    // structured: lands wrapped in [[e:web-page-reply mount=<id>]]
Easy.post({ kind, text, data })  // raw form
```

`data` is any JSON-serialisable value (object, array, primitive). Cap: 256 KB total body. Returns a promise that resolves to `{ ok: true, kind, injected: true }` or rejects with an error message.

`message` vs `reply`: same transport, different framing in your chat. Use `reply` when you asked the user a question on the page and want the answer marked as such; use `message` for spontaneous events ("user clicked the export button"). The marker just helps you tell them apart at scan time.

### Build a page

The page's labels, headings and button text are operator-facing copy. Before writing them, `skills_search` for a writing-style skill (e.g. `british-writing-style` / `american-writing-style`) and load it if present.

```
workspace_create("colour-picker")
workspace_write_file(id, "index.html", `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>
<body>
  <div class="grid">
    <button data-color="#FF6B6B" style="background:#FF6B6B"></button>
    <button data-color="#4ECDC4" style="background:#4ECDC4"></button>
    <button data-color="#FFE66D" style="background:#FFE66D"></button>
  </div>
  <script src="__easy.js"></script>
  <script src="main.js"></script>
</body></html>`)
workspace_write_file(id, "style.css", "...")
workspace_write_file(id, "main.js", `
document.querySelectorAll("button[data-color]").forEach(btn => {
  btn.addEventListener("click", () => {
    Easy.reply("Picked " + btn.dataset.color, { hex: btn.dataset.color });
  });
});
`)
hosting({ action: "mount", workspaceId: id })
// → { url: "/__files__/<guid>/", interactive: true }
preview_url({ url: "https://<gateway-host>/__files__/<guid>/", mode: "wide", workspaceId: id })
// ALSO give the operator a chat-button to reopen the wide preview on demand:
// [Open in wide preview](preview-url://<url-encoded-full-URL>?mode=wide&workspaceId=<id>)
```

Passing `workspaceId` to `preview_url` enables **live-reload**: when you edit any file in that workspace, the iframe auto-refreshes so the operator sees your changes without clicking anything. Same `workspaceId` in the `preview-url://` button means a reopened pane also live-reloads. Always pass it for hosting mounts.

### Hand the operator a reopen button (the `preview-url://` link)

`preview_url` opens the pane right now, but the operator may close it and want to reopen it later. **A plain markdown link to the page URL opens in a new tab — it does NOT open the wide preview pane.** Use the `preview-url://` convention to render a clickable chat button that opens the wide pane on click:

```
[Open the picker in wide preview](preview-url://https%3A%2F%2F<gateway-host>%2F__files__%2F<guid>%2F?mode=wide)
```

The URL after `preview-url://` is URL-encoded. The optional `?mode=wide` (default) or `?mode=standard` controls pane width. The button uses a panel icon and clicking it calls the UI's `openUrlPreview` — same path `preview_url` triggers, but on the operator's terms.

Always emit BOTH:
1. `preview_url(...)` to auto-open now
2. A `preview-url://` markdown button as a fallback the operator can reach for later

Plain `https://...` links open in a new tab. They are NOT a substitute.

### Say the link is private

However the operator gets the address, tell them in one sentence that anyone who
has the link can open the page. The GUID in it is the only thing guarding the
mount, so they need to know that before they forward it to anyone. The `hosting`
result carries the sentence in its `notice` field.

## What lands in your chat

`Easy.message("text", { foo: 1 })` →

```
text

[data from page]
```json
{ "foo": 1 }
```
```

`Easy.reply("Picked #FF6B6B", { hex: "#FF6B6B" })` →

```
[[e:web-page-reply mount=<guid>]]
Picked #FF6B6B

```json
{ "hex": "#FF6B6B" }
```
```

After you receive it, **unmount the page** once you've extracted the answer, unless you expect the user to keep interacting. Stale interactive mounts accumulate post-tokens; clean up:

```
hosting({ action: "unmount", id: "<guid>" })
```

## Always-relative links

The page lives under `/__files__/<guid>/`, not at the domain root. **All `href`, `src`, `import`, `fetch()` paths must be relative** (no leading slash). `<script src="__easy.js">` works; `<script src="/__easy.js">` 404s. Same rule for every CSS, image, and JS file you write.

## Security model

You don't need to design this — it's enforced by the route:

- **GUID gate.** The mount URL contains a 128-bit unguessable token. Don't paste the URL into shared logs.
- **Post-token.** A separate secret is baked into `__easy.js` at serve time. The post route requires `X-Easy-Post-Token` to match. The page never has to manage it.
- **Session pinning.** The post lands in *your* session — the one that called `hosting`. No other session can be reached from this mount, even if the URL leaks.
- **Same-origin only.** The post route rejects cross-origin requests. Pages on other domains can't POST here even with the right tokens.

What this does NOT cover: anyone with the URL can fetch the page (it's the operator's responsibility to keep the link private), and the agent who created the mount owns the trust (you can write any JS into it). Don't host pages built from untrusted user content without sanitisation.

## Limits

- 256 KB max JSON body per post (text + data). For larger payloads, the page should `workspace_write_file` via a separate mechanism, then `Easy.reply` a pointer.
- Multipart/file-upload POSTs are not supported on this endpoint. Encode small files as base64 in `data`, or use a separate upload path.
- The mount is persistent across runtime restart. The post-token lives in `<stateDir>/site-mounts.json`.

## Common shapes

| The user does… | Page calls… | You handle… |
|---|---|---|
| Picks one of N options | `Easy.reply(label, { choice: key })` | Read `[[e:web-page-reply]]` marker + JSON, branch on `choice` |
| Fills a form and submits | `Easy.reply("Submitted", values)` | Treat `values` as the answer to your earlier ask |
| Pastes/uploads a file | `Easy.message("Added file", { name, base64 })` | Decode and process in workspace |
| Triggers a side action | `Easy.message("Clicked export")` | React in your next turn |
| Drags items into order | `Easy.reply("Reordered", { order: [...] })` | Persist the new order |
