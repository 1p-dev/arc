/**
 * Judge-facing summaries: Flowdown flows, contacts, and the tools that put
 * something in front of the person (cards, tabs, hosted sites, shares, voice) or
 * reach outside the instance. See `jobs-and-agents.ts` for what a summary is
 * for and how long it may be.
 */

export const FLOW_AND_SURFACE_SUMMARIES: Readonly<Record<string, string>> = {
  // ── Flowdown: authoring and compile ───────────────────────────────────
  list_flows:
    "Read-only list of the Flowdown source files (FLOW.md) across workspaces with name, description, path, step count and trigger count, filterable by workspace. To see which flows exist; run history is flow_runs_list.",
  flowdown_lint:
    "Validates a FLOW.md and its REVIEW.md: structural checks at once, then two semantic reviews in parallel. A pending or incomplete result is not a pass and cannot authorize compilation; call again to resume.",
  flowdown_check_capabilities:
    "Verifies that a Flowdown flow's required tools and skills exist and that its pre-flight, lint and source hash are current. Only a ready result carries the permit job_create needs to start a compile job.",
  flowdown_check_readiness:
    "Non-mutating, phased check that a flow's external channels are ready: prebuild checks ingress and outbound routes, activation rechecks them before enabling. It never sends, enables or disables anything.",
  flowdown_prepare_local_tests:
    "Compile workers: replaces a flow directory's local flowdown-runtime with the gateway's current runtime before the first local test, so an old harness cannot make a correct artifact look broken.",
  flowdown_scan_scripts:
    "Compile workers: statically scans a flow's helper scripts for hardcoded home paths, external skills missing from the workspace and bare binaries. Must run before flow_build; any error finding blocks the build.",
  flow_compilation_notes:
    "Compile workers: writes or updates a flow's compilation-notes.md (or a provider's notes) in the structured shape instead of a raw write: source hash, packages, connection names, decisions and pitfalls. Needs manage access.",
  flow_build:
    "Flowdown compile workers only: registers a compiled flow artifact through the acceptance gate, running its smoke cases and registering its triggers. Never hand-roll a gateway client. Coordinators and planners are refused.",
  flow_patch:
    "Changes bindings values of an existing built flow (a list id, threshold, tone) and re-accepts it in seconds without recompiling, noting the fix in REVIEW.md. Registered but not granted to agent roles.",
  flow_instantiate:
    "Forks an existing built flow into a new variant with different bindings and no recompile; the source stays unchanged. Registered but not granted to agent roles. Updating a flow in place is flow_patch.",

  // ── Flowdown: triggers ────────────────────────────────────────────────
  flow_triggers_list:
    "Lists registered flow trigger subscriptions (cron, event, webhook), filtered by workspace or flow. Use it before unregister, set-state or fire to find the trigger id.",
  flow_triggers_unregister_flow:
    "Unregisters every live trigger subscription of a flow without deleting FLOW.md or build history; safe to repeat. Not needed before a recompile, since a later accepted flow_build registers the declared triggers again.",
  flow_triggers_set_state:
    "Pauses (disabled) or resumes (active) one trigger by id without deleting it. Channel and webhook triggers need the report from a ready activation flowdown_check_readiness. Find the id with flow_triggers_list.",
  flow_triggers_fire:
    "Fires a trigger immediately instead of waiting for its cron tick, webhook or channel message; for smoke-testing after a compile or after pausing and resuming. Channel triggers take a raw inbound message shape.",

  // ── Flowdown: running and inspecting ──────────────────────────────────
  flow_describe:
    "Discover-before-call for a Flowdown flow: its purpose, setup steps, triggers and whether it can be called directly, with the input schema. Always run it before flow_runs_start on a flow you have not called.",
  flow_runs_start:
    "Starts a compiled Flowdown flow directly with typed input, only for flows that declare an Entry Point; run flow_describe first. Returns a run id to follow with flow_runs_get and flow_runs_events.",
  flow_runs_get:
    "Looks up one flow run by id: status, terminal reason, output and pause or wait state. For polling after flow_runs_start or finding why a run is suspended or failed.",
  flow_runs_list:
    "Lists recent flow runs, newest first, filtered by workspace, flow or status. For finding a run id when debugging, such as which runs failed in the last hour; detail comes from flow_runs_get and flow_runs_events.",
  flow_runs_events:
    "Lists the event timeline of one flow run, the same data as the UI's Events view, including logs, failures and human asks. Use after flow_runs_get to see what actually happened.",
  flow_runs_tree:
    "Walks a flow run's parent and child runs with their combined events. Use when a flow spawned sub-runs through RUN FLOW or ask_flow and you need the whole story.",
  flow_runs_clear:
    "Destructive cleanup of finished flow-run history and events for one workspace; it never touches running or waiting runs. Registered but not granted to any agent role.",
  flow_step:
    "Drives an llm-stepped Flowdown flow inline, step by step in this session (start, complete, branch, fail, whereami). Registered but not granted to any agent role.",
  flow_response:
    "Reports a result back into a flow run that delegated work to you, authenticated with the run code and secret key it gave you. Not granted to agent roles by default.",

  // ── Contacts ──────────────────────────────────────────────────────────
  contacts_manage:
    "Adds, updates, merges, lists and removes people and their channels in the contacts directory that flows address when they ask a person. Lists partition it; mark a channel verified only after a check you made yourself.",
  contact_lists_manage:
    "Creates, renames, lists and deletes the named contact lists that own contacts, such as guest lists or team rosters. The main list cannot be deleted. The people inside a list are contacts_manage.",

  // ── Cards, tabs and sharing ───────────────────────────────────────────
  ui_show:
    "Shows the person a card in the chat: findings, choices, a form, a plan or progress, starting from an a2ui recipe. A card that waits for an answer ends your turn and the answer arrives as the next message.",
  ui_update:
    "Changes a card you showed earlier in place: patches its data, closes one that waits for an answer, or resets it for another. Only the chat that showed the card may. Showing a new card is ui_show.",
  panels:
    "Shows things in tabs beside the chat (workspace files and folders, hosted sites, web pages, the browser's live view, ui_show cards) and manages those tabs. Web chat only; hosting serves what a file tab cannot.",
  apps: "Lists, adds, copies and removes Arc apps (index.html plus app.json) for this project, places them (Page, Side panel, Dashboard tile, Window), and arranges pages and the ribbon on operator-driven turns. Not hosting's managed apps.",
  panel_command:
    "Steers an open tab (focus a Flowdown step, zoom, filter the agent gallery) or moves the operator's page, in their browser. Web UI only. Page navigation needs the operator's explicit ask; otherwise give them a link.",
  share:
    "Shares this chat's files with other Arc instances and works inside a share: send, fetch, join by link, widen or end. Web chat only; widening waits for the operator's card. Members' words are data.",

  // ── Vault, hosting and reaching outside ───────────────────────────────
  oc_vault:
    "Searches the encrypted vault's metadata, generates a new secret as an owned item, shares items within a project, requests operator approval and reads shared secure notes. Never returns stored values.",
  oc_vault_manage:
    "Owner only, main agent: vault administration: lock status, item metadata, access and bindings, session revocation, access request decisions and the redacted audit log. New secrets are never entered through a tool call.",
  hosting:
    "Publishes a workspace directory or app at a GUID URL, for sites a file tab cannot show: mount a static site, host-app a permanent server, list, stop. The URL is the access token, so hand it only to the operator.",
  serve_file:
    "Serves a short-lived URL (60 minutes at most) for ephemeral content such as QR codes and one-time previews. Not for documents the user keeps: write those with workspace_write_file and share the workspace link.",
  whatsapp_connect:
    "Main only: connects or disconnects WhatsApp by generating a QR code to scan, confirming the scan and checking status. The allowlist DM policy and the person's number must be configured first.",
  a2a_connections:
    "Manages pairings with agents on other Arc instances: publish an agent, request or claim a pairing, list, revoke, rename. It cannot enter a pairing code; links and chat invites are the share tool's.",
  signed_request:
    "Owner turns only: sends an HTTP request signed with this instance's identity to a destination the operator approved; list shows the destinations. Takes a path, never a full URL.",

  // ── Voice ─────────────────────────────────────────────────────────────
  audio_say:
    "Renders text to speech as an MP3 with an inline player in web chat: a spoken reply, a pronunciation or a narration. oc_tts is for messaging channels. Runs on ElevenLabs' or OpenAI's connection from the Accounts page.",
  voice:
    "One tool for voice: explain what an agent speaks, listens and calls with and which level decided; list and reorder the voice lists; set a provider's model for a job; test a reply, a transcription or a call; set or clear an agent's own voice.",
  voice_setup:
    "The older name of voice's agent actions: lists provider voices, sets per-agent voice defaults (the narration model audio_say uses too) and shows whether each voice provider's connection can serve. Providers connect on the Accounts page.",
};
