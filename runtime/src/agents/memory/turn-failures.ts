/**
 * Per-session tracker for failed/retried tool calls.
 *
 * The plugin's `after_tool_call` hook records any tool call that errored.
 * The `before_prompt_build` hook reads the recent failures for the current
 * session and prepends a reminder to the system prompt: "the last turn had
 * tool failures -- save the fix directly before continuing".
 *
 * This is a mechanical safety net for step 3 of the agent loop: even if the
 * agent ignores the prose rule in `nano-loop`, the next system-prompt build
 * surfaces the failure explicitly. A skill-note save or recognised direct
 * skill update clears it; otherwise the entry expires on the short TTL.
 *
 * Storage: in-memory Map keyed by sessionKey. Survives within a process,
 * lost on runtime restart. That's fine -- the goal is to nudge the agent
 * within the same conversation, not across cold boots.
 */

import { truncateForModel } from "../../infra/truncate-for-model.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { TOOL_NOT_FOUND_MESSAGE_REGEX } from "../tools/policy/not-found.js";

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
  /** Sessions that have switched the save-the-lesson prompts off. */
  promptsOff: Set<string>;
}

/**
 * The per-turn failure ledger, held on the process rather than in module scope.
 *
 * It was already process-wide, on the string key `__turnFailures`, because the
 * recorder and the reader sit in different halves: tool results are recorded
 * from the runtime hooks and read back when the next prompt is built. That
 * split widens here -- plugin code reaches this module through
 * `easy/plugin-sdk/easy-memory`, which the plugin loader evaluates in its own
 * graph -- so the key becomes a symbol on the same singleton helper the rest of
 * this chunk uses. Two ledgers would mean an agent's failures recorded in one
 * graph and the "you have already tried this" hint never shown from the other:
 * silent, and the repetition it exists to stop is the visible symptom.
 */
const store = resolveGlobalSingleton<FailureStore>(Symbol.for("easy.agents.memory.turn-failures"), () => ({
  map: new Map(),
  hintShown: new Set(),
  promptsOff: new Set(),
}));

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
 * Gives the already-loaded save tool's direct route. Loading another skill here
 * used to turn a one-line save into several discovery turns.
 */
export const TOOL_FAILURE_INLINE_HINT =
  "⚠ **The tool call below failed.**\n" +
  "\n" +
  "Distil the failure into a reusable correction or workaround before your next user-facing message; leave the run history in the session. Route it: if it relates to a skill AND is needed on every load of that skill, it belongs there -- follow its loaded `Saving changes:` line, or call `save_memory({ skill, lesson })`. If it relates to a skill but is not needed every time, it is a Memory Space save via `save_memory({})`, found by search when it matters. Do not search or load a memory skill first. The error output follows this notice.\n" +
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
  "Before you respond to the user, save the reusable correction or workaround; leave the run history in the session. Route it: if it relates to a skill AND is needed on every load of that skill, it belongs there -- follow its loaded `Saving changes:` line, or call `save_memory({ skill, lesson })`. If it relates to a skill but is not needed every time, it is a Memory Space save via `save_memory({})`. Do not search or load a memory skill first.\n" +
  "\n---\n";

/**
 * Error codes that represent EXPECTED outcomes of exploratory tool use --
 * the agent is probing for state and a negative answer is information, not
 * a problem to learn from. Failures with these codes are still surfaced to
 * the agent (the tool result body is unchanged) but the
 * direct `TOOL_FAILURE_INLINE_HINT` save instruction
 * prompt is suppressed and the failure is NOT recorded for the success-
 * after-failure hint either.
 *
 * Rationale: the save-the-lesson ceremony was costing 3-5 LLM turns per
 * failure (load memory guidance -> load save_memory -> auto-bump -> call
 * save_memory -> resume). For probe-shaped failures (look for X,
 * X isn't there) there's nothing learnable -- the agent's next move is
 * "OK, try Y" not "let me save that X-isn't-there is bad". Seen in the
 * wild on job 4849a0b1 (2026-05-21): the plan worker hit five
 * `workspace_read_file` / `flowdown_check_capabilities` not_found errors
 * during normal discovery, each triggered the full ceremony, ~half the
 * worker's turns were spent on rediscovery overhead rather than work.
 *
 * Add a code here only when the failure shape is truly exploratory --
 * not for config bugs (`no_session`, `no_agent`), not for infra
 * failures (`spawn_failed`), not for unexpected schema/data issues.
 * Those are real lessons the agent should save.
 */
/**
 * "Tool X not found" / "is not available" — the model called a tool that is not
 * loaded in this session. This is NOT a save-the-lesson moment: there is nothing
 * to learn (the fix is "load it or stop calling it"), and the dedicated
 * consecutive-failure loop tracker (the runtime's failure-loop-tracker.ts)
 * already owns this case with a targeted STOP directive on the tool-result
 * channel. Classifying it exploratory here suppresses the redundant
 * save-the-lesson ceremony that otherwise fired on every iteration of a
 * not-found loop (it both wasted Opus turns and competed with the real STOP
 * message). See the 440x `process`-not-found incident. The regex shape lives in
 * the runtime's not-found.ts (TOOL_NOT_FOUND_MESSAGE_REGEX), imported from its
 * owner rather than through the plugin-sdk seam -- a runtime module reading a
 * seam carries the seam's whole graph (chunk 22 measured +19 modules on two
 * unrelated seams when this one grew), and the seam is for plugin callers.
 */

/** The structured failure kinds the runtime producer attaches to a tool result.
 *  Mirrored here (not imported) because the plugin bundle cannot reach
 *  runtime/src — see tools/tool-error-context.ts for the source of truth. */
const TOOL_ERROR_KINDS: ReadonlySet<string> = new Set(["missing", "unsupported", "policy", "transient", "config"]);

function asPlainObject(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

/** Read the structured kind off a result's `errorContext`, if present + valid. */
function coerceErrorKind(value: unknown): string | undefined {
  const obj = asPlainObject(value);
  const kind = obj?.kind;
  return typeof kind === "string" && TOOL_ERROR_KINDS.has(kind) ? kind : undefined;
}

/**
 * Abort synthetics: when a run is aborted mid-call (user Stop, a superseding
 * message, sessions_yield, a timeout) the runtime pairs each pending tool call
 * with a synthetic error result -- "Not run: <reason-specific guidance>" or
 * the bare legacy "Aborted". Producer: runtime/src/agents/pi-tools.abort.ts
 * (message shape mirrored here, not imported -- the plugin bundle cannot reach
 * runtime/src). Nothing actually failed and there is nothing to learn, so
 * these classify as exploratory: without this, every user Stop stamped the
 * save-the-lesson banner onto the synthetic result and armed the MANDATORY
 * system-prompt warning -- nudging the agent to immediately re-run the very
 * tools the user had just stopped (seen on tenant 8192a3b5, 2026-07-07).
 */
const ABORT_SYNTHETIC_MESSAGE_REGEX = /^\s*(?:Not run:|Aborted\b)/;

/** Expected policy guards provide the correction inline; saving them creates noise. */
const NON_LEARNABLE_VALIDATION_REGEX =
  /\b(?:local_media_path_not_allowed|workspace_media_reference_invalid|workspace_media_access_denied|invalid_workspace_path)\b/;

/**
 * Ordinary transport state is useful to the current diagnosis but not a durable
 * lesson. A host being offline, refusing a socket, or timing out during an SSH
 * banner exchange should not trigger a durable-memory ceremony.
 */
const NON_LEARNABLE_TRANSIENT_TRANSPORT_REGEX =
  /\b(?:connection(?: to [^\r\n]+)? timed out|timed out during banner exchange|no route to host|destination host unreachable|network is unreachable|temporary failure in name resolution|connection reset by peer|connection refused|econnrefused|econnreset|etimedout)\b/i;

/**
 * Only command-producing tools may infer failure from unstructured shell text.
 * Content tools such as skills_load and read legitimately return documentation
 * containing phrases like "permission denied" and "command not found".
 */
const SHELL_TEXT_FAILURE_TOOLS: ReadonlySet<string> = new Set([
  "exec",
  "process",
  "bash",
  "shell",
  "terminal",
  "oc_exec",
]);

function shouldScanShellFailureText(toolName: unknown): boolean {
  if (typeof toolName !== "string" || !toolName.trim()) {
    return true;
  }
  return SHELL_TEXT_FAILURE_TOOLS.has(toolName.trim());
}

function isNonLearnableTransientTransport(value: unknown): boolean {
  const text = typeof value === "string" ? value : summariseError(value);
  return NON_LEARNABLE_TRANSIENT_TRANSPORT_REGEX.test(text);
}

const EXPLORATORY_ERROR_CODES: ReadonlySet<string> = new Set([
  // Resource probes: file/path doesn't exist, search returned nothing.
  // workspace_read_file / workspace_search / context_search / agents_list
  // / job_status (job-id probes) / flowdown_check_capabilities all return
  // this for "checked, not there" which is a legitimate exploratory outcome.
  "not_found",
  // Task lifecycle idempotency: trying to claim an already-claimed task,
  // complete an already-done task. The agent learns "OK someone else has
  // it / it's already finished" and moves on -- nothing to save.
  "invalid_status",
  // Dependency check during planning: task A depends on B; B isn't done;
  // claim is correctly blocked. Expected during multi-phase orchestration.
  "blocked",
  // A Flowdown plan is intentionally immutable after it binds the first build.
  // The rejection already directs evidence to the typed result or requires a
  // fresh compile stage, so it is a guard outcome rather than a new lesson.
  "flowdown_compile_plan_locked",
  // Media validation: the caller should use the authorised Workspace link or
  // the trusted scratch root named in the remedy. Re-saving that fixed product
  // contract as a skill lesson creates contradictory notes.
  "local_media_path_not_allowed",
  "workspace_media_reference_invalid",
  "workspace_media_access_denied",
]);

export interface FailureDetection {
  /** Short, prompt-friendly error summary. */
  summary: string;
  /**
   * True when the failure is non-learnable: an expected exploratory shape
   * (resource probe returned not-found, idempotent retry, dependency wait) or
   * transient transport state. Callers
   * skip the save-the-lesson hint AND skip recording into the per-session
   * failure tracker, so no follow-on success-after-failure hint fires
   * either. The error is still surfaced to the agent unchanged.
   */
  exploratory: boolean;
}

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
 * Returns null if not a failure, otherwise a {summary, exploratory}
 * record. Callers MUST check `exploratory` before injecting the
 * "save the lesson" hint or recording into the failure tracker.
 */
export function detectToolFailure(input: {
  /** Tool identity. Shell-text inference is limited to command-producing tools
   *  so successful content cannot be mistaken for its quoted examples. */
  toolName?: unknown;
  isError?: unknown;
  result?: unknown;
  content?: unknown;
  error?: unknown;
  /** The tool-result message `details` (or a nested result.details). Tools that
   *  RETURN a failure keep isError=false and carry { status, error, errorContext }
   *  here — invisible to the content/text scan below (the body is a JSON blob). */
  details?: unknown;
}): FailureDetection | null {
  if (input?.isError === true) {
    const r = input.result ?? input.content;
    // isError flag bypasses the exploratory check -- runtime flagged
    // this as an error; assume the agent should learn from it. EXCEPT
    // "Tool X not found" / "is not available" (owned by the loop tracker,
    // not the save-the-lesson ceremony -- see regex note above) and abort
    // synthetics ("Not run: ..." -- nothing ran, nothing to learn).
    const summary = summariseError(typeof r === "string" ? r : JSON.stringify(r ?? "isError flag"));
    return {
      summary,
      exploratory:
        TOOL_NOT_FOUND_MESSAGE_REGEX.test(summary) ||
        ABORT_SYNTHETIC_MESSAGE_REGEX.test(summary) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
        isNonLearnableTransientTransport(summary),
    };
  }
  if (input?.error) {
    const summary = summariseError(input.error);
    // A thrown AbortError lands here as a plain error field; same abort
    // synthetic, same classification (see ABORT_SYNTHETIC_MESSAGE_REGEX).
    return {
      summary,
      exploratory:
        ABORT_SYNTHETIC_MESSAGE_REGEX.test(summary) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
        isNonLearnableTransientTransport(summary),
    };
  }
  // Structured details envelope — the authoritative discriminator for tools that
  // RETURN a failure ({status:"error"}) rather than throw. The content/text scan
  // further down can't see it (the result body is a JSON blob), which is why the
  // success-after-failure hint used to mis-fire on a failed oc_message send. Read
  // it from wherever it sits: the message's own details, or a nested
  // result.details / content.details.
  const envelope =
    asPlainObject(input?.details) ??
    asPlainObject((input?.result as Record<string, unknown> | undefined)?.details) ??
    asPlainObject((input?.content as Record<string, unknown> | undefined)?.details);
  if (envelope) {
    const errorKind = coerceErrorKind(envelope.errorContext);
    const status = typeof envelope.status === "string" ? envelope.status.toLowerCase() : "";
    // Match runtime's own isToolResultError, which counts only "error"/"timeout"
    // as a tool error — NOT "failed". A bare {status:"failed"} (exec timeout,
    // process-inspection result like "No active session found") with no
    // errorContext falls through to the text-scan fallback, exactly as before, so
    // we don't re-arm the save-the-lesson ceremony on benign command failures.
    const isFailureStatus = status === "error" || status === "timeout";
    if (errorKind || isFailureStatus) {
      const code =
        typeof envelope.code === "string"
          ? envelope.code
          : typeof envelope.error?.code === "string"
            ? envelope.error.code
            : typeof envelope.error === "string"
              ? envelope.error
              : "";
      const summary = summariseError(
        envelope.error?.message ?? envelope.message ?? envelope.error ?? status ?? "error",
      );
      // "missing" (unloaded/unknown tool) is owned by the loop tracker — keep it
      // exploratory so it does not also fire the save-the-lesson hint, matching
      // the not-found regex case above.
      const exploratory =
        errorKind === "missing" ||
        errorKind === "transient" ||
        EXPLORATORY_ERROR_CODES.has(code) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary);
      return {
        summary,
        exploratory,
      };
    }
  }
  const result = input?.result ?? input?.content;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const r = result as any;
    if (r.status === "error" || r.error || r.isError === true) {
      const code =
        typeof r.code === "string"
          ? r.code
          : typeof r.error?.code === "string"
            ? r.error.code
            : typeof r.error === "string"
              ? r.error
              : "";
      const summary = summariseError(r.error?.message ?? r.message ?? r.error ?? r);
      return {
        summary,
        exploratory:
          EXPLORATORY_ERROR_CODES.has(code) ||
          NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
          isNonLearnableTransientTransport(summary),
      };
    }
    if (typeof r.exitCode === "number" && r.exitCode !== 0) {
      const summary = summariseError(`exit ${r.exitCode}: ${r.stderr ?? r.stdout ?? "(no output)"}`);
      return { summary, exploratory: isNonLearnableTransientTransport(summary) };
    }
  }
  // Text-shaped results: scan for shell-style failure markers.
  let text: string | null = null;
  if (typeof result === "string") {
    text = result;
  } else if (Array.isArray(result)) {
    text = result
      .filter((c) => c && typeof c === "object" && (c.type === "text" || typeof c.text === "string"))
      .map((c: any) => c.text ?? "")
      .join("\n");
  } else if (Array.isArray(input?.content)) {
    text = input.content
      .filter((c) => c && typeof c === "object" && (c.type === "text" || typeof c.text === "string"))
      .map((c: any) => c.text ?? "")
      .join("\n");
  }
  const leadingError = !!text && /^\s*error\b/i.test(text);
  const shellFailure =
    !!text &&
    shouldScanShellFailureText(input?.toolName) &&
    /unexpected EOF|command not found|permission denied|connection refused|HTTP\/[\d.]+\s+[45]\d\d|\(Command exited with code [^0]/i.test(
      text,
    );
  if (text && (leadingError || shellFailure)) {
    return {
      summary: summariseError(text),
      exploratory:
        TOOL_NOT_FOUND_MESSAGE_REGEX.test(text) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(text) ||
        isNonLearnableTransientTransport(text),
    };
  }
  // "Tool X not found" on its own doesn't match the shell-error markers above,
  // but it IS a failure the loop tracker must see surfaced as exploratory.
  if (text && TOOL_NOT_FOUND_MESSAGE_REGEX.test(text)) {
    return { summary: summariseError(text), exploratory: true };
  }
  // An abort synthetic that arrives text-only (no isError flag) is still a
  // non-run, not a success -- classify it exploratory so the success-after-
  // failure hint cannot fire on it.
  if (text && ABORT_SYNTHETIC_MESSAGE_REGEX.test(text)) {
    return { summary: summariseError(text), exploratory: true };
  }
  if (text && NON_LEARNABLE_VALIDATION_REGEX.test(text)) {
    return { summary: summariseError(text), exploratory: true };
  }
  return null;
}

/** Truncate / clean an error string so it stays prompt-friendly. */
function summariseError(err: unknown): string {
  let raw: string;
  if (err == null) {
    raw = "(no error message)";
  } else if (typeof err === "string") {
    raw = err;
  } else if (err instanceof Error) {
    raw = err.message;
  } else if (typeof err === "object") {
    try {
      raw = JSON.stringify(err);
    } catch {
      raw = textFromUnknown(err);
    }
  } else {
    raw = textFromUnknown(err);
  }
  raw = raw.replace(/\s+/g, " ").trim();
  return truncateForModel(raw, 240, { what: "error" });
}

/** Record a failed tool call for a session. */
export function recordToolFailure(sessionKey: string, toolName: string, error: unknown): void {
  if (!sessionKey) {
    return;
  }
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
  if (!sessionKey) {
    return false;
  }
  if (!hasUnresolvedFailures(sessionKey)) {
    return false;
  }
  if (store.hintShown.has(sessionKey)) {
    return false;
  }
  store.hintShown.add(sessionKey);
  return true;
}

/** Get pruned recent failures for a session (does not clear -- caller decides). */
export function getRecentFailures(sessionKey: string): FailureRecord[] {
  if (!sessionKey) {
    return [];
  }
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
 * Switch the save-the-lesson prompts off for one session.
 *
 * These prompts are a mechanical safety net, and they work: they fire after
 * every non-exploratory tool failure and they are persuasive. That is the
 * problem for a session that has been told to leave nothing behind. The
 * v0.3.193 shakedown was the third run running where an agent under an explicit
 * no-memory brief wrote a durable skill note, and each time the mechanism was
 * the same -- a runtime prompt arriving at the moment of failure beats a line
 * read at the start.
 *
 * A skill that owns a session's working mode declares
 * `metadata.easy.memoryPrompts: false`, and loading it lands here. Prose
 * against a prompt is a losing argument; a flag is not.
 *
 * Session-scoped and in memory, like the failure ledger itself: a session that
 * outlives a restart is asked afresh, which is the same bargain the rest of
 * this module makes.
 */
export function setMemoryPromptsEnabled(sessionKey: string, enabled: boolean): void {
  if (!sessionKey) {
    return;
  }
  if (enabled) {
    store.promptsOff.delete(sessionKey);
    return;
  }
  store.promptsOff.add(sessionKey);
}

/** Whether this session still receives the save-the-lesson prompts. */
export function memoryPromptsEnabled(sessionKey: string): boolean {
  return !sessionKey || !store.promptsOff.has(sessionKey);
}

/**
 * Carry a suppressed session's no-trace working mode onto a session it spawns.
 *
 * The v0.3.196 shakedown ran its driver under `no-notes` and its job workers
 * still wrote a skill note (`custom-skills/job-worker/NOTES.md`, finding N5).
 * The mechanism was not the agent ignoring the rule -- the rule never reached
 * it. Suppression is keyed by session key, and a spawned worker gets a fresh
 * one, so it inherited neither the switch nor the skill body that carries the
 * prose. Every agent asked answered "none", truthfully; only a filesystem sweep
 * found the write.
 *
 * Three properties, each deliberate:
 *
 * - **Copied at spawn, not read through the parent.** The child is stamped once,
 *   here, while it is being created. A parent that later re-loads a skill, or
 *   has its prompts switched back on, must not silently change the regime a
 *   running child has already been briefed under.
 * - **One-way.** An unsuppressed parent writes nothing at all, so a session
 *   spawned outside a no-trace mode is byte-identical to what it was before this
 *   existed. This function can only ever switch prompts off.
 * - **An explicit setting on the child wins.** Inheritance runs once, at spawn,
 *   before the child's first turn; any later `setMemoryPromptsEnabled` on the
 *   child -- a suppressing skill it loads itself, or a deliberate re-enable --
 *   is a subsequent write and takes precedence.
 *
 * Called wherever a new session is born from a running one and already inherits
 * its Project (`inheritSessionProjectId`): the subagent spawn, the ACP spawn and
 * the team-chat first contact. `turn-failures.inheritance.test.ts` pins that the
 * two lists stay the same.
 */
export function inheritMemoryPrompts(parentSessionKey: string, childSessionKey: string): void {
  if (!parentSessionKey || !childSessionKey || parentSessionKey === childSessionKey) {
    return;
  }
  if (memoryPromptsEnabled(parentSessionKey)) {
    return;
  }
  store.promptsOff.add(childSessionKey);
}

/**
 * The notice a suppressed session carries in its prompt, every turn.
 *
 * Switching the save-the-lesson prompts off is half the regime: it stops the
 * runtime asking. The other half is the session knowing it is under a no-trace
 * mode at all, and until N5 that arrived only as the body of the skill that set
 * the switch. A session that inherited the mode from its parent has no such
 * skill pinned, so without this it would be suppressed and unaware -- the switch
 * would stop the prompts and nothing would stop `save_memory`.
 *
 * Deliberately the same text for the parent and the child. The parent's own
 * skill says more and says it first; this is the line that survives into
 * everything the parent spawns.
 */
export const MEMORY_SUPPRESSED_NOTICE = [
  "## Memory suppressed for this session",
  "",
  "This session runs under a no-trace working mode. Nothing durable is written about it, its subject, or what you learn doing it: no `save_memory` for any reason, no skill `NOTES.md`, no edits to a skill, no writes to a memory system or an inbox, no note to your future self anywhere. The runtime's own save-the-lesson prompts are switched off here for the same reason, so nothing is asking you to save; if something does, say so in your reply.",
  "",
  "This is about durable memory, not about doing the work. Produce what you were asked to produce, write every file the brief asks for, and put your findings, surprises and warnings in your reply -- that is where they belong, and the person reading it has the wider context to decide whether anything becomes durable.",
].join("\n");

/** The no-trace notice for this session, or "" when it is not suppressed. */
export function buildMemorySuppressedNotice(sessionKey: string): string {
  return memoryPromptsEnabled(sessionKey) ? "" : MEMORY_SUPPRESSED_NOTICE;
}

/** A successful call that directly persisted a correction to an existing skill. */
export function isDirectSkillSave(toolName: unknown, params: unknown): boolean {
  if (!params || typeof params !== "object") {
    return false;
  }
  const raw = params as Record<string, unknown>;
  if (toolName === "project_skills_admin") {
    return raw.action === "update";
  }
  if (toolName !== "edit") {
    return false;
  }
  const filePath = raw.path ?? raw.file_path ?? raw.filePath;
  return typeof filePath === "string" && /(?:^|[\\/])SKILL\.md$/i.test(filePath.trim());
}

/**
 * Build the prompt section to inject when there are recent failures.
 * Returns empty string if no failures.
 */
export function buildFailuresWarning(sessionKey: string): string {
  if (!memoryPromptsEnabled(sessionKey)) {
    return "";
  }
  const failures = getRecentFailures(sessionKey);
  if (failures.length === 0) {
    return "";
  }

  const lines = failures.map((f) => `- \`${f.toolName}\` failed: ${f.errorSummary}`);

  return [
    "## ⚠ MANDATORY: save the fix before your next user-facing message",
    "",
    "Tool call(s) failed in the last few minutes and the lesson may not have been saved. Before you send another message to the user, persist the reusable correction or workaround. The failure list below is evidence; its run history stays in the session. Do not search or load a memory skill first.",
    "",
    "Failed:",
    ...lines,
    "",
    "**Both halves decide it: does this relate to the skill that owns this tool / API / area, AND is it needed on every load of that skill?** If yes, save it there: when the skill is already loaded, follow its `Saving changes:` line, and a permitted body update is the complete save -- do not also create a duplicate note. If the skill is not loaded or its route is uncertain, use `save_memory({ skill, lesson })` rather than searching only to classify it.",
    "",
    "If it relates to the skill but is not needed every time, it is a Memory Space save via `save_memory({})` instead -- search finds it there, while a skill note is prompt text every future load of that skill pays for. Edit the relevant `.flow.md` if a flow itself is broken.",
    "",
    "Do not skip the save before responding.",
  ].join("\n");
}
