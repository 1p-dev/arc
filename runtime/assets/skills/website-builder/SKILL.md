---
name: website-builder
description: "Making any web page the operator will see, however small: a quick HTML page, one-file demo, mock-up or small game in a tab beside the chat, up to a website, landing page or web app. Brings in the design skills (frontend-design, refero-styles, interactive-page) so nothing is hand-written without them, the options page where the operator picks a style (skipped for a closed brief), and how to show it: a single page in a panels file tab with its JavaScript in a separate file (the preview blocks inline scripts), a static site through hosting, or a dev-server project (npm, Vite, hot reload); temporary or permanent hosting and a launch checklist. A selected visual reference is the design constraint, checked against the render before handover. Gathering inspiration alone is webdesign-source-browser."
tags: [layout, sketches, palettes, reference, screenshot]
keywords: ["website", "build website", "web app", "live preview", "demo site", "landing page", "design brief", "style picker", "hosting", "interactive-page"]
metadata:
  {"player-one": {"emoji": "🏗️", "tools": ["panels", "workspace_create", "workspace_write_file", "workspace_edit_file", "exec", "hosting"]}}
disable-model-invocation: true
tier: deferred
---

# Website Builder

Interactive website building with live preview. This skill guides you through scaffolding a web project in a workspace, running a dev server, exposing it to the operator's browser, and iterating on design and functionality with real-time visual feedback.

**This is a conversation-driven skill.** The operator sees the site in a tab beside the chat and asks for changes. You edit files, the preview refreshes, they respond. The loop continues until they are satisfied.

## Pre-flight: load these skills before you start

Website building leans on three other skills hard. Load them now (one `skills_load` with the array) so they're attached before STEP 0:

- **`interactive-page`** — for the options page in STEP 0 (the visual style/layout/sections picker that gathers the brief). Without it you won't know how to wire `hosting` + `__1p.js` + `PlayerOne.reply()`.
- **`refero-styles`** — for pulling real design references (screenshots, fonts, palettes) into the options page. The single most valuable element of the picker is a row of real brand thumbnails the operator can click; refero is how you get them.
- **`frontend-design`** — for the craft (typography, hierarchy, anti-AI-slop) once you write the actual site, and for choices a selected reference leaves open. Loading early means STEP 0's options page itself looks intentional, not generic.

```
skills_load({ skills: ["interactive-page", "refero-styles", "frontend-design"] })
```

Skip this only if you've already loaded them in this session.

## STEP 0 — Start with an interactive options page. Always. (almost)

**Your default first move on any website request is to build an options page.** Not write HTML. Not pick a colour. Not scaffold. Build the picker, host it, hand the operator a URL, wait for their `PlayerOne.reply()` with the structured brief, THEN build.

This is the path 9 times out of 10. Don't think of it as "if the brief is open". Think of it as "unless they've already given me an exact style". Most briefs — even ones that sound clear in chat — are actually missing two or three decisions you'd otherwise have to invent. Imagined choices that diverge from the operator's taste are the #1 cause of "no, redo it from scratch".

### Skip the picker ONLY when

All of these must be true:

- The operator named a **concrete reference** they want copied: a real site, a [[refero-styles]] entry, an attached screenshot, "exactly like Stripe", "like my existing X site".
- They also gave you the **content** to put in it (or it's obvious — a one-pager about a specific topic with no design questions).
- It's small enough that one round of "what do you think" beats a picker.

If you're inventing the style, the layout, the palette, or the sections — you've drifted out of the skip case. Stop, build the picker.

### Triggers that ALWAYS get a picker (do not skip)

- "build me a website" / "make me a demo website" / "build me a quick site"
- "make me a landing page" / "make me a portfolio"
- topic-only briefs: "a site about X", "a page for my Y"
- vibe-only briefs: "something modern", "something fun", "something serious"
- the operator says "you decide" or "surprise me"
- anything where you'd otherwise be guessing the style

### How to build an options page

Use `hosting` + the `interactive-page` skill. The page replaces the chat Q&A with a visual picker: the operator sees styles, layouts, palettes side by side, clicks the ones they want, fills any text fields, hits a submit button. One `PlayerOne.reply("Brief ready", { … })` comes back as a structured brief.

What goes on the page (pick what's relevant — don't overwhelm):

- **Style shortlist** — six mood-board thumbnails, each a clearly different direction (light and dark, editorial and product-led, quiet and loud), so the operator starts from a real spread. Use the `refero-styles` skill to pull real screenshots + fonts + palettes; render each as a clickable card. This is the single most valuable element — let the operator pick a vibe by looking at it. Each card's reply data carries its screenshot URL and source page URL, so the brief names the exact reference that was picked.
- **Layout shortlist** — 3-4 layout sketches (hero+grid, sidebar, single-column long-scroll, full-bleed). Inline SVG works.
- **Colour picker** — a few palettes to choose from, or a free-pick swatch grid.
- **Sections checklist** — what does the site need? Hero, features, pricing, FAQ, contact, blog, gallery, testimonials, footer.
- **Tone questions** — formal/playful, dense/spacious, photo-led/illustration-led.
- **Content prompts** — site name, tagline, hero copy, primary CTA.

Why this works better than asking in chat: the operator can SEE styles side-by-side instead of imagining "minimal vs. bold" from words. One submit returns the whole brief at once. The answer comes back as structured JSON so you build from a clear spec.

### The flow

```
operator: build me a demo website
↓
you:  workspace_create("design-brief")
      workspace_write_file(id, "index.html", <options-page HTML>)
      workspace_write_file(id, "style.css", ...)
      <script src="__1p.js"></script>  // in the HTML, lets the page post back
      hosting({ action: "mount", workspaceId: id })
      panels({ action: "open", kind: "url", title: "Site picker", url: <the URL>, workspaceId: id })
      "I've put a quick picker beside the chat — pick a style and any
       sections you want, then click Build."
↓
operator: clicks through, hits Build → PlayerOne.reply("Brief ready", { ...brief... })
↓
you:  [[e:web-page-reply]] arrives in chat with the structured brief
      hosting({ action: "unmount", id: <options-page id> })
      workspace_create("the-real-site")  // a FRESH workspace — see below
      ...scaffold the actual site from the brief...
      // a reference in the brief → "Building from a selected reference" below
      panels({ action: "close", tabId: <the picker's tab> })
      panels({ action: "open", kind: "file", title: "<site name>", workspaceId: <real-site id>, path: "index.html" })  // its CSS, JS and pictures load with it
      // only when the site needs hosting (see "Hard boundary"): hosting mount, then a url tab on the mount instead
```

**Build the real site in its own workspace, not the picker's.** The picker's tab live-reloads on that workspace's file changes. If you reuse the picker's workspace, the moment you start writing the real site the tab refreshes against the now-unmounted picker mount and shows "file not found", and the operator is left staring at an error until you point the tab somewhere else.

**Always show the real site in a tab.** Unmounting the picker does not change its tab, and a tab keeps its kind, so close the picker's tab and open the real site: a `file` tab on its `index.html`, or, when it needs hosting, a `url` tab on the new mount. Same rule after any later remount.

Skip STEP 0 only when the brief is clearly CLOSED above. "Build me a demo website" is OPEN — the operator didn't tell you what kind. Don't guess.

## Building from a selected reference

A reference the operator selected (a refero style, a gallery pick, an attached screenshot, a site they named) is the design constraint for the build or restyle. The screenshot is the evidence. The style's name, its caption, any mood label you gave it, its DESIGN.md and its tokens are supporting notes: when they disagree with the picture, the picture wins. `frontend-design`'s push for a bold, original direction applies only to the choices the reference leaves open.

The brief carries the exact screenshot URL (or file path) and the source page URL from the pick to the build, and to any agent you delegate to. When the operator changes their pick, the latest confirmed choice replaces the earlier one in the brief, the reference notes and the build; build from one reference unless they asked for a blend.

Run this loop on every build or restyle from a reference, without stopping for approval between steps:

1. **Inspect.** Look at the screenshot itself with the `image` tool (pass the URL or path as given) before writing any site code. Showing a thumbnail, reading a caption or saving tokens is not inspecting it.
2. **Visual brief.** Write a short brief from what you saw: composition and grid, hierarchy, typography (class, scale, weight, case), proportions, spacing and density, palette and where each colour sits, components (nav, buttons, cards, media frames) and the dominant imagery. Save it as `reference-brief.md` in the site's workspace with the two URLs.
3. **Implement.** Adapt the design language to the operator's purpose and content: match the composition, rhythm, type and colour balance, and replace the reference's brand, copy and product with theirs. When the reference shows software (an app window, an editor, a dashboard), keep the role that element plays in the layout and fill it with the operator's own subject, such as their work or photography in the same frame; a fake application built to imitate the screenshot is wrong. For a restyle, first judge whether the existing structure can express the reference's composition; when it cannot, change the markup and layout, not only colours and fonts.
4. **Render.** Screenshot the page in a real browser (`playwright`) at a desktop size comparable to the reference: its width, or 1440 px when unknown.
5. **Compare.** Pass the reference and the render together in one `image` call and check them against the visual brief. A page that loads with no console errors and working links is functionally correct; that says nothing about whether it looks like the reference, and only this comparison does.
6. **Correct.** Fix the major mismatches (composition, hero structure, scale, colour balance, missing components), then render and compare once more. Then check phone width and that the interactions work.
7. **Present.** Report visual fidelity and functional correctness separately: what matches the reference, what deliberately differs and why, and which functional checks passed.

When you could not inspect the reference or complete a meaningful comparison (the image or browser tool failed, the screenshot would not load, it shows only a fragment of the page), say so when you present the site, and do not describe it as matching the reference.

## Permanent or testing? Ask before you host

Before you host anything real, ask the operator one question: **do you want this
hosted permanently, or is this just for testing right now?** It is their call,
not yours to assume, and it decides which path you take.

Showing something in a tab is not hosting. An HTML file with its own CSS, JS and pictures beside it opens in a `panels` `file` tab with no question asked, and "workspace only" still means show it in a tab. Ask this only when you are about to host.

**Testing (temporary).** A throwaway preview while you iterate: a `hosting`
static `mount` or the dev-server workflow below. Tell the operator plainly that
**it is temporary and goes away when the runtime restarts.** When they're happy,
offer to make it permanent.

**Permanent.** The site must survive restarts. Two shapes:

- **Static build** (HTML/CSS/JS, no live server): `hosting` `mount` it, then
  `hosting promote { id }` to mark it permanent (drops the TTL). Static mounts
  serve from the workspace and already survive restart; promote records the
  operator's intent to keep it.
- **A running server** (a Vite preview kept up, an SSR/Node app, anything that
  must stay a process): `hosting host-app { workspaceId, argv | command, port,
  public: true }`. This registers a managed app that **autostarts on every
  gateway/pod restart**, **respawns on crash** (capped so a broken site can't
  crash-loop the box), and gets a **stable public URL** via the runtime hosting API
  (`public: true`). Drive it with `hosting list` (status), `logs`, `stop`,
  `restart`.

`hosting list` is the single maintained list of everything hosted. When a
permanent site misbehaves, that's the `heal-hosting` skill.

### The link is the key: say so when you hand it over

Every hosted address carries an unguessable identifier and nothing else guards
it. Whenever you give the operator a hosted link, static mount or public app
URL, say in one sentence that anyone who has the link can open the page, so they
know to pass it on only to people who should see it. Every `hosting` result that
returns an address carries that sentence in its `notice` field.

### Handling the migration alert

`hosting list` may return a `migration` block. It means the operator has sites
from before permanent hosting existed that **won't come back after a restart**.
Walk them through it: show what's listed, ask which they want kept permanently,
then for each chosen one `hosting promote` (static) or re-launch it with
`hosting host-app` (server). When done (or if they want none kept), call
`hosting ack-migration` so the alert stops. It only ever fires once, and never
on a fresh install.

## Offer a dedicated agent (after STEP 0)

Once you know the brief, decide whether to delegate. Website building is an interactive, long-running task that benefits from a dedicated agent with the right tools and focus.

How to offer:

1. Check available agents via `site_admin list_agents` (or your agent list tool).
2. Look for an agent with a **coder** or **designer** role -- these have the `website-builder` and `frontend-design` skills hinted by default.
3. Suggest the dedicated agent to the operator:

> "I can build this here, but for the best experience -- live preview, hot reload, iterative design -- I'd recommend handing off to **[agent name]**. Want me to do that, or shall I handle it directly?"

4. If the operator says yes, create a job or delegate to the agent. Pass along the **brief you gathered in STEP 0**, not just the original prompt; with a selected reference, that includes its exact screenshot URL, source page URL and visual brief, and tells the agent to load this skill and follow "Building from a selected reference".
5. If the operator says no, or there is no suitable agent, proceed with the workflow below.

**Skip the offer when:**
- The operator has already explicitly asked *you* to do it ("you build it", "do it here")
- The task really is small: an HTML page with its own CSS and JS that needs no dev server
- You are already a dedicated coder/designer agent (you *are* the specialist)

## When to use this skill

- The user says "build me a website", "make a landing page", "create a web app"
- The user wants to iterate on a site visually with live feedback
- The user wants a project that needs a dev server, npm packages or routing
- The user asks to "set up a website project" or "start a new site"

For an HTML page, game or demo with its own CSS and JS and no dev server needed, open the HTML file in a `panels` `file` tab instead. The file tab's preview blocks inline `<script>` blocks and inline handlers such as `onclick="..."`, so a page whose code is inline shows but does nothing when clicked: put the code in a `.js` file beside the page, load it with `<script src="page.js"></script>`, and attach handlers there with `addEventListener`. Styles may stay inline. This skill is for projects that benefit from a real dev server (hot reload, multiple files, npm dependencies, routing).

**Hard boundary:**
- `panels` `file` tab = an HTML file and the CSS, JS and pictures it links beside it. No hosting, no question.
- `hosting` = a static site served from a workspace dir at `/__files__/<guid>/`. Pick this for scripts that fetch or `import` other files at run time, pages that link to each other, browser storage, forms or pop-ups, results posted back into chat (`interactive-page`), or a link to share, or stylesheets that load others (`url()`, `@import`), and it does NOT need npm/HMR. A `file` tab runs the page sandboxed, so those do not work there.
- Full dev server (this skill, sections below) = npm dependencies, framework routing, HMR
- `panels` `url` tab = already-hosted/running site

## Choose your path before scaffolding

| If the site needs… | Use | Why |
|---|---|---|
| An HTML file, alone or with its own CSS, JS and pictures | `panels` `file` tab | Zero infra, one tool call |
| Run-time fetches or imports, links between pages, storage, forms or pop-ups, or a link to share; no npm, no HMR | `hosting` (jump to "Static multi-file via hosting" below) | Real web server, nothing sandboxed |
| npm packages, framework routing, hot reload | Dev-server workflow (sections 1–7 below) | Vite/serve, runtime hosting, full toolchain |
| An already-running URL | `panels` `url` tab | Just show it |

## Static multi-file via hosting

When a site needs a real web server (pages that link to each other, scripts that fetch or import files at run time, storage, forms, or a link to share) but you do NOT need a build step, this is the lightest option. Files live in a workspace; the runtime serves them at a GUID URL on the existing `/__files__/` route (no new ingress).

```
workspace_create("brochure-site")
workspace_write_file(id, "index.html", "...")
workspace_write_file(id, "style.css", "...")
workspace_write_file(id, "logo.svg", "...")
hosting({ action: "mount", workspaceId: id })
# → { url: "/__files__/<guid>/", id: "<guid>" }
panels({ action: "open", kind: "url", title: "Brochure site", url: "/__files__/<guid>/", workspaceId: id })
```

### The one rule: always use relative links

Hosted sites live under a path prefix (`/__files__/<guid>/`), not at the domain root. **Use relative paths in every `href`, `src`, `import`, and `fetch()`** so they resolve under the mount instead of flying past it.

| Write | Not |
|---|---|
| `<link href="style.css">` | `<link href="/style.css">` |
| `<img src="img/logo.svg">` | `<img src="/img/logo.svg">` |
| `<script src="main.js">` | `<script src="/main.js">` |
| `<a href="about.html">` | `<a href="/about.html">` |
| `fetch("data.json")` | `fetch("/data.json")` |

A leading slash means "from the domain root" and skips the GUID — the request goes to `https://<host>/style.css` and 404s. Relative paths (no leading slash) resolve against the current document URL, which is what you want.

This is the only platform-specific footgun. The rest of the HTML/CSS/JS you write is normal.

### Other hosting notes

- `index.html` loads by default; subdirectories with their own `index.html` work the same way (`/__files__/<guid>/blog/` serves `blog/index.html`).
- Edits to workspace files show up on next browser reload — files are read live on each request, no rebuild step.
- Static mounts persist across runtime restart and serve live from the workspace, but treat a plain `mount` as temporary/iterating unless the operator confirms they want it kept, then `hosting promote { id }` it (marks it permanent, drops any TTL). Pass `ttlMinutes` for an auto-expiring preview, or `hosting({ action: "unmount", id })` when done.
- The GUID IS the access token — only hand the URL to the operator; do not paste it into shared logs.
- JS runs unsandboxed: storage, forms, pop-ups, run-time fetches and module imports all work, unlike in a `file` tab.

### Want the page to send results back to your chat?

The mount also exposes an interactive-page wiring: include `<script src="__1p.js"></script>` and the page gets `window.PlayerOne.message(text, data)` / `PlayerOne.reply(text, data)` to post into your chat session. Use it for choice pages, custom forms, pickers, drop zones — anything where the operator interacts and you need the result. Full pattern lives in the **`interactive-page`** skill; load it when you want that behaviour.

Continue below only if the operator needs npm/HMR/framework routing.

## Dev-server workflow (npm / HMR / frameworks)

**This path is temporary.** A dev server you start here (background process or
direct hosting API allocation) dies on the next runtime restart and is not tracked in the hosted
list. It's right for *testing* and iteration. If the operator wants this kept,
host it permanently with `hosting host-app` instead (see "Permanent or
testing?" above), which autostarts it, respawns it, and gives it a stable URL.

### 1. Set up the workspace

```
workspace_list                              # find existing workspaces
workspace_create("my-website")              # or reuse an existing one
```

Use the operator's agent workspace for throwaway experiments. Create a named workspace for real projects.

### 2. Scaffold the project

Choose the right scaffolding based on what the user wants:

| User wants | Scaffold with | Why |
|---|---|---|
| Simple static site, landing page | Plain HTML + CSS + JS (no build tool) | Zero dependencies, instant start |
| Interactive app, React/Vue/Svelte | `npm create vite@latest . -- --template react` (or vue, svelte) | Fast HMR, modern toolchain |
| Multi-page static site | Vite with vanilla template | File-based, simple |
| Complex app with routing | Framework template (Next.js, Nuxt, SvelteKit) | Full framework support |

Write the initial files to the workspace:

```
workspace_write_file(id, "index.html", content)
workspace_write_file(id, "style.css", content)
workspace_write_file(id, "main.js", content)
```

For npm projects, write `package.json` first, then run `npm install` via bash using the workspace's `localPath`.

### 3. Prepare the dev server

Choose the argv and port, but do not start a second background process. `hosting host-app` launches and supervises it in the next step. For example, use `["npx", "vite", "--host", "0.0.0.0", "--port", "5173"]`, or `["npx", "-y", "serve", "-l", "5173", "-s", "."]` for plain HTML.

### 4. Expose to the operator's browser

The dev server runs on the runtime host. The operator's browser reaches it through the trusted hosting tool.

#### Option A: Trusted runtime hosting (preferred)

Never call the runtime's internal hosting API or look for its credential. Register the server with `hosting` so the trusted tool performs the binding server-side:

```text
hosting({
  action: "host-app",
  workspaceId: "<workspace-id>",
  argv: ["npx", "-y", "vite", "--host", "0.0.0.0", "--port", "5173"],
  port: 5173,
  public: true
})
```

Show the returned public URL in a `panels` `url` tab. `host-app` is durable until removed; for a testing-only server, call `hosting unmount` when the session is finished.

#### Option B: Disposable static build

If a public app binding is unavailable and hot reload is not essential, build the site and mount its output directory with `hosting mount` plus `ttlMinutes`. Do not expose a raw host port or call the internal compatibility API; report a missing public binding to the operator.

### 5. Show it in a tab

```
panels({ action: "open", kind: "url", title: "Bakery site", url: "https://bakery.example.com" })
```

This opens the site in a tab beside the chat. They see the live site right next to the conversation.

### 6. Iterate

The operator sees the site and asks for changes. The loop:

1. Operator says "make the header bigger" or "add a contact form"
2. You edit the file(s) via `workspace_write_file` or bash
3. Vite hot-reloads automatically (or the operator refreshes)
4. The tab shows the updated site
5. Repeat

**Tips for smooth iteration:**
- For Vite projects, HMR handles most changes automatically -- no page reload needed
- For `npx serve`, the tab needs a reload: `panels` `update` with `reload: true`, or the operator uses the tab's refresh button
- Make targeted edits. Do not rewrite entire files for small changes -- edit the specific section
- If the operator cannot see changes, check the dev server is still running
- Show progress: after a batch of changes, confirm what you changed and ask for feedback

### 7. Tear down (when done)

Before the operator calls the site finished, go through the **launch checklist** below with them.

When the session is over or the user is satisfied:

```bash
# Remove the managed test registration and stop its process
hosting({ action: "unmount", id: "<host-site-id>" })
```

The workspace files persist. The user can pick up the project later.

## Launch checklist: before the site is called ready

When the operator says the site is done, do not just agree. Check every item below yourself first, fix what you can, then show the operator the list with each item marked done or needing them. The site is ready for the public only when every line is ticked.

**Search and sharing**

- [ ] Every page has its own `<title>` (about 50 to 60 characters) and `<meta name="description">` (about 150 to 160), written for that page, not copied across.
- [ ] One `<h1>` per page, and headings in order.
- [ ] Open Graph tags on every page: `og:title`, `og:description`, `og:image`, `og:url`, `og:type`, plus `<meta name="twitter:card" content="summary_large_image">`.
- [ ] The `og:image` is 1200 x 630 pixels, under 300 KB, and an absolute `https://` URL on the final domain.
- [ ] `<link rel="canonical">` points at the page's address on the final domain.
- [ ] `<html lang="...">` is set.
- [ ] Favicon and an `apple-touch-icon` (180 x 180) are in place.
- [ ] `robots.txt` allows crawling and names the sitemap; `sitemap.xml` lists the final-domain URLs.

**Images**

- [ ] No image is bigger than it is shown. Nothing wider than twice its displayed width; a hero no wider than about 2000 px, other images about 1600 px at most.
- [ ] Compressed: WebP or AVIF where possible. Most images under 200 KB, the hero under 500 KB.
- [ ] Every `<img>` has `width` and `height`, so the page does not jump as it loads.
- [ ] Meaningful images have real `alt` text; decorative ones have `alt=""`.
- [ ] Images below the first screen use `loading="lazy"`. The hero does not.

**Content**

- [ ] No lorem ipsum, placeholder names ("Your Company"), sample phone numbers or leftover TODOs.
- [ ] Contact details, prices and dates are correct, and the spelling is checked.
- [ ] Every link goes somewhere real: no `#`, no `localhost`, no preview or `/__files__/` links.
- [ ] A privacy page, and a cookie notice if the site uses analytics or collects anything.

**Works for everyone**

- [ ] Checked at phone width (375 px) and on desktop, with no sideways scrolling.
- [ ] Every form submits, and the message actually arrives where it should.
- [ ] There is a proper 404 page.
- [ ] Mobile PageSpeed (Lighthouse) performance is 80 or better.

**Going live**

- [ ] The customer's own domain is connected, the site loads there over HTTPS with no mixed-content warnings, and everything above was checked on that address.
- [ ] Analytics is installed, if the customer wants it.

Search engines index the site on the customer's **own domain**. A temporary address the install allocates may be kept out of search: when its responses carry `X-Robots-Tag: noindex`, a site with no custom domain will not appear in Google however good its tags are. Say so if the operator expects search traffic and has not connected a domain yet.

## Design quality

When building the frontend, also load the `frontend-design` skill for the craft and for the direction when nobody chose one. A selected reference sets the direction instead ("Building from a selected reference" above).

### Write the copy in the operator's voice

The site's headlines, body, CTAs and form labels are prose the operator will publish — and so is the picker copy in STEP 0. Before writing any of it, `skills_search` for a writing-style skill (e.g. `british-writing-style` / `american-writing-style`) and load it if present.

### Finding design references

**Default starting point: the `refero-styles` skill.** Refero Styles (https://styles.refero.design) is a curated gallery of brand design styles — each one ships with a colour palette, font stack, DESIGN.md, prompt blurb, and hero screenshot. Browse mode shows the operator a stacked figure-caption shortlist they can pick from in one turn; apply mode saves the chosen style's screenshot and page URLs, `tokens.css` and `DESIGN.md` under `.refero/<brand>/`, and the build then follows "Building from a selected reference". Use it for **any** brief that mentions a style, brand, vibe, or visual direction — or, when the brief is open, lead with "want me to show you some refero styles to pick from?" before writing code.

If Refero Styles doesn't fit the brief (e.g. the operator wants regional taste, motion-heavy references, template starting points, or to compare full landing-page layouts), load the `webdesign-source-browser` skill. It curates approved inspiration galleries, template libraries, and motion-first sources with consistent metadata (region, access, preview handling) so you can shortlist 3-5 strong references quickly.

## Single-file vs multi-file decision

| Scenario | Approach |
|---|---|
| Quick demo or game, one page with its own CSS and JS, no dependencies | `workspace_write_file` + a `panels` `file` tab on `index.html` |
| npm packages, framework routing, HMR | This skill (full dev server workflow) |
| Existing running project the user wants to preview | a `panels` `url` tab on the running server URL |

### `file` tabs and the files beside an HTML page

A `file` tab loads the stylesheets, scripts, pictures and media an HTML file links relatively (`href="styles.css"`, `src="script.js"`, `src="logo.png"`), and redraws when any of them changes. The page runs sandboxed: no localStorage or cookies, no alert or confirm, no form posts or pop-ups, and no module `import`s, run-time fetches, links to other pages or files a stylesheet loads itself (`url()`, `@import`). Wrap storage in try/catch so the page still starts, or host the folder when it needs any of those.

Do not use absolute production URLs (`https://example.com/styles.css`) as a workaround — it leaks the prod domain into the workspace source.

## Troubleshooting

**The tab shows nothing:**
- Check the dev server is running (`ps aux | grep vite` or `grep serve`)
- Check the URL is reachable from the operator's browser (not just localhost)
- Check the port matches what you started

**Hot reload not working:**
- Vite HMR requires WebSocket access. If behind a reverse proxy, ensure WS upgrade is allowed
- For `npx serve`, there is no HMR -- the operator must refresh manually

**Runtime hosting returns an error:**
- Check `hosting list` and `hosting logs`
- Check the port is not already bound to another site
- Do not call the internal compatibility API; report a missing public URL binding to the operator

**npm install fails:**
- Check network access from the runtime host
- Use `--prefer-offline` if packages are cached
- For air-gapped environments, use plain HTML (no npm)
