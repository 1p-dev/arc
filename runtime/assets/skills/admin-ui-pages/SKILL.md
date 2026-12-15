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

All 19 retired AI Providers routes (`/admin/providers`, `/admin/models*`, `/admin/images*`, `/admin/voice*`, `/admin/decision-models`, `/admin/judgement-models`, `/admin/embedding-models`, `/admin/memory-models`, `/admin/harnesses/profiles`, `/admin/endpoints`, `/settings/models*`, `/settings/images*`, `/settings/voice*`) redirect permanently to their exact tab below. Link these canonical routes:

| Route | Page | What the operator does here |
|-------|------|------------------------------|
| `/admin/ai-providers` | AI Providers (hub) | The section's own page: Accounts & Pools and Routing & Models as big tiles (Accounts & Pools says when accounts need signing in again), then Harnesses under More in AI Providers. |
| `/admin/accounts` | Accounts & Pools | Connect AI providers (OAuth, API key, custom endpoint, CLIProxyAPI router), drag accounts in one flat **Default Pool**, create optional pools (`+ New pool`) with capability switches and strategy, manage router connections, and control Used for / Turn off. |
| `/admin/routing` | Routing & Models: Chat & Rules | Default model strategy (`Auto`, chain, or `Follow Default Pool order`), Advanced Routing rules (`?section=rules`, including optional `pool` and `project` conditions), and Simulate + **"What decides?"** resolution trace (`?section=simulate`). |
| `/admin/routing/effort` | Routing & Models: Effort | Installation-wide thinking defaults, global and per-model. An explicit chat setting still wins. |
| `/admin/routing/profiles` | Routing & Models: Profiles | Shared named lists of models (with Switch account / Wait at a limit) used by Account Pools and Harnesses. |
| `/admin/routing/other/images` | Routing & Models: Images | Three-tier ordered list of image-generation models (direct and `via CLIProxyAPI` accounts in pool order). |
| `/admin/routing/other/vision` | Routing & Models: Vision & PDFs | Three-tier ordered lists for image description, video description and PDF reading. |
| `/admin/routing/other/voice` | Routing & Models: Voice & Audio (Speech) | Spoken replies, narration, `audio_say` and chained-call speaking order, with each provider's voice model. An agent's own voice wins. |
| `/admin/routing/other/voice/transcription` | Routing & Models: Voice & Audio (Transcription) | File transcription order for voice notes, recordings and attachments, plus Listening on calls for chained calls. |
| `/admin/routing/other/voice/calls` | Routing & Models: Voice & Audio (Calls) | Call mode, Realtime list, call provider switches, and read-only table of each agent's voice and call setup. |
| `/admin/routing/other/voice/health` | Routing & Models: Voice & Audio (Health) | Voice tunnel and provider connectivity checks. |
| `/admin/routing/other/decisions` | Routing & Models: Decisions | Three-tier ordered list of models the `decide` tool uses when a call names none, with Test. |
| `/admin/routing/other/web-search` | Routing & Models: Web Search | Three-tier ordered list of search providers for `web_search` (each running on its provider's connection). |
| `/admin/routing/other/embeddings` | Routing & Models: Memory search | Three-tier ordered list of embedding models with Test; existing indexes keep the model they were built on. |
| `/admin/harnesses` | Harnesses: Coders | Four tabs: **Coders** (this route: coding agents by project, inline machine and pool pickers, effective payer, optional seat readout, live chats), **Machines**, **Harnesses**, and **LLM Endpoints** below. |
| `/admin/harnesses?tab=machines` | Harnesses: Machines | Paired computers harnesses run on, optional per-machine seat limits, and machine-signed-in Antigravity sign-ins. |
| `/admin/harnesses?tab=harnesses` | Harnesses: Harnesses | Fallback defaults across endpoint-routed harnesses and Antigravity's link to Machines; per-harness configure views live at `/admin/harnesses/<harness>` (`claude`, `codex`, `kimi`, `opencode`, `gemini`, `copilot`, `antigravity`). |
| `/admin/harnesses?tab=endpoints` | Harnesses: LLM Endpoints | OpenAI-compatible and Anthropic-compatible endpoints external apps call for raw model access; keys live on **API keys** under Security. |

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
| `/admin/memory` | Memory (hub) | The section's own page: Engram, Memory Accounts and Skills as big tiles, then the other Memory pages under More in Memory. |
| `/admin/engram` | Engram: Overview | The memory sleep coordinator: what is queued, what is running, and whether it is healthy. |
| `/admin/engram/history` | Engram: History | Past sleep runs and how each ended. |
| `/admin/engram/settings` | Engram: Settings | When sleep runs, its health checks, and the operator-only recovery controls: clear a safety cooldown early, and re-enable a safety-locked coordinator. Overview shows that state; only here can it be changed. |
| `/admin/memory/accounts` | Memory Accounts | This instance's built-in chat index and bundled Fold Community, plus added Fold and Fold Community server accounts: **+ Add account**, where memories are kept, what leaves the instance, automatic-use switch, **Connect a memory**, **Test** and **Remove**. |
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
