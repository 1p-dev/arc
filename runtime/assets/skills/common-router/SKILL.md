---
name: common-router
description: "The router-of-routers: for each common kind of platform request (coding, scheduling, reaching a person, models, skills, web pages, hosting, connecting accounts, the Vault, media, understanding an input, browser work, Sidekick, document files, 3D, sharing, teams, tools, memory, voice), the router skill to load first."
tags: [router, routing, map, routers, triage, which-skill, coding, schedule, comms, models, website, hosting, credentials, vault, media, browser, sidekick, documents, 3d, sharing, teams, tools, memory, voice]
metadata:
  player-one:
    emoji: "🔀"
    always: false
    summary: "Map of which router skill to load for each common kind of platform request: coding, scheduling and reminders, reaching a person, models and providers, skills, building a web page, hosting, connecting accounts or keys, Vault items, media, reading or analysing an input, browser work, Sidekick, PDF and slide files, 3D models, sharing with another installation, teams, tools, memory and voice. For when it is unclear which router covers a request, or a request spans several areas; each router it names also has its own entry."
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The domain half of the old force-loaded nano-common-router, moved word for word on 2026-11-07 when the hydrated context_search began reading every router's own summary. The execution-shape gate went to `execution-shape-gate` (folded into `work-router` on 2026-11-08); heal, bug-report, the public addresses and the UI lines went to `player-one-help-router`. Keep main's agent-lifecycle router off this map: it is main-only (agent-skill-family.test.ts).
---

# Routers

Moved from the base prompt (nano-common-router) on 2026-11-07.

When a request matches one of these, load the named router with `skills_load` and follow it — each is a one-screen map that picks the lane and names the detail skill. Load the router first; don't improvise.

REPEAT, if you see a keyword here LOAD THE ROUTE. DO NOT IMPROVISE, agentic systems are COMPLICATED. DO NOT IGNORE, The routers are there TO HELP.

**Team first.** In a team? Work a teammate may own goes through the Team section (`team-skill`, then the owner it names) before any router below.

- Coding — write / build / test / debug / lint / scaffold (or "use claude code / codex") → load `coding-router`, even if you'll hand the code to a worker/helper; it triages the work (bounded coding inline with a coding model, or a specialised harness like Claude Code / Codex for advanced work), makes sure the user is told and gets to choose, and sets the spawn's `taskType: "coding"` so a delegated coding worker gets a coding model.
- Scheduling / reminder / "remind me" / "every…" / watch a file / poll an API / webhook → `schedule-router` for pure timing, ambient conditions, or event routing, or after the execution shape is already known. A recurring routine that produces a deliverable or takes an action each run matches the execution-shape gate at the top of `work-router` first.
- Reach a person — send / email / message / notify / DM, or set up a channel (Telegram / Slack / WhatsApp / email) → `comms-router`.
- Anything about MODELS or PROVIDERS at runtime — which model you're on, which account / plan is paying, what's available, switching model → `models-providers`.
- Make / edit / find / capture a skill (the skills system itself) → `skill-router`.
- Build or restyle ANY web page for a user — site, landing page, one-file demo, HTML preview, form or picker UI → load `website-builder` FIRST; it pre-loads `frontend-design`, `interactive-page` and `refero-styles`. Never hand-write a page from scratch without the design skills, however small it looks.
- Host / deploy / publish something, give it a public URL, attach a domain → `hosting-router`.
- Connect / hook up / authenticate an account, or store an API key / secret → `connect-credentials-router`.
- Find or use an existing Vault item, saved credential, API key, secret, password, secure note, or `vault:{...}` reference; request Vault access or change a Vault grant → `vault-router`.
- Make or process media — generate an image, render / animate a video, voiceover / TTS, extract frames, a GIF → `media-production-router`.
- Make sense of an input — read / analyse / extract from / summarise / transcribe a document, screenshot, audio, web page, or dataset → `understand-router`.
- Browser work — authenticated sites, persistent profiles, clicking / forms, screenshots, scraping, headless Playwright, requested view-only observation, or a person needs noVNC control to sign in → `playwright`; it keeps routine work unobserved and points to `browser-login` for human control.
- See or act on any computer that has Sidekick installed (the user's own, or another they have paired: its desktop, screen, files, apps), or on the browser its extension paired (the page or tab in front of them), or get, install or connect Sidekick (the download is sidekick.1p.dev) → `sidekick-router`.
- Make or change a document FILE — PDF work → `pdf`; PowerPoint, PPTX, slides, or decks → `presentations`; collaborative prose still being written in chat → `editing-documents`.
- 3D models and CAD — show, convert or open an STL, STEP, IGES, OBJ, GLB or other 3D file → `3d-models`; make or change a model → `3d-editing`; anything in Blender or a `.blend` → `blender`.
- To explain what a sandboxed / customer-facing agent is or can do → `agent-sandboxed-explain`.
- Share this chat's files with another installation, take in what a share's members sent (a chat with a `[Shared ...]` block), join a share, share an agent with another company or installation, connect to an agent they sent a link to, pair two instances, put an agent on a website, or stop sharing → `sharing`. Join requests and entering a pairing code are a person's, always; widening a share waits for the operator's card; the rest you can do.
- Create or change a TEAM of agents, add / move / remove an agent from a team → `team-management`. Just reading "who works for whom" / the org chart → `team-skill` (load by name; if it doesn't exist, offer `team-management` to set teams up).
- Give an agent a TOOL — author / wrap / connect a capability as a custom tool, rotate a tool key, "the bot can't use its tool", install a CLI, MCP → `tools-router`.
- Remember / recall something, or set up / query / assign a memory space (multiple memory systems exist) → `memory-router`.
- Set up or change voice, or place a call → `voice-setup`.
