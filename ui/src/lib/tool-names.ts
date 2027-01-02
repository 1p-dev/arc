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
  teammate_send: "Message teammate",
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
  ui_show: "Show card",
  ui_update: "Update card",
};

/** Own-property lookup so Object.prototype keys like "constructor" or "toString" never match. */
function ownValue<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

export function friendlyToolName(raw: string): string {
  // The oc_ namespace prefix is plumbing, not meaning: "oc_agent_chat"
  // reads as "Agent Chat", not "Oc Agent Chat". Dictionary entries are
  // keyed on the full raw name, so strip only on the fallback path.
  const display =
    ownValue(TOOL_DISPLAY_NAMES, raw) ??
    harnessStepLabel(raw) ??
    raw.replace(/^oc_/, "").replace(/_/g, " ");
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
  ui_show: "Showing a card",
  ui_update: "Updating the card",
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
  tools_load: "Grabbing tool",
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
  questions: "Managing your questions",
  operator_notify: "Notifying you",
  operator_open_chat: "Opening a chat",
  message: "Sending message",
  oc_message: "Sending message",
  teammate_send: "Messaging teammate",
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
  chat_picture: "Changing the chat's picture",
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
  // The nodes tool names each action (TOOL_ACTION_LABELS); this is the verb
  // for an action not listed there.
  nodes: "Using a device",
  oc_nodes: "Using a device",
};

/**
 * Tools whose list argument expands into one step per item on the line. Each
 * item is named through `item`, so a skill id reads as words and a tool id as
 * the tool's friendly name.
 */
export const TOOL_LIST_EXPANSIONS: Record<
  string,
  { keys: string[]; label: string; kind: ProgressHintKind; item: (raw: string) => string }
> = Object.assign(
  Object.create(null) as Record<
    string,
    { keys: string[]; label: string; kind: ProgressHintKind; item: (raw: string) => string }
  >,
  {
    skills_load: {
      keys: ["names", "skills", "name", "skill"],
      label: "Using skill",
      kind: "skill" as const,
      item: humaniseName,
    },
    tools_load: {
      keys: ["tools", "toolsets", "names"],
      label: "Grabbing tool",
      kind: "tool" as const,
      // The display name as written ("Search the web"), never Title Cased;
      // an unknown tool reads as words with the oc_ plumbing prefix dropped.
      item: (raw: string) => ownValue(TOOL_DISPLAY_NAMES, raw) ?? humaniseName(raw.replace(/^oc_/, "")),
    },
  },
);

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
  return ownValue(TOOL_HINT_KINDS, toolName) ?? null;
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

/** An action's verb, or a function of the call's arguments when one action reads two ways. */
type ActionLabel = string | ((args: Record<string, unknown>) => string);

/**
 * Verbs for a tool that does different things by its `action` argument.
 * `default` is the verb for an action not listed, and goes in place of the
 * tool's TOOL_PROGRESS_LABELS verb; without it that verb applies.
 */
type ToolActionLabels = { default?: string; actions: Record<string, ActionLabel> };

/** `providers` account_use and agent_use: on waits for the operator's answer on a card, off is done at once. */
function accountSwitchLabel(args: Record<string, unknown>): string {
  if (args.allowed === true) return "Waiting for your answer on the card";
  if (args.allowed === false) return "Turning an account off";
  return "Checking providers";
}

/**
 * The step says what the call did rather than what the tool is for
 * (operator, 2026-11-08: a model switch read "Checking models"). An action
 * that reads the same as the tool's verb is left out. Keyed by the bare tool
 * name: the oc_ spelling of a tool reads the same.
 */
const TOOL_ACTION_LABELS: Record<string, ToolActionLabels> = {
  models: {
    actions: {
      switch: (args) =>
        typeof args.model === "string" && args.model.trim() !== "" ? "Switching model" : "Changing effort",
      set: "Changing model default",
      set_effort_default: "Changing effort default",
      ignore: "Ignoring model",
      unignore: "Restoring model",
      levels: "Checking effort levels",
      effort_defaults: "Checking effort defaults",
    },
  },
  providers: {
    default: "Checking providers",
    actions: {
      available: "Checking available providers",
      discover: "Finding a provider's models",
      connect: "Connecting provider",
      set_order: "Reordering providers",
      disconnect: "Disconnecting provider",
      cooldowns: "Checking cooldowns",
      clear_cooldown: "Clearing cooldown",
      // Turning a use switch on waits in the turn on the operator's card, for up to five minutes
      // (T-1207): the step says so, so the wait never reads as "Checking providers".
      account_use: accountSwitchLabel,
      agent_use: accountSwitchLabel,
      // The card it raises doesn't hold the turn.
      use_reset: "Asking to use a limit reset",
    },
  },
  cron: {
    actions: {
      status: "Checking the scheduler",
      list: "Listing scheduled jobs",
      update: "Updating scheduled job",
      remove: "Removing scheduled job",
      run: "Running scheduled job",
      runs: "Reading run history",
      wake: "Sending a wake-up",
      "disable-self": "Pausing this job",
      "watch-state": "Checking for changes",
      attempt: "Counting attempts",
      "reset-attempts": "Resetting attempts",
      "reschedule-self": "Rescheduling this job",
      "delete-self": "Removing this job",
    },
  },
  timer: {
    actions: {
      cancel: "Cancelling timer",
      list: "Listing timers",
    },
  },
  process: {
    actions: {
      list: "Listing processes",
      log: "Reading process output",
      write: "Writing to process",
      "send-keys": "Sending keys",
      submit: "Submitting input",
      paste: "Pasting into process",
      kill: "Stopping process",
      clear: "Clearing finished process",
      remove: "Removing process",
    },
  },
  browser: {
    actions: {
      status: "Checking browser",
      start: "Starting browser",
      stop: "Stopping browser",
      profiles: "Listing browser profiles",
      sessions: "Listing browser sessions",
      create_profile: "Creating browser profile",
      delete_profile: "Deleting browser profile",
      link_profile: "Linking browser profile",
      unlink_profile: "Unlinking browser profile",
      set_default_profile: "Setting default profile",
      observe: "Watching the browser",
      start_login: "Starting sign-in",
      login_status: "Checking sign-in",
      finish_login: "Finishing sign-in",
      tabs: "Listing tabs",
      open: "Opening page",
      focus: "Switching tab",
      close: "Closing tab",
      claim: "Taking over a tab",
      snapshot: "Reading page",
      screenshot: "Taking screenshot",
      navigate: "Opening page",
      console: "Reading console",
      pdf: "Saving page as PDF",
      upload: "Uploading file",
      dialog: "Answering dialog",
      act: "Using the page",
    },
  },
  panels: {
    actions: {
      list: "Listing tabs",
      focus: "Switching tab",
      update: "Updating tab",
      close: "Closing tab",
      side: "Choosing the tabs' side",
    },
  },
  message: {
    actions: {
      broadcast: "Broadcasting message",
      poll: "Starting a poll",
      "poll-vote": "Voting in poll",
      react: "Reacting",
      reactions: "Reading reactions",
      read: "Reading messages",
      edit: "Editing message",
      unsend: "Unsending message",
      reply: "Replying",
      renameGroup: "Renaming group",
      setGroupIcon: "Changing group icon",
      addParticipant: "Adding to group",
      removeParticipant: "Removing from group",
      leaveGroup: "Leaving group",
      sendAttachment: "Sending attachment",
      delete: "Deleting message",
      pin: "Pinning message",
      unpin: "Unpinning message",
      "list-pins": "Listing pins",
      permissions: "Checking permissions",
      "thread-create": "Starting a thread",
      "thread-list": "Listing threads",
      "thread-reply": "Replying in thread",
      search: "Searching messages",
      sticker: "Sending sticker",
      "sticker-search": "Searching stickers",
      "member-info": "Looking up member",
      "role-info": "Looking up role",
      "emoji-list": "Listing emoji",
      "emoji-upload": "Uploading emoji",
      "sticker-upload": "Uploading sticker",
      "role-add": "Adding role",
      "role-remove": "Removing role",
      "channel-info": "Checking channel",
      "channel-list": "Listing channels",
      "channel-create": "Creating channel",
      "channel-edit": "Editing channel",
      "channel-delete": "Deleting channel",
      "channel-move": "Moving channel",
      "category-create": "Creating category",
      "category-edit": "Editing category",
      "category-delete": "Deleting category",
      "topic-create": "Creating topic",
      "topic-edit": "Editing topic",
      "voice-status": "Checking voice status",
      "event-list": "Listing events",
      "event-create": "Creating event",
      timeout: "Timing out member",
      kick: "Removing member",
      ban: "Banning member",
      "set-profile": "Updating profile",
      "set-presence": "Setting status",
      "download-file": "Downloading file",
    },
  },
  gateway: {
    actions: {
      restart: "Restarting the runtime",
      "config.get": "Reading settings",
      "config.schema.lookup": "Looking up settings",
      "config.apply": "Applying settings",
      "config.patch": "Changing settings",
      "delivery.unpin": "Unlinking chat delivery",
      "update.run": "Updating the runtime",
    },
  },
  nodes: {
    actions: {
      status: "Checking devices",
      describe: "Describing device",
      devices: "Listing devices",
      forget: "Forgetting device",
      pending: "Checking pairing requests",
      approve: "Approving device",
      reject: "Rejecting device",
      notify: "Sending notification",
      camera_snap: "Taking photo",
      camera_list: "Listing cameras",
      camera_clip: "Recording video",
      photos_latest: "Fetching latest photos",
      screen_record: "Recording screen",
      screen_capture: "Capturing screen",
      displays: "Listing displays",
      windows: "Listing windows",
      ui_snapshot: "Reading screen",
      ui_verify: "Checking screen",
      input_click: "Clicking",
      input_drag: "Dragging",
      input_type: "Typing",
      input_key: "Pressing key",
      input_scroll: "Scrolling",
      fs_list: "Listing files",
      fs_stat: "Checking file",
      fs_read: "Reading file",
      fs_write: "Writing file",
      location_get: "Getting location",
      notifications_list: "Reading notifications",
      notifications_action: "Handling notification",
      device_status: "Checking device",
      device_info: "Checking device",
      device_permissions: "Checking device permissions",
      device_health: "Checking device health",
      run: "Running command",
      invoke: "Calling device",
    },
  },
  oc_vault: {
    actions: {
      search: "Searching the vault",
      generate: "Generating a secret",
      request: "Requesting a secret",
      access_request: "Requesting access",
      access_request_status: "Checking access request",
      access_request_cancel: "Cancelling access request",
      share: "Sharing a secret",
      grant_revoke: "Revoking access",
      release: "Releasing a secret",
      read: "Reading a secret",
    },
  },
  oc_vault_manage: {
    actions: {
      status: "Checking the vault",
      item: "Reading vault item",
      items: "Listing vault items",
      update: "Updating vault item",
      enable: "Enabling vault item",
      disable: "Disabling vault item",
      delete: "Deleting vault item",
      references: "Finding where it is used",
      reload_keys: "Reloading vault keys",
      rewrap_keys: "Rewrapping vault keys",
      grants: "Listing vault access",
      grant: "Granting vault access",
      revoke: "Revoking vault access",
      access_mode: "Setting access mode",
      access_requests: "Listing access requests",
      access_request_decide: "Answering access request",
      access_history: "Reading access history",
      capability_grants: "Listing capability grants",
      capability_grant: "Granting capability",
      capability_grant_revoke: "Revoking capability",
      capability_requests: "Listing capability requests",
      capability_request_decide: "Answering capability request",
      bindings: "Listing bindings",
      binding_revoke: "Revoking binding",
      sessions: "Listing vault sessions",
      session_revoke: "Ending vault session",
      audit: "Reading the audit log",
      migration_status: "Checking migration",
      migration_import: "Importing secrets",
    },
  },
  teammate: {
    default: "Talking to a teammate",
    actions: {
      start: "Starting a teammate chat",
      send: "Messaging teammate",
      wait: "Waiting for teammate",
    },
  },
  subagents: {
    actions: {
      kill: "Stopping a helper",
      steer: "Redirecting a helper",
    },
  },
  todo: {
    actions: {
      view: "Reading to-do list",
    },
  },
  serve_file: {
    actions: {
      list: "Listing served files",
      remove: "Taking file offline",
    },
  },
  tools_manage: {
    actions: {
      force: "Pinning tool",
      hint: "Suggesting tool",
      remove: "Unpinning tool",
      reset: "Resetting tools",
    },
  },
  project_admin: {
    actions: {
      create: "Creating project",
      update: "Updating project",
      set_default_workspace: "Setting project workspace",
      delete: "Deleting project",
      repair_defaults: "Repairing project",
    },
  },
  project_membership: {
    actions: {
      list: "Checking project members",
      add: "Adding to project",
      remove: "Removing from project",
    },
  },
  project_sessions: {
    actions: {
      set: "Moving chats to project",
    },
  },
  project_skills: {
    actions: {
      get: "Reading project skill",
    },
  },
  project_skills_admin: {
    default: "Managing project skills",
    actions: {
      create: "Creating project skill",
      update: "Updating project skill",
      copy: "Copying skill",
      move: "Moving skill",
      set_visibility: "Changing skill visibility",
      trash: "Moving skill to the bin",
      restore: "Restoring skill",
      delete_permanently: "Deleting skill",
    },
  },
  site_admin: {
    actions: {
      list_agents: "Listing agents",
      get_agent: "Reading agent settings",
      update_agent: "Updating agent",
      get_config: "Reading settings",
      update_config: "Changing settings",
      batch: "Applying settings",
      restart: "Restarting the runtime",
      begin_update: "Starting update",
      clear_update: "Finishing update",
    },
  },
  hosting: {
    default: "Hosting a site",
    actions: {
      "host-app": "Hosting an app",
      promote: "Making site permanent",
      list: "Listing hosted sites",
      stop: "Stopping app",
      restart: "Restarting app",
      logs: "Reading app logs",
      unmount: "Taking site down",
      "ack-migration": "Dismissing migration notice",
    },
  },
  chat_folders: {
    default: "Organising chats",
    actions: {
      list: "Listing folders",
      list_chats: "Listing chats in folder",
      create: "Creating folder",
      rename: "Renaming folder",
      move: "Moving folder",
      reorder: "Reordering folders",
      delete: "Deleting folder",
      assign: "Filing chats",
    },
  },
  connections: {
    default: "Managing connections",
    actions: {
      catalogue: "Listing connections",
      requirements: "Checking what it needs",
      start: "Connecting",
      status: "Checking connection",
      disconnect: "Disconnecting",
    },
  },
  webhook: {
    default: "Managing webhooks",
    actions: {
      create: "Creating webhook",
      list: "Listing webhooks",
      revoke: "Revoking webhook",
    },
  },
  phone_line: {
    default: "Managing phone line",
    actions: {
      list: "Listing phone lines",
      register: "Adding phone line",
      update: "Updating phone line",
      remove: "Removing phone line",
      test: "Testing phone line",
      prepare: "Preparing a call",
      control: "Controlling the call",
    },
  },
};

function toolActionLabels(raw: string): ToolActionLabels | undefined {
  return ownValue(TOOL_ACTION_LABELS, raw) ?? ownValue(TOOL_ACTION_LABELS, raw.replace(/^oc_/, ""));
}

/**
 * The verb a call's own action has, or undefined when the tool takes no
 * action or this one is not listed (the tool's default verb then applies).
 */
export function actionProgressLabel(raw: string, args: Record<string, unknown> | undefined): string | undefined {
  const table = toolActionLabels(raw);
  const action = args?.action;
  if (!table || !args || typeof action !== "string" || !Object.hasOwn(table.actions, action)) return undefined;
  const label = table.actions[action];
  return typeof label === "function" ? label(args) : label;
}

/**
 * A step an ACP harness (Claude Code, Codex ...) ran is written to the
 * transcript as `harness_<kind>` with its title in its arguments. The name is
 * the step's identity, not its label: it reads by its title ("Read src/app.ts"),
 * or by its kind ("Edit") when it has none, never with a "Harness" prefix.
 */
const HARNESS_TOOL_PREFIX = "harness_";

export function harnessStepLabel(raw: string, args?: Record<string, unknown>): string | undefined {
  if (!raw.startsWith(HARNESS_TOOL_PREFIX)) return undefined;
  const title = typeof args?.title === "string" ? args.title.trim() : "";
  if (title) return title;
  const kind = raw.slice(HARNESS_TOOL_PREFIX.length).replace(/_/g, " ").trim();
  return kind && kind !== "tool" ? sentenceCase(kind) : "Tool call";
}

export function toolProgressLabel(raw: string, args?: Record<string, unknown>): string {
  const harness = harnessStepLabel(raw, args);
  if (harness) return harness;
  const byAction = actionProgressLabel(raw, args);
  if (byAction) return byAction;
  const known = toolActionLabels(raw)?.default ?? ownValue(TOOL_PROGRESS_LABELS, raw);
  if (known) return known;
  return sentenceCase(raw.replace(/^(oc_|sandbox_)/, "").replace(/_/g, " "));
}
