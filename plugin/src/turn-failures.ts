/**
 * Per-session tracker for failed/retried tool calls.
 *
 * The plugin's `after_tool_call` hook records any tool call that errored.
 * The `before_prompt_build` hook reads the recent failures for the current
 * session and prepends a reminder to the system prompt: "the last turn had
 * tool failures -- save the fix to a skill (read agent-memory) before
 * continuing".
 *
 * This is a mechanical safety net for step 3 of the agent loop: even if the
 * agent ignores the prose rule in agent-core, the next system-prompt build
 * surfaces the failure explicitly. Once the agent acknowledges (any save
 * action would do, but for v1 we just rely on TTL), the entry expires.
 *
 * Storage: in-memory Map keyed by sessionKey. Survives within a process,
 * lost on gateway restart. That's fine -- the goal is to nudge the agent
 * within the same conversation, not across cold boots.
 */

interface FailureRecord {
  toolName: string;
  errorSummary: string;
  recordedAt: number;
}

const FAILURE_TTL_MS = 5 * 60 * 1000; // 5 minutes -- reminder for the next few turns then drop
const MAX_PER_SESSION = 5;

interface FailureStore {
  map: Map<string, FailureRecord[]>;
}

const store: FailureStore = ((globalThis as any).__turnFailures ??= { map: new Map() });

function prune(records: FailureRecord[]): FailureRecord[] {
  const cutoff = Date.now() - FAILURE_TTL_MS;
  return records.filter((r) => r.recordedAt >= cutoff).slice(-MAX_PER_SESSION);
}

/**
 * Hint prepended (leading) to a failed tool result. Put at the TOP so the
 * LLM reads it before the error text and forms its next move around it.
 * Explicitly names `save_memory` -- a single-purpose tool -- so the LLM
 * has a concrete action to take rather than a rule to follow.
 */
export const TOOL_FAILURE_INLINE_HINT =
  "⚠ **STOP. The tool call below failed.**\n" +
  "\n" +
  "Your NEXT tool call MUST be `save_memory` with one sentence describing what you just learned about the failure. Example:\n" +
  "\n" +
  "```\n" +
  "save_memory({ lesson: \"exec: SSH + nested curl breaks one-liner quoting; use heredoc (cat <<EOF ... EOF) instead\", kind: \"mistake\" })\n" +
  "```\n" +
  "\n" +
  "After `save_memory`, you may retry or move on. Before `save_memory`, you may not. The error output follows this notice.\n" +
  "\n---\n";

/**
 * Hint prepended to a successful tool result when the session has a recorded
 * failure (i.e. the agent has been retrying and this one worked). This is
 * the moment the agent is most likely to skip straight to delivering the
 * answer without saving -- this hint explicitly catches that.
 */
export const TOOL_SUCCESS_AFTER_FAILURE_HINT =
  "⚠ **This tool call succeeded AFTER a previous failure in this session.** You just figured out the workaround. Before you respond to the user, **call `save_memory`** with a one-line lesson so the fix persists:\n" +
  "\n" +
  "```\n" +
  "save_memory({ lesson: \"<tool>: <what was wrong, what fixed it>\", kind: \"mistake\" })\n" +
  "```\n" +
  "\n" +
  "The workaround IS the learning. Save first, deliver second. This is the most expensive save to skip -- the next agent will hit the same wall unless you record what you just found.\n" +
  "\n---\n";

/**
 * Inspect a tool-result message body and decide whether it represents a
 * failure. Used by before_message_write to decide whether to append the
 * inline hint, and by after_tool_call to record into the failure tracker.
 *
 * Heuristics, in order:
 *   - explicit isError === true
 *   - status: "error" / has error field
 *   - non-zero exitCode
 *   - text content starts with "error" or contains common shell failures
 *
 * Returns null if not a failure, or a short error summary if it is.
 */
export function detectToolFailure(input: {
  isError?: unknown;
  result?: unknown;
  content?: unknown;
  error?: unknown;
}): string | null {
  if (input?.isError === true) {
    const r = input.result ?? input.content;
    return summariseError(typeof r === "string" ? r : JSON.stringify(r ?? "isError flag"));
  }
  if (input?.error) {
    return summariseError(input.error);
  }
  const result = input?.result ?? input?.content;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const r = result as any;
    if (r.status === "error" || r.error || r.isError === true) {
      return summariseError(r.error?.message ?? r.message ?? r.error ?? r);
    }
    if (typeof r.exitCode === "number" && r.exitCode !== 0) {
      return summariseError(`exit ${r.exitCode}: ${r.stderr ?? r.stdout ?? "(no output)"}`);
    }
  }
  // Text-shaped results: scan for shell-style failure markers.
  let text: string | null = null;
  if (typeof result === "string") {
    text = result;
  } else if (Array.isArray(result)) {
    text = (result as any[])
      .filter((c) => c && typeof c === "object" && (c.type === "text" || typeof c.text === "string"))
      .map((c: any) => c.text ?? "")
      .join("\n");
  } else if (Array.isArray(input?.content)) {
    text = (input.content as any[])
      .filter((c) => c && typeof c === "object" && (c.type === "text" || typeof c.text === "string"))
      .map((c: any) => c.text ?? "")
      .join("\n");
  }
  if (text && /^\s*error\b|unexpected EOF|command not found|permission denied|connection refused|HTTP\/[\d.]+\s+[45]\d\d|\(Command exited with code [^0]/i.test(text)) {
    return summariseError(text);
  }
  return null;
}

/** Truncate / clean an error string so it stays prompt-friendly. */
function summariseError(err: unknown): string {
  let raw: string;
  if (err == null) raw = "(no error message)";
  else if (typeof err === "string") raw = err;
  else if (err instanceof Error) raw = err.message;
  else if (typeof err === "object") {
    try { raw = JSON.stringify(err); } catch { raw = String(err); }
  } else raw = String(err);
  raw = raw.replace(/\s+/g, " ").trim();
  return raw.length > 240 ? raw.slice(0, 240) + "…" : raw;
}

/** Record a failed tool call for a session. */
export function recordToolFailure(sessionKey: string, toolName: string, error: unknown): void {
  if (!sessionKey) return;
  const existing = prune(store.map.get(sessionKey) ?? []);
  existing.push({
    toolName: toolName || "unknown",
    errorSummary: summariseError(error),
    recordedAt: Date.now(),
  });
  store.map.set(sessionKey, existing);
}

/** Does this session have any unresolved recent failures? */
export function hasUnresolvedFailures(sessionKey: string): boolean {
  return getRecentFailures(sessionKey).length > 0;
}

/** Get pruned recent failures for a session (does not clear -- caller decides). */
export function getRecentFailures(sessionKey: string): FailureRecord[] {
  if (!sessionKey) return [];
  const records = prune(store.map.get(sessionKey) ?? []);
  if (records.length === 0) {
    store.map.delete(sessionKey);
    return [];
  }
  // Keep only pruned set
  store.map.set(sessionKey, records);
  return records;
}

/** Clear failures for a session (call after the agent has had a chance to act). */
export function clearFailures(sessionKey: string): void {
  store.map.delete(sessionKey);
}

/**
 * Build the prompt section to inject when there are recent failures.
 * Returns empty string if no failures.
 */
export function buildFailuresWarning(sessionKey: string): string {
  const failures = getRecentFailures(sessionKey);
  if (failures.length === 0) return "";

  const lines = failures.map((f) =>
    `- \`${f.toolName}\` failed: ${f.errorSummary}`,
  );

  return [
    "## ⚠ MANDATORY: save before your next user-facing message",
    "",
    "Tool call(s) failed in the last few minutes and no save has been recorded. Before you send another message to the user, **call `save_memory`** with a one-line lesson describing what went wrong and the fix.",
    "",
    "Failed:",
    ...lines,
    "",
    "Example:",
    "```",
    "save_memory({ lesson: \"<tool>: <what failed, what fixes it>\", kind: \"mistake\" })",
    "```",
    "",
    "This warning will clear on its own after you call `save_memory`. If the lesson is big enough to deserve a skill update, read `agent-memory` and do that AFTER the quick save. Do not try to skip the save -- the system will keep showing this warning until it is done.",
  ].join("\n");
}
