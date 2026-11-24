/**
 * Judge-facing summaries: the native tools the catalogue mirrors as static rows
 * (files and shell, web, media, channels, devices, scheduling, sessions and the
 * agent roster). They carry a terse description only, so these are where the
 * judge learns what each is for. See `jobs-and-agents.ts` for what a summary is
 * for and how long it may be.
 */

export const NATIVE_TOOL_SUMMARIES: Readonly<Record<string, string>> = {
  // ── Files and shell ───────────────────────────────────────────────────
  read: "Reads a file by path from the agent's working directory. The plain way to look at code or text; workspace_read_file is the Workspace equivalent and summarise_file handles very large documents.",
  write:
    "Creates a file or overwrites one completely, by path in the agent's working directory. Partial changes go through edit or apply_patch; workspace_write_file is the Workspace equivalent that returns a shareable link.",
  edit: "Makes a precise edit to an existing file by replacing exact text, sending only the changed part. Prefer it over write for any modification; apply_patch handles changes across several files.",
  apply_patch:
    "Applies a multi-file patch in apply_patch format (Begin Patch to End Patch markers). Workspace-only by default and protected paths are refused. For coordinated changes across files; a single-file tweak is edit.",
  exec: "Runs a shell command, with a pty for CLIs that need a terminal; long commands carry on in the background and are managed with process. Execution follows the exec-approval mode.",
  process:
    "Manages background exec sessions started by exec: check on them, read their output and stop them. The follow-up to a long command, and the recovery path for a stuck one; it only touches the caller's own sessions.",

  // ── Web ───────────────────────────────────────────────────────────────
  web_search:
    "Searches the web through the configured provider (Brave by default) and returns results. For facts from outside this instance; fetch a known page with web_fetch. Absent when no search provider is configured.",
  web_fetch:
    "Fetches a URL and extracts its readable content as markdown or text. Lightweight page access without a browser; pages that need a login, scripts or clicking go to oc_browser.",
  oc_browser:
    "Controls managed browsers: profiles, tabs, snapshots, screenshots, clicks, typing and human login handoffs; also the user's own browser through Sidekick. For pages needing scripts or logins; plain pages use web_fetch.",

  // ── Media ─────────────────────────────────────────────────────────────
  image_generate:
    "Generates new images or edits reference images with the configured image-generation model; list shows the providers and models. Results arrive as media. To analyze an existing image use oc_image.",
  oc_image:
    "Analyzes one or more images (up to 20) from paths or URLs with a vision model. Only for images not already in the message: pictures the user sent are already visible to you. PDFs go to oc_pdf.",
  oc_pdf:
    "Analyzes one or more PDF documents (up to 10) with a model, natively for Anthropic and Google and by text and image extraction otherwise. For a question about a PDF; summarise_file reads very large documents in chunks.",
  oc_tts:
    "Converts text to speech and attaches the audio for messaging channels such as Telegram. It produces nothing in web chat, where audio_say plays the audio inline.",
  summarise_file:
    "Inspects and summarizes a large readable file (documents, spreadsheets, slides, PDF, EPUB, source) in bounded chunks from its original path, keeping the contents out of this chat. For files too big to read directly.",

  // ── Channels, devices and the instance ────────────────────────────────
  oc_message:
    "Sends, deletes, reacts to and manages messages through the connected channels (Telegram, Slack and others); actions depend on the channel. For reaching people outside this chat; operator_notify reaches the operator.",
  oc_nodes:
    "Owner only: discovers and controls the operator's paired devices and computers (screen, windows, input, files, camera, location) within the access they granted. Shell commands on a computer go through exec.",
  gateway:
    "Owner only: restarts the gateway, reads and patches its config, looks up config schema paths and runs in-place updates. Config writes need the config-safety skills loaded first and a human-readable completion note.",
  connections:
    "Any agent: what is connected (Dropbox, Google, Gmail, Microsoft, OneDrive, Box, inboxes), and calls a connected account's API without its token. Call first when asked about one. Setup and removal are main's. Never take secrets.",
  channel_pairing:
    "Owner only, main agent: lists and approves pending inbound DM pairing requests for configured messaging channels. List before approving; approval updates the channel allow-list.",
  channel_inbound:
    "Owner only, main agent: reads and changes what happens to an inbound message on a channel account (the unclaimed setting) and dry-runs an email account's inbound filters for a given sender and subject.",
  webhook:
    "Owner only: creates, lists and revokes persistent inbound webhook URLs that deliver a message to a channel or run an agent turn on the POST body. Needs the public URL and inbound hooks enabled on the gateway.",
  phone_line:
    "Gives this agent a telephone number: registers a line for a provider such as Vapi, lists, tests, updates and removes lines, prepares an outbound call and controls the live call. Register and remove are owner only.",
  permission_request:
    "Asks the operator for more access, for yourself or another agent: a permission mode, tools, or a sandboxed agent's workspaces or admin rights. They answer on a card; agents never change permissions themselves.",
  embeddings:
    "Compares texts by meaning on the instance's embedding model: ranks items against a query, finds near-duplicates among them, or returns their vectors. Searches nothing the instance holds.",
  decide:
    "Asks a connected decision model questions about text and gets probabilities back in under a second, for classifying, routing, ranking or verifying many items. Returns numbers only; needs a provider connected.",

  // ── Scheduling ────────────────────────────────────────────────────────
  oc_cron:
    "Owner only: manages the gateway's scheduled jobs (add, update, remove, run, history) with at, interval, cron and fixed-time schedules. A reminder in this chat is timer.",
  timer:
    "Schedules a short callback or reminder into this chat, one-shot or repeating, and lists or cancels timers. Not for polling jobs, which wake on their own, nor absolute dates (oc_cron). Never sandboxed.",

  // ── Agents and sessions ───────────────────────────────────────────────
  teammate:
    "Messages another agent: start opens a chat, send delivers to an exact session (steering or waking it), move hands a running session to another manager without a restart, reparent gives a division a new parent, place detaches finished sessions to the top or attaches top-level chats under a lead (batches, dry run, chat folder, undo). oc_agents_list is the roster.",
  teammate_send:
    "Sends a message to an existing agent session by sessionKey or label, to an agent on a connected instance by agentId, or to a shared chat's party by to. The send-only form of teammate and every agent's default; it starts no chat.",
  oc_agents_list:
    "The authoritative roster of Arc agents in the current Project, each with a description and whether it can be dispatched; detail, one agent or its tool policy on request. Call before concluding an agent does not exist.",
  oc_subagents:
    "Lists, kills or steers the subagents this session spawned; also sets this session's status line and compacts its own context. For managing subagent work already started; job workers are listed with worker_list.",
  oc_sessions_spawn:
    "Starts a legacy helper session, deprecated compatibility. For a new Arc agent chat, or a coding harness (a harness agent, named by its agentId), use teammate start.",
  oc_sessions_list:
    "Lists the sessions below you, your own tree, one line each with its state; scope instance lists every session you may see. Filters by agent, kind, recency, time or stored title, paged by cursor. Transcript contents: context_search.",
  oc_sessions_history:
    "Reads another session's transcript in bounded pieces as a compact chat, around an entry or by range; accepts context_search chat references. The first look at a chat; debug_session_read is the raw read.",
  session_reports:
    "Fetches the compaction history summaries of one visible session with navigation anchors and covered ranges. For recovering what an older, compacted stretch of a chat contained.",
  oc_session_status:
    "Shows a session status card (usage, time, cost) and can pin the session's model. For questions about model use and cost; to change your own model and effort use models switch.",
  oc_resource_status:
    "Reads the container's memory, CPU and disk pressure, top processes and a recommendation. Check it before spawning subagents, parallel jobs or memory-heavy commands, and whenever the system warns about pressure.",
  chat_folders:
    "Organizes the current Project's chats into nested sidebar folders: list, create, rename, move, reorder, delete, and assign chats by session key. Scoped to this chat's Project; deleting a folder keeps its chats.",
};
