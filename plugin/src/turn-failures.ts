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
 * agent ignores the prose rule in `nano-loop`, the next system-prompt build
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
  /** Sessions where the success-after-failure hint has already been shown
   *  for the current failure cluster. Reset on each new recorded failure. */
  hintShown: Set<string>;
}

const store: FailureStore = ((globalThis as any).__turnFailures ??= { map: new Map(), hintShown: new Set() });
// Migration safety: older globalThis value may not have the hintShown set.
if (!(store as any).hintShown) (store as any).hintShown = new Set();

function prune(records: FailureRecord[]): FailureRecord[] {
  const cutoff = Date.now() - FAILURE_TTL_MS;
  return records.filter((r) => r.recordedAt >= cutoff).slice(-MAX_PER_SESSION);
}

/**
 * Hint prepended to a failed tool result. Frontier models are trained to
 * be skeptical of instructions in tool outputs (prompt-injection defense),
 * so this won't force compliance on its own — but it may still prime the
 * agent's next thought toward saving, and the trusted system-prompt warning
 * (buildFailuresWarning) picks up from here.
 *
 * Points the agent at the `agent-memory` skill so it gets the decision tree
 * (skill update preferred, engram fallback), not a raw tool-call instruction.
 */
export const TOOL_FAILURE_INLINE_HINT =
  "⚠ **The tool call below failed.**\n" +
  "\n" +
  "Read the `agent-memory` skill and save the lesson before your next user-facing message. The best place is almost always a one-line update to the skill that documents this tool or area — that reaches every agent, not just your future sessions. `save_memory` is the project-local fallback. The error output follows this notice.\n" +
  "\n---\n";

/**
 * Hint prepended to a successful tool result when the session has a recorded
 * failure — i.e. the agent has been retrying and this one worked. The
 * "workaround found" moment is where agents are most likely to skip straight
 * to delivering an answer without saving; this hint catches that specific
 * moment. Same caveat about prompt-injection defense applies.
 */
export const TOOL_SUCCESS_AFTER_FAILURE_HINT =
  "⚠ **This tool call succeeded AFTER a previous failure in this session.** You just figured out the workaround — that IS the learning.\n" +
  "\n" +
  "Before you respond to the user: read the `agent-memory` skill and save it. A one-line update to the skill that owns this tool / API / area is the most valuable save — it loads automatically for every agent reading that skill. Skip `save_memory` here unless the lesson is genuinely project-local.\n" +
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
  // New failure → re-arm the success-hint so the next success triggers it again.
  store.hintShown.delete(sessionKey);
}

/** Does this session have any unresolved recent failures? */
export function hasUnresolvedFailures(sessionKey: string): boolean {
  return getRecentFailures(sessionKey).length > 0;
}

/**
 * Should the "tool succeeded after a previous failure" hint fire for this
 * session right now? Yes only if (a) there's an unresolved failure and
 * (b) the hint has not already been shown for this failure cluster.
 *
 * Caller must invoke this exactly once per candidate tool_result — it also
 * marks the hint as shown, so subsequent successes stay quiet until a new
 * failure arms it again via recordToolFailure().
 */
export function consumeSuccessHint(sessionKey: string): boolean {
  if (!sessionKey) return false;
  if (!hasUnresolvedFailures(sessionKey)) return false;
  if (store.hintShown.has(sessionKey)) return false;
  store.hintShown.add(sessionKey);
  return true;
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
  store.hintShown.delete(sessionKey);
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
    "## ⚠ MANDATORY: save the fix before your next user-facing message",
    "",
    "Tool call(s) failed in the last few minutes and no save has been recorded. Before you send another message to the user, **read the `agent-memory` skill and save the lesson**.",
    "",
    "Failed:",
    ...lines,
    "",
    "**First choice: update the skill that owns this tool / API / area.** A one-line hint inside the right SKILL.md loads automatically for every agent that reads that skill -- it reaches the whole fleet, not just your future sessions. For tool failures, the lesson almost always belongs in a skill.",
    "",
    "Fallbacks: `save_memory` (quick one-line entry into `engram/memory.md` -- use only for project-local facts you alone need to remember), or edit the relevant `.flow.md` if a flow itself is broken. `agent-memory` has the decision tree and the file-level how-to.",
    "",
    "This warning clears once any save is recorded. Do not skip -- the warning will keep showing until the lesson is persisted.",
  ].join("\n");
}
