---
name: interactive-page
tags: [interactive, page, html, form, picker, preview, ui, drawing, upload, drag-drop, choice, widget, css]
description: "Building a small interactive HTML page the operator opens in a tab beside the chat, which posts their input back into this session: a choice page of cards, an elaborate custom form, a color, font, layout or image picker, sliders, drag-to-reorder, a drawing canvas or crop tool, a file or image drop zone. Applies when chat text or a form card cannot carry the interaction; not a multi-user app with server logic. A purely informational page needs only a panels file tab."
keywords: ["interactive page", "choice page", "custom UI", "form", "picker", "html ui", "page callback", "hosted page", "PlayerOne.message", "PlayerOne.reply"]
metadata:
  {"player-one": {"emoji": "🪟"}}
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
- The page is purely informational (no interaction back to you): open its HTML file in a `panels` file tab (its own CSS, JS and pictures load), and use `hosting({ interactive: false })` only when it fetches or imports files at run time, links between pages, needs storage or forms, or needs a link to share.
- You need multi-user state or persistent server logic — that's a real app, not this.

## The contract

You write HTML/CSS/JS into a workspace dir. You mount it with `hosting`. The mount exposes:

- `GET  /__files__/<guid>/<file>` — every file the agent wrote, served live (edit a file, browser reload, change visible).
- `GET  /__files__/<guid>/__1p.js` — generated JS shim. Token baked in at serve time.
- `POST /__files__/<guid>/__post__` — receives `PlayerOne.*` calls, injects into your session.

The page includes the shim and calls back.

### Page-side API (`window.PlayerOne`)

```js
PlayerOne.message(text, data?)  // free-form: lands as a normal user turn in your chat
PlayerOne.reply(text, data?)    // structured: lands wrapped in [[e:web-page-reply mount=<id>]]
PlayerOne.post({ kind, text, data })  // raw form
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
  <script src="__1p.js"></script>
  <script src="main.js"></script>
</body></html>`)
workspace_write_file(id, "style.css", "...")
workspace_write_file(id, "main.js", `
document.querySelectorAll("button[data-color]").forEach(btn => {
  btn.addEventListener("click", () => {
    PlayerOne.reply("Picked " + btn.dataset.color, { hex: btn.dataset.color });
  });
});
`)
hosting({ action: "mount", workspaceId: id })
// → { url: "/__files__/<guid>/", interactive: true }
panels({ action: "open", kind: "url", title: "Colour picker", url: "/__files__/<guid>/", workspaceId: id })
```

Passing `workspaceId` makes the tab **live-reload**: when you edit the page, or a stylesheet, script or picture it links, the tab refreshes so the operator sees your changes without clicking anything. After a change to anything else it loads (data it fetches, a module it imports), reload the tab with `panels` action `update` and `reload: true`. Always pass it for hosting mounts. The tab survives a reload of the operator's page, and the `panels` skill has the rest (titles, reusing the tab for the next page, closing it once answered).

### Say the link is private

However the operator gets the address, tell them in one sentence that anyone who
has the link can open the page. The GUID in it is the only thing guarding the
mount, so they need to know that before they forward it to anyone. The `hosting`
result carries the sentence in its `notice` field.

## What lands in your chat

`PlayerOne.message("text", { foo: 1 })` →

```
text

[data from page]
```json
{ "foo": 1 }
```
```

`PlayerOne.reply("Picked #FF6B6B", { hex: "#FF6B6B" })` →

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
panels({ action: "close", tabId: "<the page's tab>" })
```

Close the page's tab with the mount, or reuse it (`panels` `update` with the next address) when the next thing you show replaces it.

## Always-relative links

The page lives under `/__files__/<guid>/`, not at the domain root. **All `href`, `src`, `import`, `fetch()` paths must be relative** (no leading slash). `<script src="__1p.js">` works; `<script src="/__1p.js">` 404s. Same rule for every CSS, image, and JS file you write.

## Security model

You don't need to design this — it's enforced by the route:

- **GUID gate.** The mount URL contains a 128-bit unguessable token. Don't paste the URL into shared logs.
- **Post-token.** A separate secret is baked into `__1p.js` at serve time. The post route requires `X-Player-One-Post-Token` to match. The page never has to manage it.
- **Session pinning.** The post lands in *your* session — the one that called `hosting`. No other session can be reached from this mount, even if the URL leaks.
- **The page's own origin only.** The post route takes a post only from the page itself: on the install's content address, its own origin; on an install without one, the sandboxed page's opaque origin, which the shim handles. A page on another domain is refused, and any sandboxed page still needs this mount's post token, which only its shim carries.
- **Never the operator's origin.** The page is served from an address of its own, or sandboxed, so its script never shares storage with the operator's UI.

What this does NOT cover: anyone with the URL can fetch the page (it's the operator's responsibility to keep the link private), and the agent who created the mount owns the trust (you can write any JS into it). Don't host pages built from untrusted user content without sanitisation.

## Limits

- 256 KB max JSON body per post (text + data). For larger payloads, the page should `workspace_write_file` via a separate mechanism, then `PlayerOne.reply` a pointer.
- Multipart/file-upload POSTs are not supported on this endpoint. Encode small files as base64 in `data`, or use a separate upload path.
- The mount is persistent across runtime restart. The post-token lives in `<stateDir>/site-mounts.json`.

## Common shapes

| The user does… | Page calls… | You handle… |
|---|---|---|
| Picks one of N options | `PlayerOne.reply(label, { choice: key })` | Read `[[e:web-page-reply]]` marker + JSON, branch on `choice` |
| Fills a form and submits | `PlayerOne.reply("Submitted", values)` | Treat `values` as the answer to your earlier ask |
| Pastes/uploads a file | `PlayerOne.message("Added file", { name, base64 })` | Decode and process in workspace |
| Triggers a side action | `PlayerOne.message("Clicked export")` | React in your next turn |
| Drags items into order | `PlayerOne.reply("Reordered", { order: [...] })` | Persist the new order |
