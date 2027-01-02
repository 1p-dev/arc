# UI routes

This page lists every route the web UI serves, where it sits in the menus, what hides its menu row, and which paths redirect. It is the reference behind [Your installation](https://docs.1p.dev/parts/your-installation/).

## How to read this page

The web UI is a single-page React application. Its route table is `ui/src/App.tsx`, and the two menus are one shared tree in `ui/src/components/nav/nav-tree.ts`.

**Two menus.** On the default ribbon (computer and phone), the main work surfaces are Chats, Inbox, Dashboard and the **Settings** panel (the cog), which holds Activity, Agents and data, and a short Admin group; Compact Sidebar still renders `MAIN_NAV` with expandable Dashboard and Manage menus. The Admin menu holds everything you configure or supervise about your installation, and every route under it starts `/admin`. Every Admin group is a link and a group: its heading, and its icon on the compact rail, open the section's hub page (`/admin/installation` and its siblings), which the tree declares as the group's own route.

**Gates hide menu rows, not routes.** Every route below is registered unconditionally, so a URL you have been given always resolves, with one exception, `promptCapture`, noted below. A gate decides whether the menu shows the row for it. There are five:

- `projects`: Projects is enabled on the runtime.
- `concreteProject`: one project is selected rather than All projects, or Projects is switched off entirely.
- `advanced`: the Advanced toggle on Admin > Installation > Runtime (`/admin/gateway`), held per browser in the `aa-dev-mode` cookie.
- `development`: the Development toggle on the same page, held in the `aa-development-mode` cookie. It only appears at all when the UI was built with `VITE_ENABLE_DEVELOPMENT` set to `1` or `true`, so on an ordinary installation these rows are unreachable from the menu.
- `promptCapture`: `diagnostics.promptCapture` is true on the runtime. It is false by default, and Observe reads prompt captures and nothing else, so with it off that row is absent and the route answers with the not-found page rather than an empty viewer. This is the one gate that hides a route as well as a menu row.

A group whose children are all gated off disappears with them. One row, New chat, is marked `hideInDrawer` and so is dropped from the mobile drawer, where the bottom bar carries it instead. The Dashboard row stays in the drawer because its section holds pages the bottom bar does not reach.

**Project scope.** The fixed project entry at the top of the ribbon (or the project selector at the top of Compact Sidebar) scopes most list pages; pressing it opens the Projects list in place of the chat list. Two things depend on it rather than on a gate: `/project` and its tabs redirect to `/dashboard` while the scope is All projects, and so does a blank chat route, which first restores a concrete project. The page itself says `Projects are not available on this gateway.` when Projects is switched off.

**Compact presentation.** A chat route also takes `?presentation=compact`, which renders that one chat with all its widgets and drops the sidebar, top bar and navigation. It is what a native Sidekick window and the browser extension's side panel load, so the chat is the real web UI rather than a second implementation. The flag works on `/chat/<agentId>` and `/chat/<sessionPath>` and is ignored everywhere else. The same URL carries `surface=sidekick-desktop` or `surface=sidekick-browser`, which the window reports through surface presence, and the environment identifiers `os`, `osVersion`, `device`, `app`, `appVersion`, `browser` and `browserVersion`, each trimmed and capped at 64 characters and never credentials. Framing is still refused unless an operator lists an origin in `ui.frameAncestors`, which applies to this route alone.

**Chat settings.** A chat route also takes `?settings=<section>/<page>`, which opens that chat's Chat settings modal on a page, for example `?settings=compaction/history`; `?settings=<section>` opens the section's first page, and the sections are `compaction` (pages `settings`, `history`), `pinned` (`items`, `add`) and `all` (`display`, `messages`). The modal has two areas, This chat and All chats, but the address names a section rather than an area, because section ids are unique across both. A value that names no section, or an empty one, opens This chat's first page, and a section's former ids still open it (`pinned-items`). It is a query and not a path segment because the chat's path is its session key and its depth varies. The modal is open while the parameter is present, opening pushes one history entry so Back closes it, and a page change replaces it. The gear beside the input, the actions menu's "Chat settings..." and a link in the information panel all open it. [The web UI page](../ui/README.md#the-chats-controls-and-the-chat-settings-modal) has its frame.

**ID-bearing routes.** Routes are written exactly as `ui/src/App.tsx` declares them. A `:name` segment is a router parameter you replace with a real id, and a trailing `*` is a splat the page parses itself, so it covers more than one path. The two agent-facing route maps, the `web-ui-pages` and `admin-ui-pages` skills, write the same placeholders in angle brackets, as `/jobs/<jobId>`.

Generated by `scripts/docs/generate-ui-routes.py`, which takes the worktree root as its one argument, and maintained by hand since.

## Main menu routes

14 rows. Sorted by route.

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/` | New chat | `concreteProject` | A fresh chat with the main assistant. |
| `/agents` | Settings > Agents and data > Agents | none | The agent gallery, with a tab per tag. |
| `/apps` | Settings > Agents and data > Apps | none | Every Arc app, one row each: Arc's own and those of the project on screen (every project's in All projects), with where each comes from, Open and an On the menu switch for each app that opens as a page, Arc's own or a project's. |
| `/automations` | Dashboard > Active | none | Jobs, flows and scheduled tasks in one feed. |
| `/cron` | Settings > Activity > Scheduled | none | Scheduled jobs and timers grouped by state, with each job's recent runs and the latest runs across jobs. |
| `/dashboard` | Dashboard | none | Landing page, in tabs: the Board (work in four columns), then Running (status cards, warnings, running and recent work). |
| `/jobs` | Settings > Activity > Jobs | none | The job list, one tab per state. |
| `/manage/active-agents/by-project` | Settings > Activity > Active Agents | none | Live agent conversations, grouped by project, with a stop control. |
| `/manage/contacts` | Settings > Agents and data > Contacts | none | The contacts directory. |
| `/manage/flows` | Settings > Activity > Flows | none | Every flow, grouped by what needs attention, with what starts it and its recent runs; tabs for runs, providers and configs. |
| `/manage/memories` | Settings > Agents and data > Memories | none | Memory Spaces: browse, edit and delete what agents saved. |
| `/manage/teams` | Settings > Agents and data > Teams | none | The teams in the project on screen (every team in All projects or with Projects off), one row a team, with New team. |
| `/project` | Settings > Agents and data > Project | `projects` and `concreteProject` | The selected project: its details, members and resources. |
| `/workspaces` | Settings > Agents and data > Files | none | Workspaces: browse and edit files, upload, and connect cloud storage. |

`/project` is declared as `/project/*`: the page reads the rest of the path itself, and each project tab is listed under Routes with no menu row.

## Admin routes

39 rows, grouped as the Admin menu groups them. Sorted by route within each group.

### Admin landing

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin` | Admin > Overview | none | The Admin landing page: the installation's name, runtime state and version, then every section as a panel with its most-used pages as tiles and the rest listed, each panel's title linking to its hub. |

### Installation

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/background-tasks` | Admin > Installation > Background Tasks | none | The runtime's scheduled maintenance tasks, with each one's last and next run, status, counts and timings, and Pause, Resume and Run now. |
| `/admin/backups` | Admin > Installation > Backups | none | The Backup tab: one backup of the whole instance, to move to another Arc by code or to download. |
| `/admin/branding` | Admin > Installation > Branding | none | The name, logo and app icon everyone sees. |
| `/admin/gateway` | Admin > Installation > Runtime | none | Connection details, live status, the Advanced and Development toggles, cache flush, restart and component versions. |
| `/admin/installation` | Admin > Installation | none | The section's hub page: Resources, Runtime and Usage as tiles, some with a live state, then the section's other pages with their lines under More in <section>. |
| `/admin/resources` | Admin > Installation > Resources | none | Live machine health: memory, CPU, storage, pressure and processes. |
| `/admin/usage` | Admin > Installation > Usage | none | Token and cost usage by provider, model and agent. |
| `/admin/user` | Admin > Installation > User | none | A link to your contact card, where your name, line, picture, timezone and the notes your agents read live, and the theme for this browser. |

### AI Providers

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/accounts` | Admin > AI Providers > Accounts & Pools | none | Your accounts with AI providers, what each is used for, and the order they are tried in. |
| `/admin/ai-providers` | Admin > AI Providers | none | The section's hub page: Accounts & Pools and Routing & Models as tiles, some with a live state, then the section's other pages with their lines under More in <section>. |
| `/admin/harnesses` | Admin > AI Providers > Harnesses | none | Four tabs: Coders (default route: coding agents by project with machine, effective pool or sign-in, optional seat readout, and live chats), Machines (`?tab=machines`), Harnesses (`?tab=harnesses` and `/admin/harnesses/:harness`), and LLM Endpoints (`?tab=endpoints`). |
| `/admin/routing` | Admin > AI Providers > Routing & Models | none | Chat & Rules: the default model order, the Advanced Routing rules (`?section=rules`) and Simulate (`?section=simulate`), which shows the rule and model a request would take without sending it. |
| `/admin/voice` | Admin > AI Providers > Voice | none | Agents: each agent's voice, what happens when you call it, and who turns voice notes into text. `?agent=<id>` opens one agent. |

### Communications

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/agent-sharing` | Admin > Communications > Sharing | none | Everything this installation shares: files other agents work on with yours in a chat, read-only copies of chats for people, public links to a sandboxed agent and chat invites with their links; join requests to answer; the shares it joined; agents paired with other installations (publish, ask from a link, approve with a code, the agents that arrived); and everybody who has talked to your agents from outside. |
| `/admin/alerts` | Admin > Communications > Alerts | none | What the platform contacts you about, and where it arrives. |
| `/admin/communications` | Admin > Communications | none | The section's hub page: Sharing, Connections and Phone lines as tiles, some with a live state, then the section's other pages with their lines under More in <section>. |
| `/admin/connections` | Admin > Communications > Connections | none | The accounts, storage and messaging apps agents can reach: state, connect, reconnect, test, inbound routing and disconnect. |
| `/admin/mcp` | Admin > Communications > MCP | none | The Access tab: the server address and a key (create one, or paste or reissue an existing one, held in the page's memory only) a coding harness connects to this installation with. The other tabs are `/admin/mcp/:tab`. |
| `/admin/phone-lines` | Admin > Communications > Phone lines | none | Telephone lines connected to this installation, and the calls they carried. |
| `/admin/webhooks` | Admin > Communications > Webhooks | none | Inbound webhook endpoints that trigger flows and agents. |

### Security

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/api-keys` | Admin > Security > API keys | none | Two tabs: LLM endpoints (this route), the keys external apps authenticate with to reach the LLM endpoints, and MCP, the harness keys a coding harness uses to reach `/mcp`. Below the LLM endpoints tab's keys, only while there is one, Seat keys made by agents: the machine seat keys an older version made, each ended, with its machine, holder, division, task and why it ended (`ui/src/pages/api-keys/SeatKeysSection.tsx`). |
| `/admin/devices` | Admin > Security > Devices | none | Every browser and Sidekick computer holding a credential: pairing requests to approve (replacing the old row after a reinstall), rename, Forget (it may pair again) or Revoke (banned for good), stale housekeeping, sign this browser out. |
| `/admin/security` | Admin > Security | none | The section's hub page: Vault and Devices as tiles, some with a live state, then the section's other pages with their lines under More in <section>. |
| `/admin/vault` | Admin > Security > Vault | none | Encrypted keys, passwords, bundles and secure notes. Stored values are never shown. |

### Memory

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/engram` | Admin > Memory > Engram | none | The Memory Space sleep coordinator: queue, runs and health. |
| `/admin/fold` | Admin > Memory > Fold | none | Search indexing across Fold items: health, contents and controls. |
| `/admin/memory` | Admin > Memory | none | The section's hub page: Engram, Memory Accounts and Skills as tiles, some with a live state, then the section's other pages with their lines under More in <section>. |
| `/admin/memory/accounts` | Admin > Memory > Memory Accounts | none | Connected Fold and Fold Community server accounts, where memories are kept, what leaves the instance, and whether each is used automatically. |
| `/admin/search` | Admin > Memory > Chat Index | `advanced` | Chat cache and full-text index diagnostics, and the rebuild controls. |
| `/admin/skills` | Admin > Memory > Skills | none | The shared skill catalogue: browse, search and preview. |

### Developer

| Route | Menu | Gate | Page |
|---|---|---|---|
| `/admin/developer` | Admin > Developer | none | The section's hub page: every Developer page with its line under Pages (it has no tiles), or, while Advanced is off, a note that they are hidden with a link to Runtime. |
| `/admin/development-testing` | Admin > Developer > Development Testing | `development` | Internal test surfaces: the Viewport card and disk-health simulation. |
| `/admin/logs` | Admin > Developer > System Logs | `advanced` | Live-tailing log viewer with filters and time ranges. |
| `/admin/observe` | Admin > Developer > Observe | `development` and `promptCapture` | Read-only trace viewer: prompts, tools loaded and token counts per turn. A debug surface: it appears when `diagnostics.promptCapture` is on, and there is nothing to view when it is off. |
| `/admin/voice-harness` | Admin > Developer > Voice Harness | `advanced` | A standalone voice chat page for voice-only use and diagnostics. |

The Admin menu, its compact rail with each section's quick menu, the Admin Overview, the section hub pages and their routes are all rendered from the same tree (`ADMIN_NAV`, with each section's `summary` and its most-used pages marked `common`), so a gated row is absent from all of them at once. Vault is declared as `/admin/vault/*`; its tabs and item routes are listed under Routes with no menu row.

## Routes with no menu row

57 routes. A tab below a page is a route of its own, with its own history entry, so every one of these can be linked, bookmarked and shared. Sorted by route.

| Route | How it is reached | Page |
|---|---|---|
| `*` | Any path that matches nothing above. | The not-found page. |
| `/activity` | The Dashboard messages card, and Open source on a bell entry that came from neither a chat nor a job. | Cross-job activity feed: the operator inbox and agent-to-agent traffic. |
| `/admin/agent-sharing/:tab` | A tab on Admin > Communications > Sharing. | One Sharing tab: `shared-by-you` (also the bare route), `requests`, `shared-with-you`, `pairing` or `people`. A link carrying `?request=` or `?grant=` moves to the tab that holds that row. |
| `/admin/api-keys/mcp` | A tab on Admin > Security > API keys, and the MCP page's Manage keys link. | Harness access (MCP): the keys coding harnesses connect with, and the MCP page's key picker to create or reissue one. |
| `/admin/alerts/:tab` | A tab on Admin > Communications > Alerts. | One Alerts tab: `routing` (also the bare route), `channels` or `history`. |
| `/admin/backups/:tab` | The Restore tab, or a row of the "..." menu on Admin > Installation > Backups. | `restore` (pull a backup by code or drop its files; `?import=<id>` opens that import where it is), or one section: `projects` (Project Bundle), `agents`, `skills`, `flows-jobs`, `workspaces`, `memory-spaces`, `scheduled-tasks`, `contacts`, `chats` or `audit`. |
| `/admin/backups/restore/chosen` | Import chosen items in the Backups "..." menu, and the button on a full restore refused on an instance in use. | Import chosen items: the merge review of a backup into an instance in use, inside the Restore tab. |
| `/admin/engram/history` | A tab on Admin > Memory > Engram. | Past sleep runs and how each ended. |
| `/admin/engram/settings` | A tab on Admin > Memory > Engram. | Sleep scheduling, health checks, each paused Memory Space with Resume now, and the operator-only recovery controls. |
| `/admin/harnesses/:harness` | A per-harness configure view inside the Harnesses tab on Admin > AI Providers > Harnesses. | One harness's full settings view by its name (`claude`, `codex`, `kimi`, `opencode`, `copilot`, `antigravity`). Another harness appears once the routing table has a rule for it. `/admin/harnesses/profiles` redirects to `/admin/routing/profiles`. |
| `/admin/mcp/:tab` | A tab on Admin > Communications > MCP. | One MCP tab: `harnesses` (one prompt or the lines by hand to set up a harness, the Player One skill, clients that run only local servers), `watch`, `permissions` or `signed-connections` (the outside services its agents sign in to). Access is the bare route, and an old link's hash (`#signed-connections`, `#mcp-step-key`, `#mcp-step-harness`, `#mcp-step-watch`) lands on its tab. |
| `/admin/observe/conversations` | A tab on Admin > Developer > Observe. | Conversation-level diagnostics inside Observe. Behind `diagnostics.promptCapture` with the rest of the page; the same raw-transcript viewer is at `/debug/sessions`. |
| `/admin/routing/effort` | A tab on Admin > AI Providers > Routing & Models. | Thinking effort defaults, global and per model. |
| `/admin/routing/other/:otherTab` | A tab under Other Uses on Admin > AI Providers > Routing & Models. | The model order for one use: `images` (creating images), `vision` (describing images and video, reading PDFs), `decisions` (the decide tool), `web-search` or `embeddings` (Memory search). `/admin/routing/other` opens Images. |
| `/admin/routing/profiles` | A tab on Admin > AI Providers > Routing & Models. | Named lists of models that account pools and harnesses share. |
| `/admin/search/index` | A tab on Admin > Memory > Chat Index. | What agents can search through, and the rebuild for it. |
| `/admin/search/runs` | A tab on Admin > Memory > Chat Index. | The last fifty indexing runs with outcome, duration and counts. |
| `/admin/usage/calls` | A tab on Admin > Installation > Usage. | One row per call external apps made through the LLM endpoints. |
| `/admin/vault/*` | Tabs on Admin > Security > Vault, and an item card there. | The Vault tabs `items`, `requests` and `activity`, and one item at `/admin/vault/<itemId>` with `overview`, `requests` and `activity` under it. |
| `/admin/voice/services` | A tab on Admin > AI Providers > Voice. | Services: what speaks, what turns speech into text and how calls work, for every agent. `?open=` with `speaks`, `text`, `fast-calls`, `allowed` or `checks` opens one part. |
| `/admin/voice/you` | A tab on Admin > AI Providers > Voice. | You: how the person in this browser talks and listens. |
| `/agents/:name/*` | An agent card in the gallery. | One agent. Tabs are `info` (the bare route, labelled with the agent's name), `workspace`, `skills`, `settings`, `projects` and `advanced`; Info, Skills, Settings and Advanced take a second segment: Info `role` (the bare tab), `instructions` or `strengths`; Skills `select` (the bare tab) or `import`; Settings `permissions` (the bare tab, except for the reserved Engram agent, whose Settings tab is Models alone), `models`, `voice` or `memory`; Advanced `tools` (the bare tab), `prompt` or `dangerous`. A harness agent (one whose chats run on a coding harness) has no `skills` tab; its Settings sections are `models` (the bare tab, labelled Model), `computer` and `memory`, and its Advanced sections are `tools` (its MCP servers, the bare tab) and `dangerous`. A deep link opens the tab and section it names; older links (`/advanced/permissions`, `/advanced/models`, `/advanced/voice`, `/advanced/memory`, `/skills/strengths`, `/info/agents`) are rewritten to their new place. |
| `/agents/all` | **All agents** in the agent gallery's **...** menu. | `ALL-AGENTS.md`, the instructions loaded for every agent on the site, and below it `HARNESS-AGENTS.md`, the practices every harness agent is handed. |
| `/agents/tag/:tag` | A tag tab on the agent gallery. | The agent gallery filtered to one tag. |
| `/apps/arc/:name` | Open on a row of Settings > Agents and data > Apps, and on the ribbon (or its own row in Compact Sidebar's main menu, after Manage) once the operator places the app as a Page (the switch on that row). | One of Arc's own apps in a sandboxed frame under its title (`ui/src/pages/AppPage.tsx`). The page's query goes on to the app: `?chat=<sessionKey>` tells the live arc (`arc-live`) which arc to show. |
| `/apps/project/:projectId/:name` | Open on a project's app's row of Settings > Agents and data > Apps, and on the ribbon (or in Compact Sidebar's main menu) once placed as a Page (A-1126-04). | A project's app, as `/apps/arc/:name` shows one of Arc's own, held to its own project whatever project is selected. A project id in any other shape than the store's opens nothing. |
| `/automations/:view` | A feed tab on the Active page. | One feed of the Active page: `overview`, `active`, `completed` or `failed`. |
| `/chat/*` | The composer, the sidebar chat list, and any link an agent writes. | One chat. A single segment is an agent id and opens a blank chat with that agent, even when the selected project does not hold it; three or more segments starting with `agent` are a saved session. |
| `/connect-device` | The Sidekick companion opens it in the default browser during sign-in, and the Sidekick browser extension in an ordinary tab of that browser. It renders outside the app shell, behind the normal login. | Sidekick's consent step: approve connecting the named computer or browser to this installation, then hand back a one-time code. The extension's return is this same page with the code in its query ("Sidekick is signing in") until the extension closes the tab; a session the instance no longer holds is signed in again on the page itself. |
| `/sidekick`, `/sidekick/:agentId`, `/sidekick/:agentId/:sessionId` | The Sidekick companion's side panel web view, with `presentation=sidebar`, and the frame inside the Sidekick browser extension's side panel. Outside the app shell; reached nowhere else in the site. | The desktop side panel: the last-used agent, one agent's chats, or one chat, with the site's agent and project pickers around the ordinary chat. Framed by the extension it offers no pin, its close asks the extension to close the browser's side panel, and it follows the person's tabs, a chat per tab. |
| `/sidekick/view` | Opened by the panel in a new window, which the companion turns into a native viewer window; `presentation=viewer`. | One file or image in the site's viewer, full bleed, with Download and Open in browser. |
| `/read/:token` | A read-only copy's link, for a copy stored as open only to people signed in to this instance (a choice taken out before release, 16 Nov 2026: copies made now are open to anyone with the link), sends a reader here when they carry no session for it. It renders outside the app shell, behind the normal login. | Asks for the copy's one-time code on the person's own connection and leaves for the copy's page, which sets a cookie for that copy alone. |
| `/cron/:jobId` | A job row on the Scheduled page. | One scheduled job's page: its facts, its runs and what it does. |
| `/cron/:jobId/:runTs` | A run in Recent runs, a failing job's notice, or the Dashboard. | A scheduled job's page with that past run opened. |
| `/debug/sessions` | By URL only. | The conversation inspector: raw sessions as the runtime stores them. |
| `/jobs/:jobId/*` | A job row on the Jobs page, or a link an agent writes. | One job. Tabs are `team` (the default), `tasks`, `plan`, `files`, `messages`, `activity` and `projects`; the Team tab takes a further task id and an optional session id. |
| `/jobs/view/:view` | A state tab on the Jobs page. | One job state. Slugs are `all`, `active`, `needs-input`, `paused`, `completed`, `failed`, `cancelled`, `archived` and `working`, the last of which has no tab and exists for the server-side counts. `/jobs` is All. An unknown slug falls back to All rather than failing. |
| `/manage/active-agents/by-project/:projectId` | A project group on the Active Agents page. | Live agent conversations in one project. |
| `/manage/flows/:runId` | A run row on the Flows page, a flow's page or the Dashboard. | One flow run: a summary, then the live visualiser beside its facts, inputs, result and event log. |
| `/manage/flows/configs` | A tab on the Flows page. | Shared flow and provider configuration files. |
| `/manage/flows/flow/:workspaceId/:flowName` | A flow row on the Flows page, or a step that calls another flow. | One flow's page: what needs attention, its triggers, its accepted build and acceptance tests, its latest runs. |
| `/manage/flows/flow/:workspaceId/:flowName/:tab` | A tab on a flow's page. | One tab of a flow's page: `runs`, `definition` (steps, lint and requirements) or `projects`. |
| `/manage/flows/library` | A tab on the Flows page. | The flow list. With `?flow=<name>&ws=<id>` it redirects to that flow's page. |
| `/manage/flows/providers` | A tab on the Flows page. | Shared trigger provider configuration for flows. |
| `/manage/flows/runs` | A tab on the Flows page. | Every flow run, live ones first. |
| `/manage/memories/:slug` | A Memory Space card on the Memories page. | One Memory Space, on its Readme tab. |
| `/manage/memories/:slug/:tab` | A tab inside one Memory Space. | One tab of a Memory Space: `read`, `write`, `files`, `fold`, `access`, `sleep` and, when Projects is on, `projects`. |
| `/manage/teams/:teamId` | A team's row, or Open in its menu, on the Teams page; New team opens the new team here. | One team, on its first tab, labelled with the team's name: the team with Edit team, its description and projects, its members as rows with Add member, and a small read-only chart beside them. The team and its members are edited in sheets. |
| `/manage/teams/:teamId/:tab` | The Projects tab on a team's page, or Change beside the team's projects. | `projects`, when Projects is on: the projects the team is in. Any other segment, `members` (the old Members tab) included, and `projects` with Projects off, goes to the team's first tab. |
| `/project/*` | A tab on Settings > Agents and data > Project. | The project tabs. `/project` is Overview; the rest are `/project/agents`, `/project/automations` with `flows` and `scheduled-tasks` under it, `/project/manage` (Resources: contact lists) with `team` (Teams) and `skills` under it, `/project/knowledge` with `workspaces` and `fold-sources` under it, `/project/instructions` and `/project/advanced`. |
| `/search` | The search pill on the new-chat page, the search button at the top right, or Ctrl+K. | Cross-index search over jobs, agents, chats and files. |
| `/test-bootstrap` | By URL only. It renders outside the app shell, so there is no menu or header. | The first-run bootstrap chat, rendered outside the app shell. |
| `/test-voice` | By URL only. | A voice test page. |
| `/trash` | The Trash icon in the ribbon's bottom zone (or beside the user card in Compact Sidebar), shown while Trash holds something. | Deleted chats: preview, restore or delete for good. |
| `/workspaces/:workspaceId` | A workspace card on the Files page. | One workspace: browse, preview, search, upload, download and edit its files. |
| `/workspaces/agent` | A type tab on the Files page. | The workspace list filtered to agent-owned workspaces. |
| `/workspaces/all` | A type tab on the Files page. | The workspace list, unfiltered. |
| `/workspaces/job` | A type tab on the Files page. | The workspace list filtered to job-owned workspaces. |
| `/workspaces/manual` | A type tab on the Files page. | The workspace list filtered to workspaces a person made. |

## Redirects

A redirect replaces the history entry rather than adding one, so the Back button does not bounce between the old path and the new. Sub-paths are preserved: `/manage/vault/requests` lands on `/admin/vault/requests`, not on the Vault default tab.

### Permanent map (62 paths)

Declared in `ui/src/lib/legacy-routes.ts` and registered twice each, for the path itself and for everything under it. These paths are in shipped skills, in links agents have already written into transcripts, and in bookmarks, so they are kept indefinitely.

| Old path | New path |
|---|---|
| `/admin/backups/import` | `/admin/backups/restore` |
| `/admin/backups/imports` | `/admin/backups/restore` |
| `/admin/maintenance` | `/admin/gateway` |
| `/admin/memory-models` | `/admin/routing/other/embeddings` |
| `/admin/providers` | `/admin/accounts` |
| `/admin/site` | `/admin/branding` |
| `/backups` | `/admin/backups` |
| `/debug/logs` | `/admin/logs` |
| `/devices` | `/admin/devices` |
| `/manage/alerts` | `/admin/alerts` |
| `/manage/endpoints` | `/admin/harnesses?tab=endpoints` |
| `/manage/engram` | `/admin/engram` |
| `/manage/fold` | `/admin/fold` |
| `/manage/messaging` | `/admin/connections` |
| `/admin/channels` | `/admin/connections` |
| `/manage/observe` | `/admin/observe` |
| `/manage/system` | `/admin/resources` |
| `/manage/vault` | `/admin/vault` |
| `/manage/webhooks` | `/admin/webhooks` |
| `/settings` | `/admin/branding` |
| `/settings/appearance` | `/admin/branding` |
| `/settings/development-testing` | `/admin/development-testing` |
| `/settings/fold` | `/admin/fold` |
| `/settings/gateway` | `/admin/gateway` |
| `/settings/images` | `/admin/routing/other/images` |
| `/settings/models` | `/admin/routing` |
| `/settings/providers` | `/admin/accounts` |
| `/settings/search` | `/admin/search` |
| `/settings/site` | `/admin/branding` |
| `/settings/vault` | `/admin/vault` |
| `/admin/routing/other/voice` | `/admin/voice/services` |
| `/admin/voice/calls` | `/admin/voice/services?open=allowed` |
| `/admin/voice/health` | `/admin/voice/services?open=checks` |
| `/admin/voice/transcription` | `/admin/voice/services?open=text` |
| `/settings/voice` | `/admin/voice/services` |
| `/skills` | `/admin/skills` |
| `/usage` | `/admin/usage` |
| `/voice` | `/admin/voice-harness` |
| `/admin/endpoints` | `/admin/harnesses?tab=endpoints` |
| `/admin/models/effort` | `/admin/routing/effort` |
| `/admin/models/routing` | `/admin/routing?section=rules` |
| `/admin/models/simulate` | `/admin/routing?section=simulate` |
| `/admin/models/web-search` | `/admin/routing/other/web-search` |
| `/admin/models` | `/admin/routing` |
| `/admin/images/vision` | `/admin/routing/other/vision` |
| `/admin/images` | `/admin/routing/other/images` |
| `/admin/embedding-models` | `/admin/routing/other/embeddings` |
| `/admin/routing/other/voice/transcription` | `/admin/voice/services?open=text` |
| `/admin/routing/other/voice/calls` | `/admin/voice/services?open=allowed` |
| `/admin/routing/other/voice/health` | `/admin/voice/services?open=checks` |
| `/admin/decision-models` | `/admin/routing/other/decisions` |
| `/admin/judgement-models` | `/admin/routing/other/decisions` |
| `/admin/harnesses/profiles` | `/admin/routing/profiles` |
| `/admin/backups/audit` | `/admin/backups/log` |
| `/settings/images/vision` | `/admin/routing/other/vision` |
| `/settings/models/effort` | `/admin/routing/effort` |
| `/settings/models/routing` | `/admin/routing?section=rules` |
| `/settings/models/simulate` | `/admin/routing?section=simulate` |
| `/settings/models/web-search` | `/admin/routing/other/web-search` |
| `/settings/voice/transcription` | `/admin/voice/services?open=text` |
| `/settings/voice/calls` | `/admin/voice/services?open=allowed` |
| `/settings/voice/health` | `/admin/voice/services?open=checks` |

### Declared elsewhere

| Old path | New path | Declared in |
|---|---|---|
| `/admin/branding/user` | `/admin/user` | `ui/src/App.tsx` |
| `/admin/vault` | `/admin/vault/items` | `ui/src/pages/Vault.tsx` |
| `/agents/<name>/chat` | `/chat/<agentId>` | `ui/src/pages/AgentDetail.tsx` |
| `/manage/active-agents` | `/manage/active-agents/by-project` | `ui/src/App.tsx` |
| `/projects and anything under it` | `/project` | `ui/src/App.tsx` |

## Related

- [Web UI architecture](../ui/README.md)
- [Projects](../subsystems/projects.md)
- [Agents and Forge](../subsystems/agents.md)
- [Jobs and orchestration](../subsystems/jobs.md)
- [Vault](../subsystems/vault.md)
- [Configuration keys](configuration.md)
- [Your installation](https://docs.1p.dev/parts/your-installation/)
