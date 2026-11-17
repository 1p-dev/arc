---
name: admin-ui-pages
tags: [admin, pages, routes, settings, providers, vault, alerts, backups, engram, restart, resources, usage, security, navigate, sub-tab, admin-menu, directory, mcp, harness, background-tasks, maintenance]
description: "The complete list of the web UI's Admin pages with their exact /admin routes and sub-tabs and what the operator does on each: providers and models, usage and cost, vault and API keys, backups, devices, messaging channels, alerts, webhooks, phone lines, sharing and pairing, MCP, Engram, Fold, logs, restart runtime. For an agent linking the operator to an Admin or settings page or telling them where to change something; the rest of the UI is web-ui-pages, how a page works is the ui-* skills."
metadata:
  player-one:
    emoji: "\U0001F5C2"
---

# Admin page directory

Every page under the **Admin** menu, which is where everything the operator configures or supervises about their installation lives. The `web-ui-pages` skill is the directory for the rest of the UI and carries the handful of Admin pages an agent sends people to most often; **this file is the complete one**.

The linking rules are `web-ui-pages`': root-relative routes with a leading `/`, always as real markdown links, and an absolute URL built from the Public UI base URL on channels outside the web UI. Read that skill for the detail rather than restating it here.

> **Some rows here also appear in `web-ui-pages`, deliberately.** The common destinations are duplicated so the frequent case needs one skill rather than two. If the two ever disagree, this file is the one to trust and the one to correct: it is maintained against the router, and it is where a new Admin page gets added.

Every page below is its own route, and so is every sub-tab, so a link opens exactly the view you meant. The old `/settings/*` paths, the `/manage/*` pages that moved here, and the bare `/skills`, `/usage`, `/devices`, `/backups`, `/debug/logs` and `/voice` paths, redirect permanently into these and keep their sub-path. Link the `/admin/*` form.

## Installation

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin` | Overview | The Admin landing page: **Search Admin…** at the top (also on every hub), which finds any Admin page by name, section, everyday words or what it does; then the installation's name, whether the runtime is connected and its version, then every section as a panel with its most-used pages and the rest, each panel's title linking to its section's hub. |
| `/admin/installation` | Installation (hub) | The section's own page: Resources, Runtime and Usage as big tiles (Resources says whether the machine is healthy), then the other Installation pages under More in Installation. |
| `/admin/resources` | Resources | Live machine health: memory against the limit, CPU, a storage breakdown per disk, pressure state and history, managed browser processes and the heaviest processes. Read-only. |
| `/admin/resources#memory` | Resources: Memory | The memory reading and its history graph. |
| `/admin/resources#cpu` | Resources: CPU | CPU use, its core allowance, and throttling history. |
| `/admin/resources#disk` | Resources: Storage | One bar per disk, split into what is filling it, with a legend and a cleanup offer. |
| `/admin/resources#browser-processes` | Resources: Browser | Managed Chrome profiles, tabs, agent use and the ownership-proved process footprint. |
| `/admin/resources#top-processes` | Resources: Top processes | The heaviest individual processes, plus Arc's own runtime split. |
| `/admin/gateway` | Runtime | Connection (live status, session key and language), component versions, **Flush caches** and **Restart runtime**, and the Advanced and Development switches. |
| `/admin/background-tasks` | Background Tasks | The runtime's scheduled maintenance, one row per task: what it does, how often it runs, its last run (when, how long, whether it failed), its next run, its status (Waiting, Running, Running long, Paused), and its runs, failures and timings this hour and since start, under a Scheduler section that adds them up. **Pause**, **Resume** and **Run now** on each row; the channel health check cannot be paused. |
| `/admin/branding` | Branding | The installation name and description, display logo and app icon: what everyone sees. |
| `/admin/user` | User | The operator as their contact card shows them, with **Open your contact card** (their name, line, picture, timezone and notes for agents live there), plus the browser-local Light, Dark or System theme. Was `/admin/branding/user`, which still redirects here. |
| `/admin/usage` | Usage: Overview | Token and cost usage across providers, agents and sessions, with time-range filtering. Where the spend is going. |
| `/admin/usage/calls` | Usage: API calls | One row per call external apps made through the LLM endpoints, newest first: model, prompt size and excerpt, tokens, cost, duration and outcome. Filter by key, model or outcome. Recent calls only; the daily spend totals are permanent. |
| `/admin/backups` | Backups: Backup | Back up the whole instance: **Back up now** offers two choices, **Download a backup** or **Move to another Arc** by code, each with **Include secrets** and its passphrase; parts can be downloaded as each is written, all into a folder, or as one file once complete; **Past backups** is folded below. The "..." menu opens the per-type sections. |
| `/admin/backups/restore` | Backups: Restore | **Pull from another Arc** with a move code, or restore from files on the drop zone (the parts, or the backup as one file); `?import=<id>` opens one import at its current state. |
| `/admin/backups/restore/chosen` | Backups: Import chosen items | The merge review: bring chosen items from a backup into this instance as it is. Also in the "..." menu. |
| `/admin/backups/log` | Backups: Log | What has been backed up, restored, moved or deleted here, and when. |
| `/admin/backups/<section>` | Backups: one "..." section | `projects` (the Project Bundle), `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts` and `chats`; the menu's first entry, Back up or restore everything, leads back to the tabs. |

## AI Providers

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/ai-providers` | AI Providers (hub) | The section's own page: Accounts, Agent Models and Voice Models as big tiles (Accounts says how many accounts need signing in again, when any do), then the other AI Providers pages under More in AI Providers. |
| `/admin/accounts` | Accounts | Connect an account with each AI provider (OAuth or API key) and manage it. Drag to set the order, which decides which is tried first. Keys are held in the vault. |
| `/admin/harnesses` | Harnesses | The coding harnesses Arc runs, a tab each: Claude Code here, Codex at `/admin/harnesses/codex`, and any other harness once the routing table has a rule for it. Each tab shows the harness's own list of accounts, in the order it tries them, and which are cooling (Clear cooldown lifts one); Add account, a row's Remove and the grip edit the list, and an account that bills is added only after the operator's yes. It also shows what the harness does at a limit (Switch account or Wait), its model, and its sessions. Connecting, renaming and turning accounts off is on Accounts. |
| `/admin/models` | Agent Models: Default | The models agents use when no rule matches: the first answers, the rest are fallbacks. Edits auto-save. |
| `/admin/models/effort` | Agent Models: Effort | Installation-wide thinking defaults, global and per-model. An explicit chat setting still wins. |
| `/admin/models/routing` | Agent Models: Advanced Routing | First-match rules sending particular work to particular models. Rules auto-save; a non-agentic chain gets a warning. |
| `/admin/models/simulate` | Agent Models: Simulate | Try a request without sending it and see which rule catches it and which model would answer. |
| `/admin/models/web-search` | Agent Models: Web Search | The model agents search the web with: one per search provider that runs a model, or Automatic. Each search provider runs on its provider's connection, made on Providers. |
| `/admin/decision-models` | Decision Models | The model the decide tool asks typed questions with, answered with probabilities, when a call names none; or Automatic, the catalogue's lead. Providers not connected are greyed out. |
| `/admin/images` | Image Models: Generation | The model that creates new images, the default the image generation tool uses; or Automatic. Separate from the agent chain. |
| `/admin/images/vision` | Image Models: Vision | Three ordered lists: the models that describe an image agents are sent when their chat model cannot see it (and the image tool's), a video, and a PDF. |
| `/admin/embedding-models` | Embedding Models | The installation's default embedding model, the model that turns text into embeddings so text can be compared by meaning; or Automatic. `/admin/memory-models` redirects here. |
| `/admin/voice` | Voice Models: Speech | The voice providers spoken replies, narration and `audio_say` are tried in, with the model each provider speaks with on its row, and narration's model under the list. An agent's own voice setting wins. |
| `/admin/voice/transcription` | Voice Models: Transcription | The models that turn voice notes, recordings and audio attachments into text, in the order they are tried, and under them Listening on calls, what a chained call listens with. |
| `/admin/voice/calls` | Voice Models: Calls | The installation's call mode and the Realtime list; the call providers' switches, which still hold for calls (their order decides no call: a chained call speaks from Speech and listens from Listening on calls, on Transcription), and a read-only table of each agent's voice and what its calls listen, think and speak with, and why. |
| `/admin/voice/health` | Voice Models: Health | The voice checks (tunnel configured, connected, round-trip, credentials stored). Each agent's voice and calls are on Calls. |
| `/admin/endpoints` | LLM Endpoints | The OpenAI-compatible and Anthropic-compatible endpoints external apps call for raw model access. The keys they authenticate with are on **API keys**, under Security. |

## Communications

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/communications` | Communications (hub) | The section's own page: Sharing, Messaging and Phone lines as big tiles (Sharing says how many requests wait to be answered, when any do), then the other Communications pages under More in Communications. |
| `/admin/agent-sharing` | Sharing: Shared by you | Opens with **Shared now**: one row for each share this installation has live (a read-only copy of a chat, files other agents work on, a chat invite, a public link), saying what it is, who shared it, when and whether a copy is Live, with Open, Copy link, a more menu (new link, Update copy, Make it Live) and Stop sharing; with nothing shared it says so in one line. Below it: shares that have ended, public link settings (suspend, resume, change limits, open an agent to anyone) and what each kind is. |
| `/admin/agent-sharing/requests` | Sharing: Requests | People asking to join a share, to approve or refuse; and pairing requests: check who is asking, paste the code they sent and approve, or turn the request down. |
| `/admin/agent-sharing/shared-with-you` | Sharing: Shared with you | The shares this installation joined or asked to join, with Open and Leave, and joining a chat another installation invited you to. |
| `/admin/agent-sharing/pairing` | Sharing: Pairing | Publish one of this installation's agents with a short profile and copy its link, stop sharing, and see or end each approval; paste a pairing link somebody sent, see the card, ask and send them the code; view, refresh or remove the agents that arrived. |
| `/admin/agent-sharing/people` | Sharing: People & agents | Everybody who talked to an agent here from another installation or a public link, as contacts: filter by agent or person, connection and verified, rename in place, open one on the Contacts page. |
| `/admin/mcp` | MCP: Access | Connect a coding harness (Claude Code, Codex, Cursor, VS Code, any MCP client) to this installation: the server address and a key (create one, or paste or reissue an existing one). The page's other tabs follow. |
| `/admin/mcp/harnesses` | MCP: Harnesses | One prompt that has the harness set itself up, or the lines to do it by hand, with the key filled in; the Player One skill; the config for clients that run only local servers. |
| `/admin/mcp/watch` | MCP: Watch | The line that has a connected harness take up the work agents leave for it. |
| `/admin/mcp/permissions` | MCP: Permissions | What a harness can do: the tools each permission on its key opens, Change a chat's model and Owner. |
| `/admin/mcp/signed-connections` | MCP: Signed connections | The outside services this installation signs in to with its own identity, and their MCP servers: add, edit in place, switch off or remove one; this installation's key ID and public key. |
| `/admin/connections` | Connections | The accounts and apps agents can reach (Google, Microsoft, Dropbox, OneDrive, Box, and every messaging and email app), each with what it gives, who is signed in and its terms. Connect, reconnect and disconnect, drawn from the `connections` catalogue; its messaging apps section holds every messaging and email app with live status, set up, repair, test, inbound routing, who may message a bot, and disconnect |
| `/admin/phone-lines` | Phone lines | The telephone lines agents answer and call from: each line's numbers, where callers' words go, the model and webhook URLs to copy into the provider, Test, Edit and Remove; below, the recent calls with how each ended, Open chat and Hang up on a live one. A new line is registered by asking the assistant. |
| `/admin/webhooks` | Webhooks | Inbound webhook endpoints that trigger flows and agents. |
| `/admin/alerts` | Alerts | What the platform contacts the operator about, and where it arrives. |
| `/admin/alerts/<tab>` | Alerts: one tab | `routing` (what to send where), `channels` (where to reach you), `history` (recent messages). |

## Security

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/security` | Security (hub) | The section's own page: Vault and Devices as big tiles (Devices says how many devices ask to pair, when any do), then the other Security pages under More in Security. |
| `/admin/vault` | Vault | Encrypted API keys, private keys, passwords, bundles and secure notes. Stored values are never displayed. |
| `/admin/vault/items` | Vault: Items | The searchable inventory of secure items. |
| `/admin/vault/requests` | Vault: Requests | Sharing changes waiting for an operator to approve or refuse. |
| `/admin/vault/activity` | Vault: Activity | Who and what reached into the vault, and when. |
| `/admin/vault/<itemId>` | Vault: one item | That item's overview; `/requests` and `/activity` under it are scoped to it. |
| `/admin/api-keys` | API keys: LLM endpoints | The keys external apps use to reach this installation through its LLM endpoints: create with an optional expiry, revoke, and see when each was last used. The full key is shown once, at creation. Was a section on LLM Endpoints. |
| `/admin/api-keys/mcp` | API keys: MCP | Harness access (MCP): the keys coding harnesses connect with, each with what it may do; revoke one, or create or reissue one with the MCP page's key picker, which then shows how to connect with it. |
| `/admin/devices` | Devices | Every browser and Sidekick computer holding a credential here: approve a pairing request (replacing an old row after a reinstall), rename, **Forget** (it can pair again) or **Revoke** (banned for good), tidy stale rows, sign this browser out. |

## Memory

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/memory` | Memory (hub) | The section's own page: Engram and Skills as big tiles, then the other Memory pages under More in Memory. |
| `/admin/engram` | Engram: Overview | The memory sleep coordinator: what is queued, what is running, and whether it is healthy. |
| `/admin/engram/history` | Engram: History | Past sleep runs and how each ended. |
| `/admin/engram/settings` | Engram: Settings | When sleep runs, its health checks, and the operator-only recovery controls: clear a safety cooldown early, and re-enable a safety-locked coordinator. Overview shows that state; only here can it be changed. |
| `/admin/skills` | Skills | The catalogue of skills agents can use: browse, search and preview, and install a missing dependency. Creating, importing and editing skills happens through the assistant and on a project's Skills tab. |
| `/admin/fold` | Fold Community | The open-source Fold this instance runs or connects to: its server state, and search indexing across accessible items: health, indexed contents, memory and skipped-file counts, token usage, and pause, resume or reindex controls. |
| `/admin/fold?project=<canonical-id>` | Fold Community: one item | The same page focused on one item. Use an ID returned by the `fold_status` tool. |
| `/admin/chat-meaning` | Search chats by meaning | The switch that embeds chat titles and summaries so agents find chats by meaning, its progress and time left, the model it is built on and the rebuild onto another. Under Memory; Embedding Models links here. |
| `/admin/search` | Chat Index: Chats | The cache behind the sidebar's chat list, and the rebuild that refreshes it. Behind the Advanced toggle. |
| `/admin/search/index` | Chat Index: Search | What agents can search through, and the rebuild for it. |
| `/admin/search/runs` | Chat Index: Recent runs | The last fifty indexing runs, with outcome, duration and counts. |

## Developer

Hidden unless the operator has turned on Advanced or Development. Do not send an ordinary operator to these unprompted.

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/developer` | Developer (hub) | The section's own page: every Developer page under Pages (it has no tiles), or, until Advanced is on, a line saying they are hidden, with the way to Runtime. |
| `/admin/logs` | System Logs | Live-tailing platform log viewer with filters and time ranges (Advanced). |
| `/admin/observe` | Observe | Read-only LLM trace viewer: prompts, tools loaded and token counts per turn (Development). A debug surface: it appears only while `diagnostics.promptCapture` is on, which it is not by default. |
| `/admin/observe/conversations` | Observe: Conversations | Conversation-level diagnostics inside Observe (Development, and `diagnostics.promptCapture`). The same raw-transcript viewer is always at `/debug/sessions`. |
| `/admin/development-testing` | Development Testing | Internal test surfaces: the Viewport card, which prints what the screen reports (heights, viewport units, safe-area insets, display mode, the iPhone status-bar style tag) with Copy and Mark the edges, and switches that tag for a look at each style; and disk-health simulation for exercising the low-disk safeguard (Development). |
| `/admin/voice-harness` | Voice Harness | Standalone voice-chat page for voice-only interaction and diagnostics (Advanced). |

## When a page is not here

Say so in words and ask the operator to update this skill. Do not guess an Admin path: a wrong one 404s in front of them, and the sub-tab routes in particular are not guessable from the page name.

Page-level detail lives in the `ui-*` skills, which the `ui-admin` router dispatches to. This file answers "what is the route"; those answer "how does the page work".
