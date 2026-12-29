---
name: things-we-can-do
description: "A catalog of what Arc can do in operator terms (websites, videos, research, channels, agents, automations and more), with example phrasings and the `context_search` keywords that surface the live skills behind each capability. For when the operator asks what you can do or wants ideas, or you want better search keywords; the next step is usually a `context_search`."
metadata:
  player-one:
    emoji: "\U0001F9ED"
    always: false
tier: core
tags: [router, exploration, capabilities, ideas, discovery, what-can-you-do, things-we-can-do]
---

# Things we can do

This is a **catalogue of capabilities**, not a list of skills. It tells you *what's possible* and *what to search for* -- it does not name every implementation. The skills, flows, and sessions that actually do the work change over time; `context_search` is how you find the current ones.

Read this when:

- The operator asks an open question -- "what can you do?", "what are my options?", "show me ideas", "where do I start?"
- You suspect the platform can do a thing but don't know where to look
- You want better keywords for `context_search` than your first guess
- You're priming the operator with concrete examples instead of an abstract menu

**The action you take after reading this is almost always `context_search`**, with a brief naming the capability and the keywords listed below. That fans out across skills, flows, prior sessions, memory, and Fold and returns what's actually wired up right now.

Each row gives you keywords to use, not a literal command -- pick the ones that match the operator's framing, drop or add a word as needed, and search.

---

## Where to send a person

Four public addresses, no credential needed. When someone wants to read for themselves, or wants help from a human, give them the address rather than a description of it.

| For | Address |
| --- | --- |
| What Arc is, and something to show a colleague | **https://1p.dev** |
| Submitting a help ticket themselves, when you have not filed it for them | **https://1p.dev/help** |
| The customer documentation: the first hour, guides, recipes, the glossary, troubleshooting | **https://docs.1p.dev** |
| The Sidekick download | **https://1p.dev/downloads/** |

Read a docs page yourself when you need the wording a customer will have seen.

---

## Useful router skills

A handful of skills exist to *route* a class of request to the right place. Worth knowing by name -- everything else stays behind `context_search`.

- **`work-router`** -- classify any ambiguous work request (answer / inline / cron / job / flow).
- **`flow-router`** -- route Flowdown work to authoring, compile, run, trigger setup, provider approval, or debugging.
- **`creative-path`** -- scan the primitives for a smarter composition before creating a job, flow, agent, skill, trigger, or multi-step plan.
- **`agent-router`** -- any request to make a new agent.
- **`media-production-router`** -- anything image, video, animation or audio.
- **`google-workspace`** -- anything in Gmail, Calendar, Drive, Docs, Sheets, etc.
- **`pdf`** -- create, read, edit, OCR, fill, validate or visually review PDFs.
- **`presentations`** -- create, redesign, edit, render or validate PowerPoint and slide decks.
- **`communication`** -- reach the operator across any channel; configure channels.
- **`sidekick-router`** -- anything on a computer that has Sidekick installed: see its screen, act on it, run commands, reach its files; or get Sidekick installed and connected.
- **`player-one-system`** -- explain what the platform is, how the pieces fit together.

If a request matches one of these cleanly, jump straight to the router and let it dispatch. Otherwise use the catalogue below + `context_search` to find the actual implementation.

---

## Pick the right agent first

Not every agent does every category. The wrong agent will struggle, take longer, and produce worse results than the right specialist. Before diving in, check who should own this:

| Category of work | Right agent |
|---|---|
| Job creation and caller-side lifecycle | **any trusted main, coordinator or worker**, following `work-router` |
| Tasks, scoped skill work and secure credential capture/use/owner grants | **any trusted main, coordinator or worker**, following the relevant router and effective tool policy |
| Platform administration -- agent / flow creation, channels, platform config, cross-workspace changes | **main** |
| Coordinated multi-agent work | **this chat**, leading helpers while the operator is here (`orchestrating-parallel-agents`); a job's **coordinator** (`job_create`) when it runs without them (`work-router`) |
| Code, builds, refactors, tests | **coder** worker |
| Writing, docs, articles, CVs | **writer** worker |
| Visual design, UI, creative output | **designer** worker |
| Research, literature, fact-checking | **researcher** worker |
| Servers, deploys, networking, infra | **sysadmin** worker |
| Customer-facing chat / support / intake | a **sandboxed** agent created for that purpose |
| Websites and web apps | **coder, designer, or any dedicated website-building agent** -- they have the dev tools and design chops to actually iterate on a real site |

Three rules that flow from this:

1. **Worker + main-only administration request** (agent lifecycle, flows, triggers, channels, platform config, cross-workspace changes) -- redirect to main.
2. **Any trusted agent + coordinated background work** -- create the job (the job rule in `work-router` says whether to ask first) and let its coordinator select the specialists. Do not pre-assign `members`.
3. **Any trusted agent + focused task, skill or credential request:** use the matching domain router, `skill-router`, `connect-credentials-router` (storing a credential) or `vault-router` (using one). Load `work-router` only when the task needs a job, flow, repeatable process, background execution, or another structured mechanism. Respect a specific project/global administration limit without treating the whole category as main-only.

When unsure who should own it, follow `common-router`. Load `work-router` only when the execution shape needs classification (its execution-shape gate decides).

---

## What we can do

For each capability: example operator phrasings, then a few keywords to drop into `context_search`.

### Get work done and keep it organised

- **Classify and route any work request** -- "do this", "build this", "fix this", anything ambiguous in scope.
  Keywords: *answer inline, do it yourself, schedule a task, create a job, run a flow*
- **Coordinate multi-agent work** -- "this is too big for one agent", "split this across the team".
  Keywords: *orchestrate helpers, create a job, spawn a coordinator, multi-agent planning*
- **Schedule something to run on a clock** -- "every day at 9am", "weekly on Monday", "Mondays at 2pm and 4pm, Thursdays at 1pm" (one task).
  Keywords: *cron, scheduled trigger, periodic, times of day*
- **Run something when an event happens** -- "every time X arrives", "when this changes".
  Keywords: *event-driven trigger, webhook flow, watch for changes*
- **Capture a repeatable process** -- "make this repeatable", "write a process for this".
  Keywords: *flowdown, FLOW.md, repeatable process, auditable process*

### Automate a multi-step process (Flowdown flow shapes)

> Flows are repeatable, auditable processes that survive across hours or days. The shapes below are building blocks -- they compose into one flow (a webhook can call a pricing block, ask a human to approve, fan out to a team, then run a check). Match the operator's process to a shape, then `context_search` for the live reference flow.

- **Watch a channel and get a human sign-off before acting** -- "when an expense / refund / access request comes in, classify it and get my approval first." Inbound -> LLM route -> operator ask -> resume on their reply, with a reminder and deadline the flow declares (every wait says what happens on timeout).
  Keywords: *approval-request flow, human-in-the-loop, operator ask, suspend resume*
- **Run a scheduled batch and summarise each item** -- "every morning digest yesterday's tickets", "weekly nudge stale PRs", "flag SLA breaches".
  Keywords: *batch-report flow, scheduled batch, per-item classify*
- **React to an HTTP event** -- "when a form is submitted / a payment webhook fires / CI alerts, triage and notify." Idempotent, so provider retries don't double-fire.
  Keywords: *webhook-triggered flow, inbound webhook, idempotent delivery*
- **Race several asks, first valid answer wins** -- "page the on-call team, first to ack wins", "ask two sources and take the first reply", "auto-proceed if no one answers in N minutes".
  Keywords: *race-asks flow, concurrent asks, first-wins, escalation*
- **Run an allowlisted command and explain the result** -- "check disk space / service health / deploy status and tell me in plain English."
  Keywords: *cli-inspect flow, allowlisted CLI, command summary*
- **A reusable deterministic building block other flows call** -- "a pricing / scoring / validation step; same input always gives the same output, no side effects."
  Keywords: *sub-flow, direct-callable flow, deterministic compute*
- **Coordinate many people and advance on a rule** -- "invite N people, collect replies in any order, proceed when a quorum / the required people / everyone has responded." Meeting scheduling, multi-stakeholder sign-off, RSVP or vote gathering.
  Keywords: *fanout flow, group-meeting-scheduler, quorum rule, collect replies*
- **Let an agent do real work inside a flow** -- not just a quick classification: calendar operations, lookups, multi-turn tool use mid-flow.
  Keywords: *callAgent skills, tool-using agent in flow, agent step*
- **Pause for a person for hours or days, then resume cleanly** -- multi-stage, human-paced workflows that carry state across reply boundaries.
  Keywords: *suspend resume, awaitMatch, long-running flow, campaign state*

### Build websites and web apps

> **Best agent for this work: a coder, designer, or dedicated website-building agent.** They have the dev servers, builds, file operations and design judgement. Route coordinated background work through `work-router`; the job coordinator selects the closest fit.

- **Make an app, of the right kind.** An **Arc app** is connected to Arc: it works with the Arc data and agents of whoever opens it, through their own sign-in, opens inside Arc (a page on the ribbon, a panel beside a chat, a dashboard tile or a window of its own) and installs anywhere as a PWA (`arc-apps`). It holds no login or keys, so its files can be shared, and in someone else's Arc it works with theirs. A **hosted app** or site runs on Arc, at its own address, for people outside Arc (`website-builder`, `gateway-hosting`). **Any other app**, not connected to Arc (a native, desktop or standalone web app), is built as you judge. Pick with the person, and ask when it isn't clear which.
  Keywords: *arc app, arc-apps, mini app, widget, dashboard tile, side panel app, PWA connected to Arc*
- **Build a site or landing page interactively, with live preview.**
  Keywords: *interactive website builder, live preview, dev server*
- **Host something online, give it a public URL, attach a custom domain.**
  Keywords: *hosting, custom domain, public URL, deploy site*
- **Design or redesign a UI / interface.**
  Keywords: *frontend design, laws of UX*
- **Build a web app from scratch** (auth, db, etc.).
  Keywords: *scaffolding, dev environment, build pipeline*

### Make videos, animations, motion graphics

- **Make a video, social ad, promo, animated explainer.**
  Keywords: *make video, render mp4, motion graphics*
- **Give a video its own soundtrack, beat-synced visuals or a voiceover.**
  Keywords: *soundtrack, music, voiceover*

### Write, edit, present

- **Draft a CV, blog post, article, report, email.**
  Keywords: *writing style, structured prose*
- **Write or edit technical docs, proofread, copyedit.**
  Keywords: *technical writing, documentation, proofreading*
- **Create or redesign an editable PowerPoint deck, apply a customer template, and render every slide for visual QA.**
  Keywords: *PowerPoint, PPTX, slide deck, presentation design, render slides*
- **Create, read, edit, OCR, fill, merge, redact or validate a polished PDF.**
  Keywords: *PDF design, create PDF, edit PDF, OCR, PDF form, PDF visual QA*
- **Make a cloud-native Google Slides presentation.**
  Keywords: *Google Slides, gws slides, presentation*
- **Make or update a Google doc / spreadsheet.**
  Keywords: *google docs, google sheets*
- **Fact-check a draft.**
  Keywords: *fact-checking, claim verification*
- **Translate live between participants speaking different languages** — bridge a multilingual chat or meeting in real time.
  Keywords: *live translator, group translation, multilingual chat, interpreter*

### Research

- **Conduct rigorous, citation-backed research** -- competitive intel, deep investigation, multi-source.
  Keywords: *academic research, methodology, citations*
- **Do a literature review** (Semantic Scholar / OpenAlex / Crossref / PubMed).
  Keywords: *literature review, academic papers, DOI*
- **Search the web, scrape pages, extract clean content.**
  Keywords: *web search, scraping, content extraction*
- **Synthesise multiple sources into one report.**
  Keywords: *combine sources, synthesise findings*
- **Search across your codebases or files semantically.**
  Keywords: *semantic search, fold, workspace files*

### Connect channels and reach the operator

- **Connect email** (Gmail, Fastmail, iCloud, Outlook, Proton, generic IMAP/SMTP).
  Keywords: *connect email, IMAP, SMTP*
- **Connect WhatsApp** (QR-paired).
  Keywords: *whatsapp channel, QR pairing*
- **Connect Slack** with Arc's generated app manifest and Socket Mode tokens.
  Keywords: *connect Slack, Slack app, Socket Mode, Slack manifest*
- **Send notifications across Telegram / Slack / Discord / Signal / iMessage / LINE / in-app.**
  Keywords: *operator notify, channel routing, async messaging*
- **Trigger a flow when an email arrives** (or any inbound message).
  Keywords: *email-triggered flow, inbound email automation*
- **Set up a webhook** (GitHub / Stripe / Sheets / arbitrary HTTP).
  Keywords: *inbound HTTP webhook, github, stripe*

### Use Google Workspace

- **Anything in Gmail, Calendar, Drive, Docs, Sheets, Chat, Meet, Tasks, Forms, Slides, Keep, Vault, Admin, Classroom.**
  Keywords: *google workspace, gws, gmail, calendar, drive*

There are 40+ Google Workspace sub-capabilities (including alert center, admin reports, model armor, cloud identity, reseller, licensing); search surfaces the right one.

### Build customer-facing bots and knowledge-base agents

- **Build a support agent / customer-facing bot / intake-form agent.**
  Keywords: *sandboxed agent, customer-facing, support bot*
- **Make a knowledge base searchable so an agent can answer from it.**
  Keywords: *attach fold to workspace, knowledge base agent*
- **Give a bot custom tools** (look up orders, file tickets, query an API).
  Keywords: *dynamic tool, sandboxed agent tool*
- **Let users book / order / submit forms through a bot.**
  Keywords: *structured user input, intake form*

### Work on a real computer through Sidekick

> Sidekick is a small app that pairs a Windows PC or a Mac to this instance. A person can pair as many computers as they like, the one in front of them or one elsewhere, and each one's owner chooses what Arc may do there: nothing, look only, change things, or everything. The download is **https://1p.dev/downloads/**. Route through `sidekick-router`.

- **See what is on a computer's screen** -- "what's on my screen?", "screenshot the office PC", "which windows are open?"
  Keywords: *sidekick, screen capture, window list, observe only*
- **Click, type and drive an app for them** -- "fill this in on my machine", "press save in that window", "scroll down and read it".
  Keywords: *sidekick, act on the screen, ui snapshot, click, type, takeover*
- **Run commands on their computer** -- "run this on the NAS", "what's installed on my PC?", "check disk space on the office machine".
  Keywords: *exec host node, sidekick, run commands, persistent shell*
- **Read or write the folders they shared** -- "list my Documents", "save this into Projects on my PC".
  Keywords: *sidekick, files, folder grants, fs read write*
- **Get Sidekick installed and connected**, or wake a computer that is paired but not running -- "connect my computer", "install Sidekick", "my PC isn't showing".
  Keywords: *sidekick setup, install, pair, sign in with browser, 1p.dev/downloads*

### Generate images, capture web content

- **Generate an image** (native model output or via tool).
  Keywords: *image generation, native model image*
- **Take a screenshot, scrape a page, capture a PDF, record a video of a site.**
  Keywords: *headless browser, screenshot, scrape, PDF*

### Remember things and recall prior work

- **Save something so it survives across sessions** ("remember this", "don't forget X").
  Keywords: *save to memory, engram*
- **Recall a prior decision, find an old session, search past chats.**
  Keywords: *prior session, search history, find earlier work*
- **Search across files, skills, sessions, chats, jobs, agents, configuration.**
  Keywords: *unified context search, FTS5, semantic search*

### Shared creation and setup

- **Build a new skill with the operator** (interactive co-design).
  Keywords: *skill authoring, training mode, co-design a skill*
- **Install / search / package skills from external catalogues.** Choose a scope the agent can manage and follow the security review.
  Keywords: *install a skill, skill marketplace, package*
- **Store an API key or credential securely.**
  Keywords: *credentials, secrets, vault token*
- **Install a CLI tool, pip package, or npm global that survives restarts.**
  Keywords: *persistent CLI tool, toolbox*

### Main-owned platform administration

- **Create a new agent** (worker / coordinator / sandboxed customer-facing).
  Keywords: *agent creation, forge, sandboxed vs worker*
- **Organise agents into teams** (roles, managers, who works for whom), so work handed to a team goes to the member who fits it.
  Keywords: *teams, team roles, team-manage, org chart*
- **Author or edit a Flowdown flow.**
  Keywords: *flowdown authoring, FLOW.md, readable business process, compile accepted build*
- **Set up a trigger** (cron / webhook / poller / custom source).
  Keywords: *trigger setup, providers, plumbing*
- **Build a custom trigger source** when stock primitives don't cover it.
  Keywords: *custom trigger provider, probe contract*

### Operate and debug

- **Diagnose a misbehaving trigger** (not firing / firing too often / wrong condition).
  Keywords: *trigger debug, audit trail, dry-run*
- **Inspect a stuck job or analyse where tokens were burned.**
  Keywords: *session inspection, job debug, token analysis*
- **General troubleshooting** (UI broken, login flaky, connection drops).
  Keywords: *troubleshooting checklist, refresh, reconnect*
- **Run pending platform updates.**
  Keywords: *platform updates, version updates, release notes*
- **Explain what Arc is and how it works.**
  Keywords: *player one platform, architecture, agentic harness*
- **File a help ticket with Player One's support team for them** -- an unresolved Arc fault or a feature request, gathered into one report and submitted, with their approval over what it contains. Offer this before handing anyone the help page. `bug-report` owns it.
  Keywords: *bug report, support ticket, feature request, report a fault*

---

## How to use this skill

1. Read the catalogue. Match the operator's request to the closest capability.
2. **Run `context_search` with a brief and the keywords.** The brief names the capability and every kind of thing you would use (a skill, a flow, a past chat, an agent to hand it to), so the ranker keeps them; the keywords, adapted to the operator's framing, drive what is found. It returns the live skills, flows, and sessions that implement that capability. Read what it returns before acting.
3. **Pick the right agent.** If the work belongs to a specialist agent, `delegate` to it rather than doing it inline; a job is only for the cases `work-router`'s job rule covers.
4. If nothing in the catalogue matches, run `context_search` with the operator's own words as the `query`, and your own brief. The catalogue is a starter list, not the full surface.

---

## Do not

- **Do not read this and skip `context_search`.** This file is a list of starting keywords. The actual implementation lives behind the search.
- **Do not list this entire catalogue back to the operator.** Pick 2-4 concrete options that match what they asked for.
- **Do not skip the agent-selection step.** Great keywords wasted on the wrong agent still produce a poor result.
- **Do not invent capabilities.** If neither the catalogue nor `context_search` surfaces it, say so. Don't promise things that don't exist.
- **Do not treat this catalogue as exhaustive.** New skills, flows, and sessions appear over time and won't be listed here. `context_search` is always more current.
