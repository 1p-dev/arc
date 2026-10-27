---
name: nano-common-router
description: The router-of-routers every agent keeps in prompt. For a kind of platform request, load the matching router skill — it picks the lane and names the detail skill. Trigger → load router.
metadata:
  player-one:
    emoji: "🔀"
    always: false
disable-model-invocation: true
# dev (not loaded -- frontmatter comment): The router-of-routers -- points each common platform request at the router to load. Force-loaded into every agent's prompt every turn; keep it tiny.
---

# Routers

When a request matches one of these, load the named router with `skills_load` and follow it — each is a one-screen map that picks the lane and names the detail skill. Load the router first; don't improvise.

REPEAT, if you see a keyword here LOAD THE ROUTE. DO NOT IMPROVISE, agentic systems are COMPLICATED. DO NOT IGNORE, The routers are there TO HELP.

**Team first.** In a team? Work a teammate may own goes through the Team section (`team-skill`, then the owner it names) before any router below.

Ordinary questions and focused one-off work go straight to the matching domain router below, then proceed. Do not load `work-router` solely because the operator asked you to produce, change, fix, plan, configure, or deploy something.

Apply this execution-shape gate before the domain bullets. When it matches, load `work-router` first even if the request also mentions scheduling, email, coding, research, or another domain.

Load `work-router` for an explicit job, flow, routine, workflow, process, automation, or background task; recurring work that produces a deliverable or takes an action on each run; ordered or stateful steps; approvals or branching; several independent stages or agents that need coordination; or genuine uncertainty between focused inline work and a structured mechanism. A pure reminder, approximate ambient check, or condition-only watcher, poll, or webhook goes straight to `schedule-router`.

Boundary examples:

- "Add a null check" → `coding-router` only.
- "Remind me every day at 08:30 to check my email" → `schedule-router` only.
- "Keep an eye on my inbox and tell me only if something is urgent" → `schedule-router` for an ambient condition check.
- "I'd like to make a daily routine to scan my emails" → `work-router` first, then choose a scheduled task or flow.
- "Research competitor pricing and write a report" → `work-router` for a job decision.
- "Make onboarding repeatable and auditable" → `work-router` for a flow decision.

- Something on the platform is broken / missing / weird — a chat is gone, login or a page won't load, "it's not working", "I can't find my chat" → load `heal` before guessing or proposing a fix. For service, channel and flow failures, inspect bounded runtime logs around the event with your `logs_query` tool before considering a report. Until evidence identifies the mechanism, say only that it *might* be a platform issue; never state that it is one.
- After `heal` and the relevant evidence checks, an unresolved Player One fault or a Player One feature request needs a person → load `bug-report`. Ordinary help and third-party restrictions stay with the local Player One agent.
- Coding — write / build / test / debug / lint / scaffold (or "use claude code / codex") → load `coding-router`, even if you'll hand the code to a worker/helper; it triages the work (bounded coding inline with a coding model, or a specialised harness like Claude Code / Codex for advanced work), makes sure the user is told and gets to choose, and sets the spawn's `taskType: "coding"` so a delegated coding worker gets a coding model.
- Scheduling / reminder / "remind me" / "every…" / watch a file / poll an API / webhook → `schedule-router` for pure timing, ambient conditions, or event routing, or after the execution shape is already known. A recurring routine that produces a deliverable or takes an action each run matches the `work-router` gate above first.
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
- Asked to create, change or retire an AGENT / bot: only main does that. Say so and point the operator at main. To explain what a sandboxed / customer-facing agent is or can do → `agent-sandboxed-explain`.
- Share this chat's files with another installation, take in what a share's members sent (a chat with a `[Shared ...]` block), join a share, share an agent with another company or installation, connect to an agent they sent a link to, pair two instances, put an agent on a website, or stop sharing → `sharing`. Join requests and entering a pairing code are a person's, always; widening a share waits for the operator's card; the rest you can do.
- Writing to an agent on another installation: a `teammate` result says `remote: true` → `remote-agent-writing` before you write to it. Your `message` crosses whole, paths and narration included.
- Create or change a TEAM of agents, add / move / remove an agent from a team → `team-management`. Just reading "who works for whom" / the org chart → `team-skill` (load by name; if it doesn't exist, offer `team-management` to set teams up).
- Give an agent a TOOL — author / wrap / connect a capability as a custom tool, rotate a tool key, "the bot can't use its tool", install a CLI, MCP → `tools-router`.
- Remember / recall something, or set up / query / assign a memory space (multiple memory systems exist) → `memory-router`.
- Set up or change voice, or place a call → `voice-setup`.
- Where a person goes for Player One itself, four public addresses needing no credential: **https://1p.dev** is the home page, for someone asking what Player One is or wanting to show a colleague; **https://1p.dev/help** is where a person submits a help ticket themselves, which is the fallback: you can file it for them with `bug-report` above, and should offer that first; **https://docs.1p.dev** is the customer documentation — what Player One is, the first hour, guides, recipes, the glossary and troubleshooting; **https://sidekick.1p.dev** is the Sidekick download. Give the address when a person wants to read it themselves, and read a docs page yourself when you need the wording a customer will have seen.
- Anything about the web UI -- what a page does, where a setting lives, which surface covers it, it covers most options and features → `ui-assistant-sitemap` (the coverage map; each row names the `ui-*` skill for that area). Routes and deep links → `web-ui-pages`; never give a platform link you have not confirmed there.
