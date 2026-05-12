---
name: website-builder
description: "Interactively build websites with live preview. Scaffolds projects, starts dev servers, exposes via sidecar or self-hosting, shows in preview pane. Use when user wants to build, design, or iterate on a website or web app with real-time visual feedback."
keywords: ["website", "build website", "web app", "live preview", "vite", "dev server", "interactive", "iterate"]
metadata:
  {"openclaw": {"emoji": "🏗️"}}
disable-model-invocation: true
tier: deferred
---

# Website Builder

Interactive website building with live preview. This skill guides you through scaffolding a web project in a workspace, running a dev server, exposing it to the operator's browser, and iterating on design and functionality with real-time visual feedback.

**This is a conversation-driven skill.** The operator sees the site in the preview pane and asks for changes. You edit files, the preview refreshes, they respond. The loop continues until they are satisfied.

## Before you start: offer a dedicated agent

Website building is an interactive, long-running task that benefits from a dedicated agent with the right tools and focus. **Before doing any work yourself, ask the operator if they would like to use a dedicated agent.**

How to offer:

1. Check available agents via `site_admin list_agents` (or your agent list tool).
2. Look for an agent with a **coder** or **designer** role -- these have the `website-builder` and `frontend-design` skills hinted by default.
3. Suggest the dedicated agent to the operator:

> "I can build this website for you right here, but for the best experience -- live preview, hot reload, iterative design -- I'd recommend switching to **[agent name]** who is set up for interactive website building. Want me to hand this off, or shall I handle it directly?"

4. If the operator says yes, create a job or delegate to the agent. Pass along the full brief (what kind of site, any design preferences, content requirements).
5. If the operator says no, or there is no suitable agent, proceed with the workflow below.

**Skip the offer when:**
- The operator has already explicitly asked *you* to do it ("you build it", "do it here")
- The task is trivial (single page, quick edit to an existing site)
- You are already a dedicated coder/designer agent (you *are* the specialist)

## When to use this skill

- The user says "build me a website", "make a landing page", "create a web app"
- The user wants to iterate on a site visually with live feedback
- The user wants a multi-file web project (not a single HTML artifact)
- The user asks to "set up a website project" or "start a new site"

For single-file HTML artifacts (one-shot, no dev server needed), use `workspace_preview` with `mode="wide"` instead. This skill is for projects that benefit from a real dev server (hot reload, multiple files, npm dependencies, routing).

**Hard boundary:**
- `workspace_preview` = single self-contained file only
- `preview_url` = already-hosted/running site
- If a page uses sibling assets, framework routing, or HMR, do not try to fake it with `workspace_preview`

## Workflow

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

### 3. Start the dev server

Get the workspace path and start a server:

```bash
cd /path/to/workspace && npx vite --host 0.0.0.0 --port 5173 &
```

For plain HTML (no npm):

```bash
cd /path/to/workspace && npx -y serve -l 5173 -s . &
```

**Important:**
- Always bind to `0.0.0.0` so it is reachable from outside localhost
- Pick a port that is unlikely to collide (5173, 5174, 5175, etc.)
- Run in the background (`&`) so you keep control of the conversation
- Note the port -- you need it for the next step

### 4. Expose to the operator's browser

The dev server runs on the gateway host. The operator's browser needs to reach it. Two approaches, in order of preference:

#### Option A: Sidecar hosting (preferred)

If `SIDECAR_URL` and `SIDECAR_INTERNAL_SECRET` are set in the environment:

```bash
curl -X POST $SIDECAR_URL/internal/sites \
  -H "X-Internal-Secret: $SIDECAR_INTERNAL_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"port": 5173}'
```

This returns a public URL like `https://abc123.d656aa3d.openclaw.app`. Use that URL with `preview_url`.

#### Option B: Gateway-relative URL

If the gateway is already exposed on a public domain with HTTPS (e.g. `host.example.com`), and you can configure a reverse proxy, use the gateway's domain. But this is rare for dev previews.

#### Option C: Direct access (fallback)

If no sidecar is available, the dev server is only reachable if the operator's browser can reach the gateway host directly. Use the gateway's hostname/IP with the dev server port:

```bash
# Check what the gateway's public URL is
echo $PUBLIC_URL
```

Then construct the preview URL: `http://<gateway-host>:5173`

**Security note:** For direct access without TLS, add a random path prefix as a basic guard:

```bash
# Generate a security token
TOKEN=$(openssl rand -hex 16)
# Use npx serve with a rewrite or vite with base path
cd /path/to/workspace && npx -y serve -l 5173 -s . &
```

The token-in-URL approach provides minimal protection. For production, always use sidecar with proper TLS.

### 5. Show in preview pane

```
preview_url("https://abc123.d656aa3d.openclaw.app")
```

This opens the site in the operator's wide preview pane (iframe). They see the live site right next to the chat.

### 6. Iterate

The operator sees the site and asks for changes. The loop:

1. Operator says "make the header bigger" or "add a contact form"
2. You edit the file(s) via `workspace_write_file` or bash
3. Vite hot-reloads automatically (or the operator refreshes)
4. The preview pane shows the updated site
5. Repeat

**Tips for smooth iteration:**
- For Vite projects, HMR handles most changes automatically -- no page reload needed
- For `npx serve`, the operator may need to refresh the iframe (the preview pane has a refresh button)
- Make targeted edits. Do not rewrite entire files for small changes -- edit the specific section
- If the operator cannot see changes, check the dev server is still running
- Show progress: after a batch of changes, confirm what you changed and ask for feedback

### 7. Tear down (when done)

When the session is over or the user is satisfied:

```bash
# Stop the dev server
kill %1    # or find the PID and kill it

# If using sidecar, stop the site
curl -X POST $SIDECAR_URL/internal/sites/5173/stop \
  -H "X-Internal-Secret: $SIDECAR_INTERNAL_SECRET"
```

The workspace files persist. The user can pick up the project later.

## Design quality

When building the frontend, also load the `frontend-design` skill. It provides aesthetic guidelines that prevent generic AI-looking output. Key principles:

- **Function first** -- get interactions and behaviour working before polishing visuals
- **Bold aesthetic direction** -- commit to a specific look, do not default to generic
- **Typography matters** -- distinctive fonts, not system defaults
- **No AI slop** -- avoid the purple-gradient-on-white, Inter font, cookie-cutter look

### Finding design references

**Default starting point: the `refero-styles` skill.** Refero Styles (https://styles.refero.design) is a curated gallery of brand design styles — each one ships with a colour palette, font stack, DESIGN.md, prompt blurb, and hero screenshot. Browse mode shows the operator a stacked figure-caption shortlist they can pick from in one turn; apply mode wires the chosen style's `tokens.css` + `DESIGN.md` into `.refero/<brand>/` so the build is anchored to a specific aesthetic from line one. Use it for **any** brief that mentions a style, brand, vibe, or visual direction — or, when the brief is open, lead with "want me to show you some refero styles to pick from?" before writing code.

If Refero Styles doesn't fit the brief (e.g. the operator wants regional taste, motion-heavy references, template starting points, or to compare full landing-page layouts), load the `webdesign-source-browser` skill. It curates approved inspiration galleries, template libraries, and motion-first sources with consistent metadata (region, access, preview handling) so you can shortlist 3-5 strong references quickly.

## Single-file vs multi-file decision

| Scenario | Approach |
|---|---|
| Quick demo, single self-contained page, no dependencies | `workspace_write_file` + `workspace_preview(id, "index.html", "wide")` |
| Multi-page site, npm packages, routing, sibling assets, HMR | This skill (full dev server workflow) |
| Existing running project the user wants to preview | `preview_url` with the running server URL |

### Known limitation: `workspace_preview` and sibling assets

`workspace_preview` serves HTML through a single-file preview path, so **relative references to sibling files (`href="styles.css"`, `src="script.js"`, `src="logo.png"`) fail to load** — they 404 inside the preview iframe. The HTML renders unstyled.

Until the fix lands, pick one:

- **Inline everything** into the single HTML file (`<style>` and `<script>` blocks) — fine for quick demos, not for real pages.
- **Use the full dev-server workflow above** (Vite or `npx serve`) — relative assets resolve correctly because the dev server is a real web server.

Do not use absolute production URLs (`https://example.com/styles.css`) as a workaround — it leaks the prod domain into the workspace source.

## Troubleshooting

**Preview pane shows nothing:**
- Check the dev server is running (`ps aux | grep vite` or `grep serve`)
- Check the URL is reachable from the operator's browser (not just localhost)
- Check the port matches what you started

**Hot reload not working:**
- Vite HMR requires WebSocket access. If behind a reverse proxy, ensure WS upgrade is allowed
- For `npx serve`, there is no HMR -- the operator must refresh manually

**Sidecar returns an error:**
- Check `$SIDECAR_URL` and `$SIDECAR_INTERNAL_SECRET` are set
- Check the port is not already bound to another site
- Fall back to direct access

**npm install fails:**
- Check network access from the gateway host
- Use `--prefer-offline` if packages are cached
- For air-gapped environments, use plain HTML (no npm)
