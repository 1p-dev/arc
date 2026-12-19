/**
 * What a run's status on a phone says while a tool runs: the words the web
 * client's progress line uses for the same tool (`toolProgressLabel` in
 * `ui/src/lib/tool-names.ts`), which the phones' engine uses too. The run
 * status names a tool by its name only, never by its arguments.
 *
 * A copy of the common part of the UI's table, because the runtime cannot
 * import the UI: `run-labels.ui-parity.test.ts` fails when the two drift. A
 * tool missing here reads as its name in sentence case, as it does there.
 */
const RUN_TOOL_LABELS: Record<string, string> = {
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
  workspace_preview: "Opening preview",
  summarise_file: "Summarising file",
  exec: "Running command",
  bash: "Running command",
  oc_exec: "Running command",
  process: "Checking a process",
  timer: "Setting a timer",
  cron: "Scheduling",
  oc_cron: "Scheduling",
  reminder: "Setting a reminder",
  web_search: "Searching the web",
  web_fetch: "Fetching page",
  browser: "Browsing",
  oc_browser: "Browsing",
  preview_url: "Opening preview",
  ui_show: "Showing a card",
  ui_update: "Updating the card",
  image: "Looking at image",
  oc_image: "Looking at image",
  image_generate: "Generating image",
  pdf: "Reading PDF",
  oc_pdf: "Reading PDF",
  tts: "Speaking",
  memory_search: "Searching memory",
  context_search: "Searching memory",
  save_memory: "Using memory",
  search: "Searching",
  skills_search: "Searching skills",
  skills_load: "Using skill",
  tools_search: "Searching tools",
  tools_load: "Grabbing tool",
  think: "Thinking",
  user_prompt: "Asking you",
  operator_ask: "Asking you",
  operator_notify: "Notifying you",
  message: "Sending message",
  teammate_send: "Messaging teammate",
  agent_chat: "Talking to an agent",
  sessions_spawn: "Starting a helper",
  oc_sessions_spawn: "Starting a helper",
  sessions_send: "Sending to session",
  subagents: "Checking helpers",
  job_create: "Creating job",
  job_run: "Running job",
  todo: "Updating to-do list",
};

const HARNESS_TOOL_PREFIX = "harness_";

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A tool's label by its name alone: "web_search" reads "Searching the web". */
export function runToolLabel(name: string): string {
  if (name.startsWith(HARNESS_TOOL_PREFIX)) {
    const kind = name.slice(HARNESS_TOOL_PREFIX.length).replace(/_/g, " ").trim();
    return kind && kind !== "tool" ? sentenceCase(kind) : "Tool call";
  }
  const known = Object.hasOwn(RUN_TOOL_LABELS, name) ? RUN_TOOL_LABELS[name] : undefined;
  if (known) {
    return known;
  }
  const words = sentenceCase(name.replace(/^(oc_|sandbox_)/, "").replace(/_/g, " "));
  return words.trim() ? words : "Tool call";
}

/**
 * A tool's label for a token shown no words: a tool the table knows, or a coding harness's kind, reads as its label;
 * any other name (an MCP server's or a plugin's, which can name a person's things) reads "Working".
 */
export function runToolLabelWithoutPreview(name: string): string {
  return name.startsWith(HARNESS_TOOL_PREFIX) || Object.hasOwn(RUN_TOOL_LABELS, name) ? runToolLabel(name) : "Working";
}

/** The tool names the table covers, for the parity test. */
export const RUN_TOOL_LABEL_NAMES: readonly string[] = Object.keys(RUN_TOOL_LABELS);
