---
name: ui-admin
description: "Router for the Admin area (/admin). Load when the operator asks about an Admin page whose page skill is not yet known: Branding, Runtime, Accounts, Agent Models, Decision Models, Image Models, Embedding Models, Voice Models, LLM Endpoints, Messaging, Phone lines, Webhooks, Alerts, Sharing, MCP, Vault, API keys, Devices, Engram, Skills, Fold, Search chats by meaning, Chat Index, Resources, Usage or Backups."
tags: [admin, admin-menu, overview, back-to-site, settings, configure, supervise, installation, memory-models, decision-models, judgement-models, large-judgement-models, background-tasks, maintenance]
parent: ui-assistant
metadata:
  player-one:
    emoji: "⚙️"
disable-model-invocation: true
---

# Admin (web UI) -- router

Admin is the second menu: everything the operator configures or supervises about the installation. It replaces the sidebar with its own menu while they are in it, on a shade a little darker than the sidebar's. It starts compact, as an icon rail: the arrow at the top is **Return to app**, then one icon per section (Overview, Installation, AI Providers, Communications, Security, Memory), each named when the pointer rests on it. Overview's icon opens its page; a group's icon opens a small menu beside it with the group's name and its pages, so any page is two presses away, and the icon of the section the operator is in is darker and bolder. The icon at the top left (**Expand menu**) widens it to the full menu, and the menu stays wide or compact as they last left it in this browser, independently of the main sidebar. The full menu's head is a **Return to app** row, which goes back to the main app, and under it the menu's title, **Admin**. Its groups fold: **Installation** and **AI Providers** start open and the rest closed, the group holding the page the operator is on opens by itself, and a group they open or close stays that way in this browser. The page they are on shows in the full text colour and bold, with nothing highlighted behind it. The wide menu resizes by the draggable seam on its right edge, remembered too. The **Help** panel opens by itself beside an Admin page only in a window wide enough for both (1280px and wider); in a narrower window it waits for its button, so the page keeps its room. The main menu keeps the work surfaces (chat, agents, projects, memories, workspaces, contacts, messages, automations).

Every page is its own route, and every tab under a page is a route too, so a link you give the operator opens exactly the view you meant. The site-context marker reads `Admin > <Page>`, so a marker is a location on a specific page.

Every Admin route, including each sub-tab, is listed in the `admin-ui-pages` skill; load it rather than guessing a path. The **Advanced** toggle on the Runtime page reveals Chat Index, System Logs and the Voice Harness, and the **Prompt capture** switch that Observe needs. **Development** mode, also on Runtime, reveals Observe and Development Testing, both hidden on production.

Match the page in front of the operator to its skill -- one hop, not the family:

| Page | Skill | For |
|---|---|---|
| Overview (`/admin`) | -- (info) | the Admin landing page: installation name, runtime state and version, and a directory of every Admin page |
| Resources (`/admin/resources`) | the `ui-system` skill | read-only machine health: memory vs limit, CPU, pressure and history, a storage breakdown per mount, managed browser sessions/processes, top processes |
| Runtime (`/admin/gateway`) | the `ui-gateway` skill | the running runtime: Connection (live status, the addresses, session key and language), Versions, Restart and caches (Flush caches and the single Restart runtime in the app), and Advanced (the Advanced and Development switches, Prompt capture) |
| Tasks (`/admin/background-tasks`, the page titled Background Tasks) | -- (no page skill) | the runtime's scheduled maintenance tasks, one row each with its last and next run, status, and runs, failures and timings this hour and since start, under a Scheduler section that adds them up; **Pause**, **Resume** and **Run now** are the operator's buttons, and the channel health check cannot be paused |
| Branding (`/admin/branding`) | the `ui-site` skill | how the installation looks to everyone: name, description, logo and app icon |
| User (`/admin/user`) | the `ui-site` skill | the operator as their contact card shows them, with Open your contact card (their name, line, picture, timezone and notes for agents live there), and the browser-local theme |
| Usage (`/admin/usage`) | -- (info) | two tabs: **Overview** (token and cost totals, an over-time chart of Tokens, Cost or Messages that opens on Tokens, and breakdowns by model and by agent, over Today, the last 7, 30 or 90 days or All Time; a notice says the figures are estimates, with turns a subscription or plan serves recorded at $0) and **API calls** (`/admin/usage/calls`, one row per call external apps made through the LLM endpoints) |
| Backups (`/admin/backups`) | the `backup-router` skill (the page itself: the `ui-backups` skill) | back up, move or restore the whole instance: the Backup tab, the Restore tab (`/admin/backups/restore`), the Log tab (`/admin/backups/log`), and per-type sections and Import chosen items in its "..." menu |
| Accounts (`/admin/accounts`) | the `ui-providers` skill (the skill keeps its old name) | the accounts with AI providers: sign-in, what each is used for, healing stale models; was Providers, and `/admin/providers` redirects here |
| Agent Models (`/admin/models`) | the `ui-models` skill | model routing for agents (chat, jobs, flows): default chain, effort defaults, rules, simulate, and the web search model |
| Decision Models (`/admin/decision-models`) | the `ui-decision-models` skill | the model the decide tool answers typed questions with when a call names none |
| Image Models (`/admin/images`) | the `ui-images` skill | two tabs: **Generation** (the default image-generation model) and **Vision** (`/admin/images/vision`, the models that describe the images, videos and PDFs agents are sent) |
| Embedding Models (`/admin/embedding-models`) | the `ui-embedding-models` skill | the ordered list of embedding models (the first usable one is used), each with a Test, and the model that turns text into embeddings so text can be compared by meaning; one line links to Search chats by meaning |
| Voice Models (`/admin/voice`) | the `ui-voice` skill | a tab for each voice use, each its own list: **Speech** (`/admin/voice`, spoken replies and narration, with each provider's voice model), **Transcription** (`/admin/voice/transcription`) and **Live calls** (`/admin/voice/calls`, with Fast voice), and on Health and agents (`/admin/voice/health`) the voice checks and each agent's voice; an agent's own voice is set on its page |
| LLM Endpoints (`/admin/endpoints`) | the `ui-endpoints` skill | the OpenAI- and Anthropic-compatible base URLs for external apps, with quickstarts |
| Sharing (`/admin/agent-sharing`) | the `ui-sharing` skill | everything this installation shares (files, public links, chat invites) and agents paired with other installations, in five tabs: Shared by you, Requests (`/admin/agent-sharing/requests`), Shared with you (`/admin/agent-sharing/shared-with-you`), Pairing (`/admin/agent-sharing/pairing`) and People & agents (`/admin/agent-sharing/people`, everybody who talked to an agent here, as contacts) |
| MCP (`/admin/mcp`) | the `ui-mcp` skill | five tabs, each its own address: **Access** (the server address and the key: create, paste or reissue), **Harnesses** (`/admin/mcp/harnesses`, one prompt or the lines by hand for Claude Code, Codex, Cursor, VS Code or another client), **Watch** (`/admin/mcp/watch`), **Permissions** (`/admin/mcp/permissions`, what a harness can do), and **Signed connections** (`/admin/mcp/signed-connections`, the outside services and their MCP servers this installation's agents sign in to) |
| Messaging (`/admin/channels`) | the `ui-messaging` skill | registered messaging and email connections; status, connect and test |
| Phone lines (`/admin/phone-lines`) | the `ui-phone-lines` skill | the telephone lines agents answer and call from: numbers, the URLs for the provider, test, edit, remove, and the recent calls with a link into each call's chat |
| Webhooks (`/admin/webhooks`) | the `ui-webhooks` skill | the addresses outside services post to, one section per kind (agent turns, messages, flow triggers, one-shot, internal): each address to copy, how it checks a caller, a switch and Revoke; making one is the `webhook` tool's (the `webhooks` skill) |
| Alerts (`/admin/alerts`) | the `communication` skill | operator alert rules (how the platform reaches the operator) |
| Vault (`/admin/vault`) | the `ui-vault` skill | searchable encrypted credentials and secure notes, safe metadata, access, rotation, deletion, lock status and migration controls |
| API keys (`/admin/api-keys`) | the `ui-endpoints` skill | two tabs: **LLM endpoints**, the keys external apps use to reach this installation through its LLM endpoints, and **MCP** (`/admin/api-keys/mcp`), harness keys for a coding harness connecting over MCP: create or reissue with the MCP page's key picker, revoke, and see last use |
| Devices (`/admin/devices`) | the `ui-devices` skill | every paired browser and Sidekick computer: pairing requests to approve, Rename, Forget against Revoke, stale housekeeping |
| Skills (`/admin/skills`) | the `ui-skills` skill | the skill catalogue: browse, search, preview, and install a missing dependency. Sits under **Memory** |
| Engram (`/admin/engram`) | the `ui-engram` skill | global Memory Space sleep queue, run history, scheduling, health checks and safety recovery |
| Fold Community (`/admin/fold`) | the `ui-fold` skill | the open-source Fold's server state, global health, indexed contents, memory counts, token usage, search, pause or resume, and indexing controls |
| Search chats by meaning (`/admin/chat-meaning`) | the `ui-chat-meaning` skill | under **Memory**: the switch that embeds chat titles and summaries so agents find chats by meaning, its progress bar with Embedding and the time left, Up to date or Paused with why, the model it is built on and **Rebuild on <model>…**, and what is sent where |
| Chat Index (`/admin/search`) | the `ui-search-index` skill (Advanced) | the sidebar's chat cache, the full-text index behind `context_search`, how to read a running rebuild, and what the rebuild buttons do |
| System Logs (`/admin/logs`) | -- (Advanced) | live-tailing platform log viewer |
| Observe (`/admin/observe`) | -- (development only, and `diagnostics.promptCapture`) | read-only LLM trace viewer: per agent turn, the system prompt, last user turn, tools loaded and token counts. A debug surface -- prompt capture is off by default, and the page is absent until it is switched on. For platform-wide token spend use Usage, not Observe |
| Development Testing (`/admin/development-testing`) | -- (development only) | disk-health simulation for exercising the low-disk safeguard (the `ui-system` skill has the safeguard) |
| Voice Harness (`/admin/voice-harness`) | -- (Advanced) | standalone voice-chat page for voice-only interaction and diagnostics |

Sub-tabs are separate routes throughout: Agent Models has Default (`/admin/models`), Effort (`/admin/models/effort`), Advanced Routing (`/admin/models/routing`), Simulate (`/admin/models/simulate`) and Web Search (`/admin/models/web-search`); Branding is a single page now (`/admin/branding`), its User half having become `/admin/user`; Image Models, Voice Models, Usage, Backups, Alerts, Chat Index, Vault, Sharing, API keys, Engram and Observe have their own too. A link to a sub-tab opens exactly that view.

**Redirects.** `/settings/*`, `/manage/*` and bare paths such as `/skills`, `/usage`, `/devices`, `/backups` and `/debug/logs` redirect permanently into their `/admin/*` home, keeping their sub-path. Use the `/admin/*` form when pointing an operator somewhere.

A question asked from one page about another (a models question from Accounts) just pulls that sibling skill the same way.

Standing rule from the `ui-assistant` skill: the operator can see the page. Don't open by reciting the cards, rows, or toggles on screen -- answer the question, act with your tools, and name only what the page is not currently showing.
