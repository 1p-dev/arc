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
import {
  EXEC_CANCELLED_STOP_TEXT,
  EXEC_DISK_SAFEGUARD_STOP_TEXT,
  execExitCodeLine,
} from "../bash-tools.exec-stop-reasons.js";
import { TOOL_NOT_FOUND_MESSAGE_REGEX } from "../tools/policy/not-found.js";
import {
  isMarkedToolRefusal,
  isPlatformRefusalCode,
  readPlatformRefusalCode,
  readPlatformRefusalCodeFromText,
} from "../tools/tool-refusal.js";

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

/**
 * The per-turn failure ledger, held on the process rather than in module scope.
 *
 * It was already process-wide, on the string key `__turnFailures`, because the
 * recorder and the reader sit in different halves: tool results are recorded
 * from the runtime hooks and read back when the next prompt is built. That
 * split widens here -- plugin code reaches this module through
 * `player-one/plugin-sdk/player-one-memory`, which the plugin loader evaluates in its own
 * graph -- so the key becomes a symbol on the same singleton helper the rest of
 * this chunk uses. Two ledgers would mean an agent's failures recorded in one
 * graph and the "you have already tried this" hint never shown from the other:
 * silent, and the repetition it exists to stop is the visible symptom.
 */
const store = resolveGlobalSingleton<FailureStore>(Symbol.for("player-one.agents.memory.turn-failures"), () => ({
  map: new Map(),
  hintShown: new Set(),
}));

function prune(records: FailureRecord[]): FailureRecord[] {
  const cutoff = Date.now() - FAILURE_TTL_MS;
  return records.filter((r) => r.recordedAt >= cutoff).slice(-MAX_PER_SESSION);
}

/**
 * Note on a failed tool result, stored beside its content and read by the
 * model in a block of its own in front of it (`sessions/tool-result-note.ts`).
 * Frontier models are trained to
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
 * Note on a successful tool result when the session has a recorded failure —
 * i.e. the agent has been retrying and this one worked. Stored beside the
 * result, never in it, so a JSON result stays whole for every reader that
 * parses it (`sessions/tool-result-note.ts`). The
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
 * message). The regex shape lives in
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

/**
 * A command the platform itself stopped. The gateway's shutdown drain, a run
 * abort and a timeout all kill the exec child, and exec reports that as
 * "Command aborted by signal SIGTERM" after whatever output the command had
 * produced (producer: bash-tools.exec-runtime.ts, formatExecFailureReason).
 * Nothing about the command failed and there is nothing to distil. Without
 * this, the 0.3.221 roll stamped the save-the-lesson banner onto a helper's
 * exec that the container replacement had cut short, and the helper was
 * invited to write a memory about the platform restarting.
 */
const EXEC_SIGNAL_ABORT_REGEX = /\bCommand aborted (?:by signal SIG[A-Z0-9]+\b|before exit code was captured)/;

/**
 * The disk safeguard and a cancel stop a command the same way, and exec says
 * so in sentences it imports from the same module as this check (#811).
 */
const EXEC_PLATFORM_STOP_TEXTS = [EXEC_DISK_SAFEGUARD_STOP_TEXT, EXEC_CANCELLED_STOP_TEXT];

function isPlatformStoppedCommand(value: unknown): boolean {
  if (value == null) {
    return false;
  }
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else if (value instanceof Error) {
    raw = value.message;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = textFromUnknown(value);
    }
  }
  // Read the whole text, not the 240-character summary: the command's output
  // comes first and the reason sits after it.
  return EXEC_SIGNAL_ABORT_REGEX.test(raw) || EXEC_PLATFORM_STOP_TEXTS.some((text) => raw.includes(text));
}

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

/**
 * A command that ran to its end with exit code 0: `exec` (and `process poll`)
 * already reports the structured outcome `{ status: "completed", exitCode: 0 }`,
 * so words inside its output (logs, scripts or source code containing phrases
 * like "permission denied" or "command not found") must not mark it failed.
 */
function isCompletedZeroExitCommand(toolName: unknown, details: Record<string, unknown> | undefined): boolean {
  if (!details || !shouldScanShellFailureText(toolName)) {
    return false;
  }
  const status = typeof details.status === "string" ? details.status.toLowerCase() : "";
  return status === "completed" && details.exitCode === 0;
}

/**
 * A probe that answered with its exit code alone: a shell command that ran to
 * its end (`status: "completed"`), exited non-zero and printed nothing but
 * exec's exit line. `which` for a program that is not installed, `test -f` or
 * `[ -e ]` for a file that is not there, `grep -q` with no match: the exit code
 * IS the answer, and the v0.3.282 shakedown watched the save-a-lesson nudge
 * fire on `which` exiting 1. A command that printed anything, or that exec
 * reports as failed (a timeout, a signal, 126 or 127), keeps the nudge.
 */
function isExitCodeOnlyProbe(toolName: unknown, details: Record<string, unknown> | undefined): boolean {
  if (!details || !shouldScanShellFailureText(toolName) || details.status !== "completed") {
    return false;
  }
  const exitCode = details.exitCode;
  if (typeof exitCode !== "number" || exitCode === 0 || typeof details.aggregated !== "string") {
    return false;
  }
  return details.aggregated.replace(execExitCodeLine(exitCode), "").trim() === "";
}

/**
 * The file-reading tool, for which a file that is not there is an answer to
 * "is it there?", not a fault: the flowdown pre-flight reads `REVIEW.md`
 * before it writes it. Read from the errno code (`ENOENT`) the error carries,
 * never from the sentence around it.
 */
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["read"]);

function isMissingFileRead(toolName: unknown, summary: string): boolean {
  return typeof toolName === "string" && FILE_READ_TOOLS.has(toolName.trim()) && /\bENOENT\b/.test(summary);
}

function isNonLearnableTransientTransport(value: unknown): boolean {
  const text = typeof value === "string" ? value : summariseError(value);
  return NON_LEARNABLE_TRANSIENT_TRANSPORT_REGEX.test(text);
}

/**
 * The codes below used to live here, in a SECOND list of the same fact.
 *
 * `not_found`, `invalid_status`, `blocked`, `flowdown_compile_plan_locked` and
 * the media-validation trio were the nudge's private vocabulary of "the
 * platform answered correctly, do not distil this"; `tools/tool-refusal.ts`
 * held the other one. Two owners for a single distinction is the habitat this
 * defect kept coming back in -- a producer taught to one list stayed unknown to
 * the other, and each fix only ever widened the list it happened to be reading.
 * They are one list now, in the module that owns the verdict, and this reader
 * asks it rather than keeping a copy.
 *
 * `NON_LEARNABLE_VALIDATION_REGEX` below is NOT a copy of that vocabulary: it
 * reads the SENTENCE, for a producer that puts the name in its message rather
 * than in a code slot.
 */

/**
 * A REFUSAL is not a failure to learn from, and the nudge must never fire on
 * one.
 *
 * The banner ("distil the failure ... call save_memory") exists for a fault: a
 * thrown error, a timeout, an `UNAVAILABLE`. The 0.3.208 shakedown of
 * tenant-1a2b3c4e watched it render on the Vault's `kind_use_only` refusal, on a
 * `tools_load` `owner_only`, on a `channel_pairing` INVALID_REQUEST and on a
 * name that is not a tool (abnormality 2) -- every one of them the platform
 * answering correctly, and every one of them pointing the agent at a durable
 * memory write. The two 0.3.206 coordinator notes came from exactly that.
 *
 * The verdict is not re-derived here. `tools/tool-refusal.ts` owns it, and the
 * tool-execution boundary already reads the same module to pick the log level,
 * so the notice and the journal cannot disagree about what a refusal is.
 */
function isPlatformRefusal(params: { code?: unknown; envelope?: unknown }): boolean {
  return isMarkedToolRefusal(params.envelope) || isPlatformRefusalCode(params.code);
}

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
/** The text of every text-shaped content block, in order. */
function textBlocks(content: readonly unknown[]): string[] {
  return content
    .filter(
      (block): block is { type?: unknown; text?: unknown } =>
        Boolean(block) &&
        typeof block === "object" &&
        ((block as { type?: unknown }).type === "text" || typeof (block as { text?: unknown }).text === "string"),
    )
    .map((block) => (typeof block.text === "string" ? block.text : ""));
}

/** Every text-shaped block this input carries, wherever the caller put it. */
function inputTextBlocks(input: { result?: unknown; content?: unknown }): string[] {
  const result = input?.result ?? input?.content;
  if (typeof result === "string") {
    return [result];
  }
  if (Array.isArray(result)) {
    return textBlocks(result);
  }
  if (Array.isArray(input?.content)) {
    return textBlocks(input.content);
  }
  return [];
}

/**
 * Is this a coded refusal, and what should its summary read from?
 *
 * Every shape a refusal reaches this function in, read in one place: the mark
 * the tool boundary stamps on the envelope, the code on the envelope itself
 * (`details`, a nested `result.details`, or the result object), and the
 * serialised JSON in a text block for tools that build their result by hand and
 * attach no envelope at all (`oc-vault-tool.results.ts`).
 *
 * Returns the value to summarise, or `undefined` when this is not a refusal.
 */
function readRefusalSummarySource(input: { result?: unknown; content?: unknown; details?: unknown }): unknown {
  const envelopes = [
    asPlainObject(input?.details),
    asPlainObject((input?.result as Record<string, unknown> | undefined)?.details),
    asPlainObject((input?.content as Record<string, unknown> | undefined)?.details),
    asPlainObject(input?.result),
    asPlainObject(input?.content),
  ];
  for (const envelope of envelopes) {
    if (!envelope) {
      continue;
    }
    if (isMarkedToolRefusal(envelope) || readPlatformRefusalCode(envelope) !== undefined) {
      return envelope.error?.message ?? envelope.message ?? envelope.error ?? envelope.status ?? "error";
    }
  }
  // Read per BLOCK: `tools_load` appends its own annotation as a second block,
  // so the joined text is no longer a JSON document.
  return refusalTextBlocks(input).find((block) => readPlatformRefusalCodeFromText(block) !== undefined);
}

/**
 * The text blocks of a refusal, at EITHER hook's call shape.
 *
 * The two callers do not pass the same thing, and that is the hole the previous
 * two attempts fell through. `sessions/assistant-images-hooks.ts` passes the
 * message's own content array; `sessions/llm-capture-hooks.ts` passes
 * `event.result`, which is the whole tool result and keeps its blocks under
 * `.content`. `inputTextBlocks` reads only the first, so on the second call
 * shape an unstamped refusal had no text to read -- and that is the call site
 * that WRITES the failure store, and with it the success-after-failure hint and
 * `buildFailuresWarning`. Reading one hook's shape and calling the job done is
 * how the 0.3.210 shakedown still found the hint firing behind a correct
 * refusal (re-read 3).
 *
 * Only the refusal read unwraps. The shell-text fault scan further down keeps
 * `inputTextBlocks` exactly as it was, so a genuine fault is classified from
 * the same evidence it always was.
 */
function refusalTextBlocks(input: { result?: unknown; content?: unknown }): string[] {
  const direct = inputTextBlocks(input);
  if (direct.length > 0) {
    return direct;
  }
  const nested = asPlainObject(input?.result)?.content ?? asPlainObject(input?.content)?.content;
  return Array.isArray(nested) ? textBlocks(nested) : [];
}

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
  // A refusal is not a fault, however `isError` is set -- so this is read
  // first, before any branch below can return.
  //
  // `sessions/assistant-images-hooks.ts` passes `isError: msg.isError` through
  // with the rest, and the tool-result boundary derives that flag from
  // `isToolResultError`, which is true for every coded refusal envelope
  // (`{status:"error", error:"owner_only"}` and the Vault's `{ok:false, ...}`
  // alike). The `isError` branch therefore returned before anything read the
  // mark the boundary had taken the trouble to stamp, and the int-8 probe of
  // mai watched the save_memory nudge render on a stamped refusal
  // (`.local/next-stage/mai-probe-int8.md`, FAIL 2). `exploratory: true` keeps
  // it out of the nudge AND out of the per-session tracker, so the
  // success-after-failure hint cannot fire behind it either.
  const refusalSource = readRefusalSummarySource(input);
  if (refusalSource !== undefined) {
    return { summary: summariseError(refusalSource), exploratory: true };
  }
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
        isPlatformStoppedCommand(r) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
        isNonLearnableTransientTransport(summary) ||
        isMissingFileRead(input.toolName, summary),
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
        isPlatformStoppedCommand(input.error) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
        isNonLearnableTransientTransport(summary) ||
        isMissingFileRead(input.toolName, summary),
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
        isPlatformRefusal({ code, envelope }) ||
        isPlatformStoppedCommand(envelope.error?.message ?? envelope.message ?? envelope.error) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
        isMissingFileRead(input?.toolName, summary);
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
          isPlatformRefusal({ code, envelope: r }) ||
          isPlatformStoppedCommand(r.error?.message ?? r.message ?? r.error ?? r) ||
          NON_LEARNABLE_VALIDATION_REGEX.test(summary) ||
          isNonLearnableTransientTransport(summary),
      };
    }
    if (typeof r.exitCode === "number" && r.exitCode !== 0) {
      const summary = summariseError(`exit ${r.exitCode}: ${r.stderr ?? r.stdout ?? "(no output)"}`);
      return { summary, exploratory: isNonLearnableTransientTransport(summary) };
    }
  }
  if (isCompletedZeroExitCommand(input?.toolName, envelope)) {
    return null;
  }
  // Text-shaped results: scan for shell-style failure markers. A refusal whose
  // only copy of its code is the serialised JSON in a text block was already
  // read and returned at the top of this function.
  const blocks = inputTextBlocks(input);
  const text: string | null = blocks.length > 0 ? blocks.join("\n") : null;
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
        isPlatformStoppedCommand(text) ||
        NON_LEARNABLE_VALIDATION_REGEX.test(text) ||
        isNonLearnableTransientTransport(text) ||
        isExitCodeOnlyProbe(input?.toolName, envelope),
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
  // The same for a command the platform stopped (see EXEC_SIGNAL_ABORT_REGEX).
  if (text && isPlatformStoppedCommand(text)) {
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
