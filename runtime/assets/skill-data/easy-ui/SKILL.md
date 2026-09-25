---
name: easy-ui
description: "Tour of the Easy UI: sidebar navigation, every main page, what the user does on each, and how pages link together. Read this to answer 'how do I ...?' questions or to guide a user to the right place in the interface."
metadata:
  easy:
    emoji: "🧭"
disable-model-invocation: true
---

# The Easy interface

The Easy UI is a single-page web app. The global header holds project scope, search and status controls; the left sidebar holds navigation and recent sessions; the main area shows the active page. The whole UI updates live over a persistent connection, so you rarely need to refresh.

## Header and sidebar layout

When Projects is enabled, the global header's project control owns app-wide browsing scope. Its first option is **All projects**, followed by concrete projects; the global choice persists across pages and reloads. A concrete project narrows project-aware lists and is used for project-owned writes. **All projects** broadens those lists, turns the selector dark red with white text, hides **New chat** and **Project**, and disables project-required actions until one project is chosen. The provider menu carries **Background services** as its own tab beside the provider accounts, with a live in-flight count; accounts the operator has switched off take no tab there. Background services' **Memory indexing** row links to `/admin/fold`; this is a live gauge, while the Fold page carries persisted per-item usage. The separate Resources gauge opens a read-only summary: Memory, CPU, Disk, Managed browsers and Top processes each link to that section of the Resources page, while its global activity rows seed **All projects** in their destinations. The sidebar is grouped into top-level entries and a single flat **Manage** expander. Everything the operator configures or supervises lives in a separate **Admin** menu instead, reached from the account card at the bottom of the sidebar (and the fourth slot of the phone bottom bar); Admin replaces the whole sidebar with its own dark menu while open, and **Back to site** at its head returns. Below the main sidebar nav sits an independent **agent scope switcher** and recent chats grouped by day. In **All projects**, those chats come from every project and keep the ordinary Folders → Pinned → Recent shape: every active project's folders side by side in the Folders area with no project headings, and pins from everywhere in the pinned area; filing a chat into a folder still files it inside its own project. Existing chat links remain usable without leaving global scope; a blank or start-chat route restores the last valid concrete project (or Default Project). A chat row's **Hide** action removes it from the sidebar without deleting it; Search can reopen it, and the open chat's actions then offer **Unhide**.

### Top level

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **New chat** | `/` or a single-agent `/chat/*` route | The blank conversation surface: a large greeting asking how the agent can help, with the agent's name as a click-target that opens a searchable, usage-ranked picker, and a carousel of example prompts below the composer. Clicking the centre prompt drops it into the composer without sending; clicking a side one brings it to the centre, and hovering pauses it. On a passthrough chat the greeting names the live model instead, and attachments, voice messages, speak-back and calls are hidden because passthrough has no tools to serve them. It is hidden in **All projects**; opening a blank/start-chat route restores the last valid concrete project (or Default Project) before the page appears. Existing session-shaped chat routes remain reachable and preserve global scope. |
| **Dashboard** | `/dashboard` | Landing dashboard: active work, recent agents and quick actions. The live Agents figure opens the Active agents monitor. An alert row appears above the agents when a provider account's sign-in has died and can no longer refresh; it names the accounts and opens the Providers page to reconnect. |
| **Automations** | `/automations` | Overview of active + recent automations. Expands to **Active** (`/automations`), **Flows** (`/manage/flows`), **Jobs** (`/jobs`), and **Scheduled** (`/cron`). Project-aware lists follow the global project dropdown; legacy `scope=all` links seed its global choice. Cards link into the specific run, flow or job. |

### Manage (expander)

One flat list, two levels deep at most. This is the work you do with the platform; configuring the platform itself is in [Admin](#the-admin-menu).

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Agents** | `/agents` | Gallery in the global project scope, with draggable non-empty tag tabs and counts that follow the same scope; overflow tabs move into the **...** menu. **New agent** requires a concrete project and is disabled in **All projects**. Click an agent to open its detail page (`/agents/:name`). |
| **Active agents** | `/manage/active-agents/by-project` | Live conversation cards in the global project scope. A legacy `?scope=all` link seeds the grouped global view. Filter by project or agent, watch the latest reply move, open the exact chat, or stop the run without deleting the conversation. |
| **Project** | `/project` | Manages the currently selected concrete project through Overview, Agents, Automations, Resources, Knowledge, Instructions and Advanced. It is hidden in **All projects**, and direct `/project/*` navigation returns to the Dashboard. Switch, pin, manage or create projects from the header selector. Feature-gated: shows only when Projects is enabled. |
| **Memories** | `/manage/memories` | Saved long-term memories, grouped by Memory Space. Each Space has a Fold tab at `/manage/memories/<slug>/fold` for health, indexed contents, memory counts, token usage, search, pause or resume, and indexing controls. |
| **Files** | `/workspaces` | The menu row reads **Files**; the space it lists is still a workspace, and the page opens with a short note explaining that. List of all workspaces (default + agent + named). Create, delete, pin, connect cloud storage, and follow a Fold summary to the global Fold page. |
| **Contacts** | `/manage/contacts` | Contacts directory. |

## The Admin menu

Admin owns everything you configure or supervise about the installation. It is a separate menu, not a section of the main one: entering it replaces the sidebar with a dark menu of the same shape, and **Back to site** at its head returns. It is always expanded (it never collapses to an icon rail) and one group is open at a time. The **Help** panel is open by default here, with a tab on the right border to reopen it once closed.

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Overview** | `/admin` | The Admin landing page: installation name, runtime connection state and version, then every Admin page grouped as the menu groups them. |

**Installation**

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Resources** | `/admin/resources` | Read-only live resource monitor — memory vs the machine's limit, CPU, a storage breakdown per watched mount showing what is filling it, pressure state and history, managed browser sessions/processes with their combined private memory and recent automatic releases, and the top individual processes by memory. Where to look when "is my machine overloaded?". |
| **Runtime** | `/admin/gateway` | Connection details, session key and language, live connection status, and Restart Runtime. |
| **Branding** | `/admin/branding` | Installation identity (name, description, display logo, app icon) and colours: what everyone sees. The Advanced and Development toggles, Flush Caches, Restart Runtime and component versions are on **Runtime**, not here. |
| **User** | `/admin/user` | A link to the operator's contact card in Contacts, where their name, line and picture are edited, plus the browser-local light/dark theme. Was a tab on Branding; the old `/admin/branding/user` redirects here. |
| **Usage** | `/admin/usage` | Token and cost usage, broken down by model and by agent, over rolling windows (Today, last 7 / 30 / 90 days, all time). Its **API calls** tab (`/admin/usage/calls`) lists the individual calls external apps made through the LLM endpoints. Use to answer "where is the spend going?". |
| **Backups** | `/admin/backups` | Snapshot / restore platform state. Create a backup, browse previous ones, download, restore. |

**Models**

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Providers** | `/admin/providers` | Connect LLM providers (secure key entry / OAuth / CLI / custom endpoint), order them, and turn an individual account off for a while -- or until turned back on -- without signing it out. API keys are stored in the encrypted vault and profiles hold native references. |
| **Agent Models** | `/admin/models` | The Model Router. Five sub-tabs, each its own route: Default (`/admin/models`), Effort (`/admin/models/effort`), Advanced Routing (`/admin/models/routing`), Simulate (`/admin/models/simulate`) and Web Search (`/admin/models/web-search`, the model agents search the web with). |
| **Image Models** | `/admin/images` | Two tabs, each its own route: Generation (`/admin/images`, the model that creates new images) and Vision (`/admin/images/vision`, the model that describes images agents are sent), separate from the Agent Models chain. Providers not connected are greyed out. |
| **Embedding Models** | `/admin/embedding-models` | The installation's default embedding model: the model that turns text into embeddings, so text can be compared by meaning. A pick saves at once. `/admin/memory-models` redirects here. |
| **Voice Models** | `/admin/voice` | Two tabs, each its own route: Models (`/admin/voice`, the installation's voice models for spoken replies, narration, file and live-call transcription and Fast voice, one pick per voice provider) and Health and agents (`/admin/voice/health`, the voice checks and each agent's voice). An agent's own voice is set on its page. |
| **Judgement Models** | `/admin/judgement-models` | The model the judge tool asks typed questions with, answered with probabilities, when a call names none; or Automatic. Providers not connected are greyed out. |
| **LLM Endpoints** | `/admin/endpoints` | Private OpenAI-compatible and Anthropic-compatible endpoints for external apps. The keys they authenticate with are on **API keys**, under Security. |

**Communications**

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Agent Sharing** | `/admin/agent-sharing` | Share an agent with another Easy installation or open one to the public, approve requests with a code, and see who has access and who has talked to your agents. The `ui-agent-sharing` skill has it tab by tab. |
| **MCP** | `/admin/mcp` | Connect a coding harness (Claude Code, Codex, Cursor, VS Code) to Easy in three steps: a key (create, paste or reissue), the harness with one prompt that has it set itself up or the lines by hand, and the watch line. What a harness can do sits in a closed panel. |
| **Messaging** | `/admin/channels` | Messaging channels (Telegram, Slack, WhatsApp, email, Discord, Signal, iMessage, LINE, in-app). Connect or disconnect channels, test, route urgency tiers, see inbound / outbound activity. |
| **Phone lines** | `/admin/phone-lines` | The telephone lines agents answer and call from: numbers, the model and webhook URLs to copy into the provider, Test, Edit and Remove, and the recent calls with Open chat and Hang up on a live one. A new line is registered by asking the assistant. |
| **Webhooks** | `/admin/webhooks` | Inbound webhook endpoints that trigger flows / agents. |
| **Alerts** | `/admin/alerts` | Operator alert rules — how the platform reaches the operator. Its tabs are routes: `/admin/alerts/channels`, `/admin/alerts/history`. |

**Security**

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **API keys** | `/admin/api-keys` | The keys external apps use to reach this installation's LLM endpoints, and, on its MCP tab (`/admin/api-keys/mcp`), the harness keys a coding harness (Claude Code, Codex, Cursor) uses to connect over MCP. Create with an optional expiry, revoke, and see last use; the full key is shown once, at creation. A harness key is made or reissued with the MCP page's key picker, which then shows how to connect with it. |
| **Vault** | `/admin/vault` | Search and manage encrypted API keys, private keys, passwords, bundles and secure notes. Shows safe metadata, created/updated dates, access, status and deletion controls, never stored values. |
| **Devices** | `/admin/devices` | Paired devices — pair a new one or revoke access. |

**Memory**

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **Skills** | `/admin/skills` | Skill catalogue with search. Browse every skill on the platform, see its description, enable / configure skills that need credentials. |
| **Engram** | `/admin/engram` | The Engram memory coordinator — Memory Space sleep status, run history and transcripts, scheduling, health checks and recovery. |
| **Fold** | `/admin/fold` | Global overview across accessible Fold items: health, indexed contents, memory counts, token usage, search, pause or resume, **Index changes**, and confirmed full re-index. |
| **Chat Index** *(Advanced)* | `/admin/search` | The sidebar's chat list cache and what agents can search, plus rebuild controls. |

**Developer** — gated by the Advanced and Development toggles on Runtime.

| Entry | Route | What the user does here |
|-------|-------|------------------------|
| **System Logs** *(Advanced)* | `/admin/logs` | Live-tailing platform log viewer with filters and historical time ranges. |
| **Observe** *(development mode, and `diagnostics.promptCapture`)* | `/admin/observe` | Read-only LLM trace viewer — per agent turn, the system prompt, last user turn, tools loaded, and token counts — plus a Conversations diagnostics view. A debug surface: prompt capture is off by default, and the page appears once it is switched on. |
| **Development Testing** *(development mode)* | `/admin/development-testing` | Internal test surfaces. |
| **Voice Harness** *(Advanced)* | `/admin/voice-harness` | Standalone voice-chat page. Regular voice usage sits inline in chat; this is the dedicated page for voice-only interaction and diagnostics. |

## Other pages

Routes not in the sidebar but reachable from the UI:

| Route | What it is |
|-------|-----------|
| `/agents/new` | **Agent Forge** — create a new agent for a concrete project. In **All projects**, choose one project first. |
| `/agents/:name/*` | **Agent detail** — the agent's profile, skills, workspace, tasks, project memberships, and Advanced settings (tool list, voice config, prompt config, memory access, danger-zone delete). The Projects tab adds or removes an ordinary agent from projects; required agents are managed by the project invariant. No Chat tab: chatting with the agent is on the main chat surface, and opening the agent scopes the sidebar to it. |
| `/jobs/:jobId` | **Job detail** — plan, team, runs, tasks, messages, activity, and per-task session transcripts. Approve or reject planned tasks here. |
| `/workspaces/:workspaceId` | **Workspace files** — one workspace with Files, Cloud sync, Knowledge and optional Projects tabs. Knowledge shows its Fold identity and links to the specific item on `/admin/fold`. |
| `/manage/flows` | **Flow library** — every FLOW.md the runtime knows about. **Run** on a flow whose accepted build declares an `## Entry Point` opens a prompt for those parameters and starts the run with the values typed in; the flow configs table offers the same Run and the same prompt. A flow with no Entry Point runs on one click. A run the runtime refuses keeps the prompt open and shows the refusal, which names the fields that are wrong. A flow compiled before the Entry Point schema existed records none, so Run offers a recompile message instead of a prompt and a direct start is refused; its trigger still fires normally, and recompiling restores the prompt. |
| `/manage/flows/:runId` | **Flow run detail** — live visualiser + right rail with run metadata, source/build traceability, inputs, progress, saved result, and event log. Events and step rows pan the preview pane to the matching card when step information is available. |
| `/search` | Cross-index search in the global project scope, including chats hidden from the sidebar. Its `scope` query selects result type rather than project scope; legacy `projects=all` seeds **All projects**. Open a hidden chat here and use **Unhide** in its chat actions to return it to the sidebar. |
| `/trash` | **Trash** — deleted chats follow the global project scope and group by project in **All projects**. Preview, restore individually or in bulk, or delete permanently; linked child chats are handled with their parent. Opened from the Trash control beside the sidebar's account footer. |
| `/settings/*`, `/manage/vault`, `/skills`, `/usage`, `/devices`, `/backups`, `/debug/logs` | Legacy paths. All permanently redirect into the matching `/admin/*` page, keeping their sub-path. |

## The chat page in detail

The chat page is the default and the one the user spends most time on.

- **Chat controls** float at the top-left of the conversation and take no space from the transcript. An **information** button (the *i* icon) opens the chat's details — its title, the agent it's with, when it was created, how many agents are taking part, the last message's age, the message count, and the model — with a pencil to rename. A **Preview** button opens the right-hand pane on any chat that has one, and pressing it again re-opens a pane that was dragged shut. A **more** button (vertical dots) opens rename, fork, pin / unpin, **Hide from sidebar** or **Unhide**, **Move to folder** and **Move to project**, and in a chat with messages between agents **Team messages** (**Show**, **Compact**, **Hide**). A chat moves to another project with its whole team, the lead and every helper chat, and the confirmation says so ("Chat and 3 team chats moved to project"). In a chat another installation started with one of your shared agents it also offers **Invite to this chat**; the `ui-agent-sharing` skill has what the link does. When the chat has subagent chats, it also has a separate toggle to show or hide them inline. Hiding does not delete the chat, change its URL or remove it from Search.
- **Composer** at the bottom — a floating rounded pill on desktop; on a phone (and in squeezed side chats) a flat bar docked to the bottom edge. Type and send; slash commands live here (`/model` to switch model for this session, `/verbose`, etc.). Drafts persist per chat, so leaving and returning restores unsent text; sending clears it. A long text paste becomes a **Pasted text** card attached to the message instead of flooding the input — click it to preview, or its pencil moves the text into the input for editing.
- **Model and effort chip** — in the composer's control row, a split chip appears once the chat's model resolves: the model-name zone opens the full multi-column model picker (the chosen provider, model or Default row carries a green check; models whose context window can't hold this conversation are disabled; picking a model from another provider or family warns once, and a second click commits), and the adjoining effort zone — shown for models with a controllable effort level — opens a small level menu, where the level the routing entry sets for this model is tagged "route" beside the catalogue's "default" (a level picked here wins over both); with nothing picked the chip shows the level the next turn will actually run, as the runtime resolved it, not a guess from the model's default. When the chat is running on a fallback the chip's label is the model that is serving, with the chosen model in its tooltip and an amber triangle beside it. Beside it a **context gauge** shows how full the context window is and opens a reviewed confirmation offering **Compact now** or **New chat**; the picker's "Compaction needed" row opens the same one. The dialog weighs the cost (the summary becomes what the assistant works from, so older detail may be paraphrased) and suggests the better move where one applies: have the assistant write up what the thread taught as a skill, then start fresh.
- **A send that fails** before it reaches the queue puts the message back in the composer, so the text is never lost to a failed attempt.
- **While the agent is replying** — a **Stop** button appears and send becomes **Add to queue**: queued messages stack in a panel above the composer (Enter queues too). A queued message — typed, with attachments, or a short voice note — can steer the *running* reply rather than waiting for the next turn, and its row says which it will do. A send that can never be delivered (the chat's agent no longer exists) says that on its row, with the way out. The panel itself pauses and resumes the whole queue and clears it, and a queued **model change** can be taken back from its own row.
- **Agent avatars** — when a chat has linked conversations (helper chats it spawned, or the parent it belongs to), they sit as a row of small overlapping avatars docked at the right of the composer, the parent first and marked with a small up chevron, then the rest by latest activity. An agent that is running wears a turning glow round its face and stands clear of the overlap. Hovering or focusing one shows the chat's name (the title the agent that started it gave it, or the first line of its task when nobody named it), its one-line description, its task, when it started or finished and for how long it has been active ("Working, started 3m ago", "Finished 2h ago") and its message count (the parent's says **Parent chat**); clicking opens that conversation in place, like a sidebar row. The bar holds a handful; the rest, and anything long idle, fold into a **+N** button that lists them, a working one first; the list closes when a face's popup opens. External coding sessions (Claude Code, Codex, Gemini CLI and friends) show the product's own name and logo, subtitled by their task label or working folder. The same team shows around the open chat's row in the sidebar (the `ui-layout` skill has it), and a job's chats are named for what they do: the coordinator's after the job, each worker's after its task.
- **Helpers map** — when the team runs three levels deep or more (a helper with helpers of its own), a map icon sits at the left end of the row, past the **+N**; a plain parent and child has none. It opens the helpers map: every chat under the root laid out by level, children under their parent, with the same faces, the running ones wearing the same glow. **You are here** marks the open chat, and the row at the top gives the facts alone: how many agents are on the map and which started first and latest. Hovering a face shows the same popup as on the row and a click opens that chat. A large map is dragged by its board or scrolled with the wheel; the dialog moves by its title bar, and it refreshes on its own as helpers start and finish while it is open.
- **Messages between agents** — a message an agent sends a teammate, and the teammate's answer, is a card under the sender's name and face with a link to the other conversation. How the operator's chats show them is one setting for the whole instance, under **Team messages** in the more menu, and any agent sets it (`team_chat_display`) when the operator asks: **Show** draws every card; **Compact** folds each run of consecutive cards, the agent's own "messaged a teammate" steps included, into one line naming the agents and the count ("main ↔ researcher · 6 messages") that opens on a tap, and a new card joins the line; **Hide** leaves a small marker with the count in its place, which also opens on a tap. A change shows at once in every open chat. A helper's own chat, and a chat another installation started, always show every card.
- **Attachments** — the paperclip attaches files of any kind; thumbnails sit above the input with upload progress and a cancel, and a large upload interrupted by a reload resumes where it left off. Everything attached is stored in the agent's workspace and travels as a path, so a big photo set or a multi-gigabyte file is never a reason a message fails to send. Attached audio stays an ordinary file — only mic recordings are transcribed. Sending something that looks like an API key raises a warning first, pointing at the Vault instead (with an explicit bypass and a rememberable opt-out).
- **A sent attachment** renders as an ordinary user bubble with its files stacked beneath the text as one joined block: images keep their own shape, never cropped, and the bubble is only as wide as its widest image. Each card opens the original in the workspace viewer; file cards also download. A message that is only attachments names itself in the sidebar from its filenames.
- **Voice from the composer** — the **mic** records a voice message (the recorder takes over the composer controls in place; its cog opens **Voice options**, a wide two-column dialog with the toggles and the auto-send timing on the left and, on the right, a **Shortcut** row and the microphone chooser, which applies immediately, even mid-recording; opening it over a recording pauses the recorder and closing it resumes). The shortcut is one key or chord, desktop only and off until set: a press does what the mouse would, starting a voice note when nothing is recording and sending while one is, and the mic and send tooltips wear it as a badge. It is kept per browser. Beside the mic, the **phone** starts a live voice call (experimental; a beta notice shows on first use), and **Speak back** has the agent's replies spoken aloud — the call button is disabled while it's on. A sent voice message shows its player in the bubble right away: busy while it uploads, a spinner while it's transcribed, then playable with the transcript beside it. Files attached before recording go WITH the voice note rather than waiting for the next turn. A short voice note can steer a running reply just like typed text; only a very long recording waits for a fresh turn, showing a cancellable "processing audio" row.
- **On a phone** — bigger touch targets; effort level, Speak back, and the context/compact control fold into a **⋮ menu** beside send; the model picker is a bottom sheet with its search at the top, and a chat action that needs a pick (**Move to folder**, **Move to project**) opens its picker as a bottom sheet too; putting the keyboard away or tapping outside the input keeps the typed text in the input as a draft, to carry on by tapping back in (only the send button or the keyboard's send key sends); and the new-chat landing shows three big shortcuts above the composer: **Photo**, **Voice message**, and **Call**.
- **Progress line** — while a reply runs, one line at its tail shows a spinner and the step the agent is on: its own `[*]` progress notes, each tool call in plain words with the file, query or skill it concerns (a `skills_load` of three skills is three "Using skill" steps, one after another), and what it is thinking about when reasoning streams. Each step slides up into place and the line blurs away as the first of the answer lands. Clicking the line opens **What's happening**, the whole run so far while it is still running: it opens from the first "Thinking" and says "Nothing yet" until a step lands, and its last row says what the run is doing beyond its steps -- Thinking, **Writing** while the answer streams, **In progress** for work the steps cannot show, or **Gateway interrupted** while the connection to the gateway is down. That last row is transient and never becomes part of the record. Once the reply settles the same panel is **What happened**, reached from the **steps** chevron in the reply's footer, and holds every step the line showed with each tool's arguments and result and each thought's text; a small figure at the foot of a result ("3.2k") is its size in characters.
- **Reply footer** — each assistant reply names the model that produced it (hover for provider and full ID) and its token usage — "in · out", plus the cache share when caching applied; hover breaks down this reply and the running total since the last compaction. A reply that took several model calls (one per tool step) says so, "5 calls": the "in" figure is the paid input summed over all of them, not one prompt of that size, and the breakdown names the calls and the last prompt with its cached share. A labelled divider in the thread marks a mid-conversation model switch, with the model, the provider account it runs on, and the effort level.
- **Preview pane** on the right when `workspace_preview` or `preview_url` has been called. Refreshes automatically as files change.
- **Compaction** shows as one card in the transcript, at the point where it was asked for, and the same card carries it from start to finish: **Compaction requested**, then a full-width working bar reading **Compacting. Please wait.**, then a badge with what it saved ("~42k tokens saved"). Clicking that badge opens the result: the reduction figures and the report of what was summarised. An ending that compacted nothing says so instead: **Compaction stopped**, **Compaction failed** or **Compaction was not needed**. The card survives a reload and a reconnect, so a chat opened mid-compaction shows the right phase, and **Go to compaction** lands on it. While a chat is compacting the progress line stands down, the **Stop** button is disabled and reads "Compacting" (stop does not cancel a compaction), and a second `/compact` is refused. `/compact` gets no reply message of its own; the card is the answer. An agent cannot ask for a compaction: a person does, or the platform when the context fills.
- **A partial from a failed attempt** shows as a fragment, not as the answer: text that arrived before an attempt failed or was aborted is marked incomplete, and it is not carried back to the model as though it had been the reply. Treat it as evidence of how far the attempt got, never as what the agent decided.
- **When a turn is taken away** — if a reply stops because the instance restarted or was stopped, the card says which of the two it was, and promises a retry only when one is actually coming: a restart returns on its own, so "send again in a moment" is true, while a stopped instance waits for a human and the card does not pretend otherwise.
- **Deleting or rewinding a message** — where the platform refuses, it says why and what to do instead, rather than a bare failure: a compaction boundary cannot be deleted, for instance, and the way past it is to rewind to a point before it.
- **Fallback cards** — when a reply could not run on the model it was meant to, a card in the thread says so in the catalogue's words: *"Fallen back to GPT 5.6 Terra"*, the model that actually served, with the reason beside it. Expanding it gives two named sections. **Why** lists what went wrong, one line per model, causes first — the order the platform ranked them, not a re-sort. **To what** is the walk it took, in order, with a model that was skipped distinguishable from one that failed, ending in the model that served. A skip that did not matter (a model missing from the catalogue) is shown subordinate to the real cause rather than leading. Where a fault has a known remedy it is named on the row, so the card says what to do and not only what happened. Read the card before theorising: it already contains the answer to "why did it switch models?". When nothing could serve at all, the terminal card names the real reason rather than defaulting to "no working model is configured" — a provider rejecting one malformed request is not a broken fallback chain, and treating it as one sends the operator adding accounts against a chain that was never at fault.
- **Right panel tools** — the agent can open a Flowdown visualiser, file preview, or other tool in the right pane via tool calls.
- **Voice orb** — during a live call the orb pulses with audio and shows word captions. The mute button's caret opens the microphone list mid-call (current device ticked); picking one switches the live call straight away.
- **Approval cards** — when an agent needs permission to run a command or to reach a Vault item, the request appears as a small card in the chat that raised it, and deciding it resolves the card in place and resumes that conversation. A command card asks one question about the program, in plain words: "Can Nova use Python?", or "Can Nova use Python and rsync?" for a chain, with the command on one line underneath (a tap shows all of it). It answers **Once** (this time only), **Always** (this program, with any arguments, from now on, interpreters such as `python3` included) or **No** (not this time). A recursive forced delete (`rm -rf` and its spellings) is asked as "Can Nova delete build/?" and answers **Once** or **No** only, in every mode; Always is also left out wherever it would not be kept. Blocking a program for good is on the agent's Permissions tab, which the card's **Change what Nova can run** link opens. The card has no countdown: a grey "Expires soon" shows in the last minute, and once answered it is one line ("Always: python3"). The bell, the sound and the notifications panel take a card up only after it has waited two minutes unanswered, so look for the card in the chat first. Telegram and `/approve <id> once|always|no` ask the same question with the same answers. An agent asking for more access (a permission mode, tools, a sandboxed agent's workspaces) gets a card of the same shape: "Nova asks to let Helper use Everything", with the reason, **Approve** and **No**; Approve makes the whole change at once or says why it cannot. Before telling anyone to go to the Vault page to approve something, look for the card. A decision clicked after a card expired is answered as expired, so the operator learns the request has gone instead of believing they just made it.
- **User-prompt cards** — when an agent calls `user_prompt`, the form appears inline as a card in the thread (text / select / multi-select / file / secret fields). Answers typed into it survive the thread re-rendering around them, so a reply arriving mid-form does not clear the work. **Skip** passes over the question on screen; the **×** closes the whole card, answering skipped for every question in it. Both tell the agent, so a run waiting on the prompt is released; the × is offered only where the agent allowed skipping.
- **Shared agents.** An agent shared with you from another installation wears a **Shared with you** badge wherever you meet it: the new-chat grid and pickers, the face popups and helpers map, the chat's details and Active agents. On the new-chat page a line under the greeting says "Shared with you from <installation>: it runs on their instance." Once the chat has started, a line under the composer says who reads what is sent. When the agent makes a share link, a pairing code, a public address or a chat invite, the chat shows it in a copy box. A pairing notice arrives as a card (**Someone wants to pair**, **Connection approved**, **Connection ended**) whose one button opens the Agent Sharing tab that holds it; nothing on the card takes a code. The `ui-agent-sharing` skill has the rest. A coding harness connected over MCP that writes in a chat shows under its own name and face too, never as the operator.
- **Help** — a floating bubble on any page opens the Help panel, so the user can ask for help without leaving the page. Its chat always runs in the Default project, whatever project the page behind it is showing.

## Redirects

`/settings/*`, `/manage/*` and bare top-level paths redirect permanently into `/admin/*`, sub-path and all: `/settings/models/routing` lands on `/admin/models/routing`, `/manage/vault/requests` on `/admin/vault/requests`. Prefer the `/admin/*` paths when pointing a user somewhere.

## The update banner

When the platform ships a new version, an update banner appears above the main content with what's new. The user clicks through or dismisses; the banner is one-time per version per browser.

## Live indicators

The UI is event-driven, so several spots update without the user doing anything:

- **Sidebar "Flows" badge** — count of currently-active flow runs. Live.
- **Agent cards on the Agents page** — session count, heartbeat indicator.
- **Active agents page**: genuinely running conversations, with the latest assistant reply moving in the card while it streams.
- **Jobs page chips** — `active` count updates as runs move through state.
- **Chat composer** — streaming assistant tokens, tool-call activity, interruption hints.
- **Voice orb** — audio-reactive pulsing + word captions while the agent is speaking.

## Creative compositions

Knowing the UI lets you give the user useful next-step pointers:

- "I'll kick off that long-running piece as a **job** — you can watch it at `/jobs/:id` and approve the plan before anything destructive runs."
- "I've started a flow — you can see it running live at `/manage/flows` and click through to watch the logs, result, and visualiser."
- "Connect Slack at `/admin/channels` and I can ping you there when this finishes."
- "Your **scheduled tasks** live at `/cron` — jump there to see what's set to run and when; you can run any of them now from the row actions."
- "Enable Advanced in `Admin → Runtime` to get the Chat Index / System Logs surfaces; I can then point you at the exact session where that happened."
- "Attach Fold to your workspace from `/workspaces/:id` and I'll start finding matches by meaning instead of keyword."

## Related skills

- `easy-architecture` — high-level picture of the pieces behind the UI
- `easy-agents` — the agents surface; forging; tool profiles
- `easy-orchestration` — jobs and how the job detail page maps to the model
- `easy-workspaces` — workspace pages + preview pane
- `easy-flows` — runs management UI + visualiser detail
- `easy-models-auth` — providers and model settings
- `easy-memory-search` — where the search box pulls its results from
- `easy-voice` — voice orb and dedicated voice page
