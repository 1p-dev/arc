// Human-friendly names for runtime tools. One owner: the progress line, the
// progress log and the tool detail panels all read from here so a tool is
// called the same thing everywhere it appears.

import type { ProgressHintKind } from "./progress-hints";

/** Map raw runtime tool names to human-friendly labels. */
export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  // Player One core -- filesystem
  read: "Read file",
  write: "Write file",
  edit: "Edit file",
  apply_patch: "Apply patch",
  // Player One core -- runtime
  exec: "Run command",
  bash: "Run command",
  process: "Manage process",
  // Player One core -- sessions (most core tools carry the oc_ prefix)
  oc_sessions_list: "List sessions",
  oc_sessions_history: "Session history",
  oc_sessions_send: "Send to session",
  oc_sessions_spawn: "Spawn session",
  oc_sessions_yield: "Yield session",
  oc_session_status: "Session status",
  oc_agents_list: "List agents",
  oc_subagents: "Subagents",
  // Player One core -- web (not prefixed)
  web_search: "Search the web",
  web_fetch: "Fetch webpage",
  // Player One core -- browser
  browser: "Browser",
  // Player One core -- canvas & nodes
  oc_canvas: "Canvas",
  oc_nodes: "Nodes",
  // Player One core -- other
  oc_image: "Analyse image",
  oc_pdf: "Read PDF",
  oc_message: "Send message",
  oc_cron: "Manage cron",
  oc_tts: "Text to speech",
  gateway: "Runtime",
  image_generate: "Generate image",
  memory_search: "Search memory",
  memory_get: "Get memory",
  // Plugin -- job management
  job_create: "Create job",
  job_list: "List jobs",
  job_status: "Job status",
  job_run: "Run job",
  job_workspace_repair: "Repair workspace",
  // Plugin -- run management
  run_create: "Create run",
  run_start: "Start run",
  run_complete: "Complete run",
  // Plugin -- task management
  task_add: "Add task",
  task_claim: "Claim task",
  task_complete: "Complete task",
  task_fail: "Fail task",
  task_attach: "Attach to task",
  task_log: "Log to task",
  task_retry: "Retry task",
  task_link_session: "Link session to task",
  task_submit_plan: "Submit plan",
  task_approve_plan: "Approve plan",
  task_reject_plan: "Reject plan",
  // Plugin -- team communication
  teammate_message: "Message teammate",
  teammate_broadcast: "Broadcast to team",
  teammate_inbox: "Check inbox",
  user_prompt: "Ask user",
  // Plugin -- agent management
  agent_create: "Create agent",
  // Plugin -- discovery + tier management
  context_search: "Context Search",
  skills_search: "Skill Search",
  skills_load: "Load Skill",
  skills_refresh: "Refresh Skills",
  tools_search: "Tool Search",
  tools_load: "Load Tools",
  tools_list: "List Tools",
  tools_manage: "Manage Tools",
  save_memory: "Use Memory",
  // Plugin -- workspace management
  workspace_create: "Create workspace",
  workspace_list: "List workspaces",
  workspace_get: "Get workspace",
  workspace_delete: "Delete workspace",
  workspace_list_files: "List workspace files",
  workspace_read_file: "Read workspace file",
  workspace_write_file: "Write workspace file",
  workspace_search: "Search workspace",
  workspace_show: "Show workspace",
  panels: "Tabs",
};

export function friendlyToolName(raw: string): string {
  // The oc_ namespace prefix is plumbing, not meaning: "oc_agent_chat"
  // reads as "Agent Chat", not "Oc Agent Chat". Dictionary entries are
  // keyed on the full raw name, so strip only on the fallback path.
  const display = TOOL_DISPLAY_NAMES[raw] ?? raw.replace(/^oc_/, "").replace(/_/g, " ");
  // Title Case every word so dictionary entries and unknown-tool fallbacks
  // render uniformly (e.g. "flow runs get" -> "Flow Runs Get",
  // "Complete run" -> "Complete Run"). Only touches the first letter of each
  // word, so existing acronyms like "PDF" stay uppercase.
  return display.replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * What the progress line says while a tool runs: a verb in the present
 * participle, in plain words. Covers every tool an agent calls in an ordinary
 * turn; a tool missing here reads as its name in sentence case ("Workspace
 * inspect"), which is the cue to add it.
 */
const TOOL_PROGRESS_LABELS: Record<string, string> = {
  // Files
  read: "Reading file",
  write: "Writing file",
  edit: "Editing file",
  apply_patch: "Applying patch",
  read_file: "Reading file",
  workspace_read_file: "Reading file",
  workspace_write_file: "Writing file",
  workspace_edit_file: "Editing file",
  workspace_move_file: "Moving file",
  workspace_delete_file: "Deleting file",
  workspace_list_files: "Listing files",
  workspace_search: "Searching workspace",
  workspace_create_directory: "Creating folder",
  workspace_delete_directory: "Deleting folder",
  workspace_inspect: "Inspecting workspace",
  workspace_get: "Opening workspace",
  workspace_list: "Listing workspaces",
  workspace_create: "Creating workspace",
  workspace_update: "Updating workspace",
  workspace_delete: "Deleting workspace",
  workspace_show: "Showing workspace",
  workspace_preview: "Opening preview",
  workspace_cloud_sync: "Syncing to cloud",
  workspace_cloud_status: "Checking cloud sync",
  workspace_cloud_browse: "Browsing cloud files",
  workspace_cloud_attach: "Attaching cloud folder",
  workspace_cloud_detach: "Detaching cloud folder",
  workspace_cloud_connect: "Connecting cloud storage",
  workspace_cloud_history: "Reading sync history",
  summarise_file: "Summarising file",
  serve_file: "Serving file",
  zip: "Zipping files",
  tar: "Archiving files",
  // Running things
  exec: "Running command",
  bash: "Running command",
  oc_exec: "Running command",
  process: "Checking a process",
  cli_mirror: "Running CLI",
  timer: "Setting a timer",
  cron: "Scheduling",
  oc_cron: "Scheduling",
  reminder: "Setting a reminder",
  // Web and media
  web_search: "Searching the web",
  web_fetch: "Fetching page",
  browser: "Browsing",
  oc_browser: "Browsing",
  preview_url: "Opening preview",
  panels: "Showing it in a tab",
  panel_command: "Updating the panel",
  oc_image: "Looking at image",
  image: "Looking at image",
  image_generate: "Generating image",
  oc_pdf: "Reading PDF",
  pdf: "Reading PDF",
  audio_say: "Speaking",
  tts: "Speaking",
  oc_tts: "Speaking",
  // Memory, skills, tools
  memory_search: "Searching memory",
  memory_get: "Reading memory",
  context_search: "Searching memory",
  save_memory: "Using memory",
  sandbox_memory_search: "Searching memory",
  search_query: "Searching",
  search: "Searching",
  sandbox_search: "Searching",
  skills_search: "Searching skills",
  skills_load: "Using skill",
  skills_refresh: "Refreshing skills",
  tools_search: "Searching tools",
  tools_load: "Loading tool",
  tools_list: "Listing tools",
  tools_manage: "Managing tools",
  tool_create: "Creating tool",
  tool_update: "Updating tool",
  tool_call: "Calling tool",
  tool_list: "Listing tools",
  think: "Thinking",
  // People and messages
  user_prompt: "Asking you",
  operator_ask: "Asking you",
  operator_answer: "Passing on your answer",
  operator_notify: "Notifying you",
  operator_open_chat: "Opening a chat",
  message: "Sending message",
  oc_message: "Sending message",
  teammate_message: "Messaging teammate",
  teammate_broadcast: "Messaging the team",
  teammate_inbox: "Checking inbox",
  agent_chat: "Talking to an agent",
  // Sessions and helpers
  oc_sessions_spawn: "Starting a helper",
  sessions_spawn: "Starting a helper",
  oc_sessions_send: "Sending to session",
  sessions_send: "Sending to session",
  oc_sessions_history: "Reading session history",
  sessions_history: "Reading session history",
  oc_sessions_list: "Listing sessions",
  sessions_list: "Listing sessions",
  oc_session_status: "Checking session",
  session_status: "Checking session",
  oc_sessions_yield: "Handing over",
  sessions_yield: "Handing over",
  oc_subagents: "Checking helpers",
  subagents: "Checking helpers",
  oc_agents_list: "Listing agents",
  agents_list: "Listing agents",
  agent_create: "Creating agent",
  // Jobs, tasks, workers
  job_create: "Creating job",
  job_list: "Listing jobs",
  job_status: "Checking job",
  job_run: "Running job",
  job_workspace_repair: "Repairing workspace",
  run_create: "Creating run",
  run_start: "Starting run",
  run_complete: "Completing run",
  task_add: "Adding task",
  task_claim: "Claiming task",
  task_complete: "Completing task",
  task_fail: "Failing task",
  task_drop: "Dropping task",
  task_attach: "Attaching to task",
  task_log: "Logging to task",
  task_retry: "Retrying task",
  task_link_session: "Linking session",
  task_submit_plan: "Submitting plan",
  task_approve_plan: "Approving plan",
  task_reject_plan: "Rejecting plan",
  task_spawn_worker: "Starting a worker",
  worker_status: "Checking worker",
  worker_list: "Listing workers",
  worker_cancel: "Cancelling worker",
  todo: "Updating to-do list",
  // Projects and platform
  project_list: "Listing projects",
  project_get: "Opening project",
  project_current: "Checking project",
  project_admin: "Managing project",
  project_membership: "Managing project members",
  project_sessions: "Listing project chats",
  project_skills: "Listing project skills",
  usage: "Checking usage",
  providers_info: "Checking providers",
  models: "Checking models",
  whoami: "Checking identity",
  resource_status: "Checking resources",
  oc_resource_status: "Checking resources",
  oc_vault: "Using the vault",
  oc_vault_manage: "Managing the vault",
  gateway: "Talking to the runtime",
  site_admin: "Administering the site",
  // The nodes tool: the verb is the device, the hint what it was asked to do.
  nodes: "Node",
  oc_nodes: "Node",
};

/**
 * Tools whose list argument expands into one step per item on the line. Each
 * item is named through `item`, so a skill id reads as words and a tool id as
 * the tool's friendly name.
 */
export const TOOL_LIST_EXPANSIONS: Record<
  string,
  { keys: string[]; label: string; kind: ProgressHintKind; item: (raw: string) => string }
> = {
  skills_load: {
    keys: ["names", "skills", "name", "skill"],
    label: "Using skill",
    kind: "skill",
    item: humaniseName,
  },
  tools_load: {
    keys: ["tools", "toolsets", "names"],
    label: "Loading tool",
    kind: "tool",
    // The display name as written ("Search the web"), never Title Cased;
    // an unknown tool reads as words with the oc_ plumbing prefix dropped.
    item: (raw) => TOOL_DISPLAY_NAMES[raw] ?? humaniseName(raw.replace(/^oc_/, "")),
  },
};

/**
 * The kind of thing each tool names beside its verb, which decides both the
 * argument the hint is read from and the colour it wears. A tool not listed
 * names nothing on the line.
 */
const TOOL_HINT_KINDS: Record<string, ProgressHintKind> = {
  read: "file",
  write: "file",
  edit: "file",
  apply_patch: "file",
  read_file: "file",
  summarise_file: "file",
  serve_file: "file",
  workspace_read_file: "file",
  workspace_write_file: "file",
  workspace_edit_file: "file",
  workspace_delete_file: "file",
  workspace_preview: "file",
  workspace_move_file: "file",
  workspace_create_directory: "file",
  workspace_delete_directory: "file",
  exec: "command",
  bash: "command",
  oc_exec: "command",
  cli_mirror: "command",
  web_search: "query",
  memory_search: "query",
  context_search: "query",
  workspace_search: "query",
  skills_search: "query",
  tools_search: "query",
  search: "query",
  search_query: "query",
  sandbox_search: "query",
  sandbox_memory_search: "query",
  web_fetch: "url",
  preview_url: "url",
  browser: "url",
  oc_browser: "url",
  skills_load: "skill",
  tools_load: "tool",
  nodes: "action",
  oc_nodes: "action",
  vault: "action",
  oc_vault: "action",
  oc_vault_manage: "action",
  models: "name",
  oc_sessions_spawn: "name",
  sessions_spawn: "name",
  task_spawn_worker: "name",
  job_create: "name",
  task_add: "name",
};

/** What kind of thing a tool names on the line, or null when it names nothing. */
export function toolHintKind(toolName: string): ProgressHintKind | null {
  return TOOL_HINT_KINDS[toolName] ?? null;
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The product's name is two words, and keeps both capitals in a sentence-cased label. */
const PRODUCT_NAME_WORDS = /\bplayer one\b/giu;

/**
 * An identifier as words: "player-one-workspaces" and "my_custom_skill" become
 * "Player One workspaces" and "My custom skill". Generic on purpose, because skills
 * and toolsets are often operator-made and follow no fixed naming.
 */
export function humaniseName(raw: string): string {
  const words = raw
    .trim()
    .replace(/\.[a-z0-9]{1,5}$/i, (ext) => (/^\.(md|txt|json|ya?ml)$/i.test(ext) ? "" : ext))
    .replace(/[-_./\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words ? sentenceCase(words).replace(PRODUCT_NAME_WORDS, "Player One") : raw;
}

/**
 * The verb for a call whose tool does different things by its `action`, so
 * the step says what the call did rather than what the tool is for
 * (operator, 2026-11-08: a model switch read "Checking models").
 */
function actionProgressLabel(raw: string, args: Record<string, unknown> | undefined): string | undefined {
  if (raw !== "models" || !args) return undefined;
  const action = typeof args.action === "string" ? args.action : "list";
  const hasModel = typeof args.model === "string" && args.model.trim() !== "";
  switch (action) {
    case "switch":
      return hasModel ? "Switching model" : "Changing effort";
    case "set":
      return "Changing model default";
    case "set_effort_default":
      return "Changing effort default";
    case "ignore":
      return "Ignoring model";
    case "unignore":
      return "Restoring model";
    case "levels":
      return "Checking effort levels";
    case "effort_defaults":
      return "Checking effort defaults";
    default:
      return undefined;
  }
}

export function toolProgressLabel(raw: string, args?: Record<string, unknown>): string {
  const byAction = actionProgressLabel(raw, args);
  if (byAction) return byAction;
  const known = TOOL_PROGRESS_LABELS[raw];
  if (known) return known;
  return sentenceCase(raw.replace(/^(oc_|sandbox_)/, "").replace(/_/g, " "));
}
