import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { cutBesideValues, storedValueSafeCut } from "../vault/exact-scrub.js";
import { formatByteCap, formatCount, formatRetention, splitShownBudget } from "./bash-tools.exec-node-output.js";
import type { NodeShellRunResult, NodeShellSession } from "./bash-tools.exec-node-shell-contract.js";

/**
 * Turn a `shell.run` result into the text the model reads.
 *
 * Ruling 4 of `private-repo/1p/plans/sidekick/sections/05-full-access.md`: nothing is done or dropped
 * silently. So both streams appear, labelled, and an empty one says it is empty
 * rather than being omitted (an omitted stream reads as "there was no error").
 * The computer, the shell, the exit code, the timeout, the shell session's
 * state, the references substituted and the number of values scrubbed are all
 * stated, and a cut output says how much was cut and how to read the rest.
 *
 * The result shows a budget's worth of output, not all of it: see
 * `bash-tools.exec-node-output.ts` for why the shown, retained and wire limits
 * are three different numbers.
 */

const EMPTY = "(empty)";

function describeComputer(result: NodeShellRunResult): string {
  const name = result.computer.name ?? "the paired computer";
  const platform = [result.computer.platform, result.computer.osVersion].filter(Boolean).join(" ");
  return platform ? `${name} (${platform})` : name;
}

/**
 * The one spelling of the shell, so the streaming line and the finished header
 * name it the same way.
 *
 * The fallback differs on purpose and is the caller's to choose. A finished run
 * that never named its shell never will (`unknown shell`); a run that has only
 * just started may still name it in the exit result (`shell pending`). Neither
 * substitutes a shell the computer did not report -- the model would go on to
 * write PowerShell for a bash session.
 */
export function describeShellNameVersion(
  shell: { name?: string; version?: string } | undefined,
  whenUnnamed: string,
): string {
  const name = shell?.name;
  if (!name) {
    return whenUnnamed;
  }
  return shell.version ? `${name} ${shell.version}` : name;
}

function describeShell(result: NodeShellRunResult): string {
  return describeShellNameVersion(result.shell, "unknown shell");
}

function describeIdleTimeout(session: NodeShellSession): string {
  if (session.idleTimeoutMs === undefined) {
    return "idle timeout not reported";
  }
  if (session.idleTimeoutMs === 0) {
    return "no idle timeout";
  }
  return `idle timeout ${formatDurationCompact(session.idleTimeoutMs) ?? `${session.idleTimeoutMs}ms`}`;
}

export function describeShellSession(session: NodeShellSession): string {
  const cwd = session.cwd ? `, cwd ${session.cwd}` : "";
  switch (session.state) {
    case "new":
      return `new (${describeIdleTimeout(session)}${cwd})`;
    case "reused":
      return `reused${cwd ? ` (cwd ${session.cwd})` : ""}`;
    case "restarted-idle":
      return `restarted after the idle timeout, so the working directory and shell state were reset (${describeIdleTimeout(
        session,
      )}${cwd})`;
    case "restarted-crash":
      return `restarted after the shell exited, so the working directory and shell state were reset (${describeIdleTimeout(
        session,
      )}${cwd})`;
    default:
      return `not reported${cwd ? ` (cwd ${session.cwd})` : ""}`;
  }
}

export type NodeStreamCut = {
  /** Characters shown in the result. */
  shown: number;
  /** Characters that reached the gateway and are in the process registry. */
  received: number;
  /** Characters the computer produced, which may exceed what it sent. */
  produced: number;
  /** The computer hit its own cap, so the tail past `received` never crossed the wire. */
  companionCapped: boolean;
  /** Characters of this run the registry keeps for paging. */
  retainChars: number;
  retainMs: number;
  wireClampBytes: number;
  sessionId: string;
  /** The `process log` offset that resumes where this result stopped. */
  logOffset: number;
};

/**
 * Lines this text fully consumes, which is the `process log` offset after it.
 *
 * `process log` slices the retained output by LINE (`sliceLogLines`), and every
 * number in this marker is a CHARACTER count, so the two units must never be
 * left for the model to reconcile: it reconciled them by passing the character
 * count as the offset, read the empty slice past the end of a 20,000-line log
 * as lost output, and reported the retention broken when it was intact
 * (macOS lane 4, 2026-09-10). The marker therefore names the offset outright.
 *
 * A result cut mid-line leaves that line partly shown, and this counts only the
 * lines that ended, so paging from here re-reads the partial line whole rather
 * than resuming inside it. Overlapping one line is the honest side to err on:
 * the alternative silently drops the half the result never showed.
 */
export function linesConsumedBy(text: string): number {
  let lines = 0;
  let at = text.indexOf("\n");
  while (at !== -1) {
    lines += 1;
    at = text.indexOf("\n", at + 1);
  }
  return lines;
}

/**
 * Say what was cut, where the rest is, and where it is not.
 *
 * Three different losses can happen to one stream and the model needs to tell
 * them apart, because the remedy differs: the gateway showed a budget's worth
 * (page the rest), the registry kept a bounded slice (raise the retention or
 * background the run), or the computer itself capped the run before sending
 * (those bytes do not exist anywhere -- re-run with a filter). Naming only the
 * first would make `process log` look broken when it is the second or third.
 */
export function buildStreamTruncationMarker(cut: NodeStreamCut): string {
  const clauses: string[] = [];
  if (cut.received > cut.shown) {
    const pageable = Math.min(cut.received, cut.retainChars);
    clauses.push(
      `process log sessionId=${cut.sessionId} offset=${cut.logOffset} reads the rest ` +
        `(offset and limit count lines, not chars), retained for ${formatRetention(cut.retainMs)}`,
    );
    if (pageable < cut.received) {
      clauses.push(`only the first ${formatCount(pageable)} chars were retained`);
    }
  }
  if (cut.companionCapped) {
    clauses.push(`the computer capped the output at ${formatByteCap(cut.wireClampBytes)}, so the rest was never sent`);
  }
  const head = `output truncated: showing first ${formatCount(cut.shown)} of ${formatCount(cut.produced)} chars`;
  return `[${[head, ...clauses].join("; ")}]`;
}

function streamCut(params: {
  text: string;
  produced: number | undefined;
  companionCapped: boolean;
  budget: number;
  limits: { retainChars: number; retainMs: number; wireClampBytes: number };
  sessionId: string;
  /**
   * Lines of this run that sit before this stream in the retained log.
   *
   * The registry holds one aggregated string per run and both streams are
   * appended to it, stdout first (`bash-tools.exec-host-node-shell.ts`), so a
   * `process log` offset is an offset into the pair rather than into one
   * stream. Zero for stdout; stdout's own line count for stderr.
   */
  baseLogOffset: number;
  values: readonly string[];
}): { text: string; marker: string } {
  const received = params.text.length;
  // A stored value the cut would run through is left out whole, as is one the computer cut off at its own cap.
  const end = params.companionCapped ? storedValueSafeCut(params.text, params.values) : received;
  const shown = cutBesideValues(params.text, Math.min(end, params.budget), params.values, "back");
  const produced = Math.max(received, params.produced ?? received);
  const text = shown === received ? params.text : params.text.slice(0, shown);
  if (shown === received && !params.companionCapped) {
    return { text, marker: "" };
  }
  return {
    text,
    marker: buildStreamTruncationMarker({
      shown,
      received,
      produced,
      companionCapped: params.companionCapped,
      retainChars: params.limits.retainChars,
      retainMs: params.limits.retainMs,
      wireClampBytes: params.limits.wireClampBytes,
      sessionId: params.sessionId,
      logOffset: params.baseLogOffset + linesConsumedBy(text),
    }),
  };
}

export type NodeShellResultLimits = {
  /** Combined stdout+stderr characters this result may show. */
  shownChars: number;
  retainChars: number;
  retainMs: number;
  wireClampBytes: number;
};

export function buildNodeShellResultText(params: {
  result: NodeShellRunResult;
  sessionId: string;
  /** Reference ids the gateway resolved, whatever the computer echoed back. */
  substitutedRefs: readonly string[];
  /** Run-notice endpoint ids resolved into `env` for this run. */
  substitutedRunNoticeRefs?: readonly string[];
  scrubbedMatches: number;
  /** Stored values no cut may run through. */
  storedValues?: readonly string[];
  limits: NodeShellResultLimits;
  warningText?: string;
}): string {
  const { result, limits } = params;
  // Both streams cut against one shared budget, stderr guaranteed its share:
  // an explanation in stderr must survive a chatty stdout (ruling 4).
  const budget = splitShownBudget(result.stdout.length, result.stderr.length, limits.shownChars);
  const stdout = streamCut({
    text: result.stdout,
    produced: result.totalBytes.stdout,
    companionCapped: result.truncated.stdout === true,
    budget: budget.stdout,
    values: params.storedValues ?? [],
    limits,
    sessionId: params.sessionId,
    baseLogOffset: 0,
  });
  const stderr = streamCut({
    text: result.stderr,
    produced: result.totalBytes.stderr,
    companionCapped: result.truncated.stderr === true,
    budget: budget.stderr,
    values: params.storedValues ?? [],
    limits,
    sessionId: params.sessionId,
    // The whole of stdout is in the log before stderr starts, however little of
    // it this result showed.
    baseLogOffset: linesConsumedBy(result.stdout),
  });
  const lines: string[] = [];
  if (params.warningText?.trim()) {
    lines.push(params.warningText.trim(), "");
  }
  lines.push(`computer: ${describeComputer(result)}`);
  lines.push(`shell: ${describeShell(result)}`);
  lines.push(`shell session: ${describeShellSession(result.session)}`);
  lines.push("");
  lines.push("stdout:");
  lines.push(stdout.text.trimEnd() || EMPTY);
  if (stdout.marker) {
    lines.push(stdout.marker);
  }
  lines.push("");
  lines.push("stderr:");
  lines.push(stderr.text.trimEnd() || EMPTY);
  if (stderr.marker) {
    lines.push(stderr.marker);
  }
  lines.push("");
  lines.push(`exit code: ${result.exitCode === null ? "not reported" : result.exitCode}`);
  lines.push(`timed out: ${result.timedOut ? "yes" : "no"}`);
  if (params.substitutedRefs.length > 0) {
    const refs = params.substitutedRefs.map((id) => `vault:{${id}}`).join(", ");
    lines.push(
      `vault: substituted ${refs}; ${params.scrubbedMatches} value ${
        params.scrubbedMatches === 1 ? "occurrence" : "occurrences"
      } scrubbed from the output`,
    );
  }
  if (params.substitutedRunNoticeRefs && params.substitutedRunNoticeRefs.length > 0) {
    const refs = params.substitutedRunNoticeRefs.map((id) => `run_notice:{${id}}`).join(", ");
    const scrubbedSuffix =
      params.substitutedRefs.length === 0
        ? `; ${params.scrubbedMatches} value ${params.scrubbedMatches === 1 ? "occurrence" : "occurrences"} scrubbed from the output`
        : "";
    lines.push(`run_notice: substituted ${refs}${scrubbedSuffix}`);
  }
  if (result.error?.message || result.error?.code) {
    lines.push(`error: ${[result.error.code, result.error.message].filter(Boolean).join(" - ")}`);
  }
  lines.push(`session id for the process tool: ${params.sessionId}`);
  return lines.join("\n");
}

/**
 * The first line of a backgrounded run names the shell as well as the computer.
 *
 * Ruling 4 of `private-repo/1p/plans/sidekick/sections/05-full-access.md` -- every result names the
 * computer AND the shell it ran on -- and the finished header has said
 * `shell: pwsh 7.4` all along. The streaming line said only the computer, so a
 * model that backgrounded a run had to guess the syntax of the shell it was
 * writing for, or wait for the exit.
 *
 * The ack does not always carry a shell (`FULL-ACCESS.md` documents the start
 * reply as `{runId, started, session}`, so a companion built to the letter of it
 * sends none). Then the line says `shell pending` rather than repeating the
 * shell the call ASKED for, which is a request, not what the computer opened.
 */
export function buildNodeShellStartedText(params: {
  sessionId: string;
  computerName?: string;
  shell?: { name?: string; version?: string };
  session: NodeShellSession;
  substitutedRefs: readonly string[];
  substitutedRunNoticeRefs?: readonly string[];
  retainMs: number;
  warningText?: string;
}): string {
  const lines: string[] = [];
  if (params.warningText?.trim()) {
    lines.push(params.warningText.trim(), "");
  }
  lines.push(
    `Started on ${params.computerName ?? "the paired computer"} ` +
      `(${describeShellNameVersion(params.shell, "shell pending")}, session ${params.sessionId}). ` +
      "Output is streaming from the computer; read it with the process tool " +
      `(log, poll or kill on sessionId=${params.sessionId}), ` +
      `for ${formatRetention(params.retainMs)} after it finishes.`,
  );
  lines.push(`shell session: ${describeShellSession(params.session)}`);
  if (params.substitutedRefs.length > 0) {
    lines.push(`vault: substituted ${params.substitutedRefs.map((id) => `vault:{${id}}`).join(", ")}`);
  }
  if (params.substitutedRunNoticeRefs && params.substitutedRunNoticeRefs.length > 0) {
    lines.push(
      `run_notice: substituted ${params.substitutedRunNoticeRefs.map((id) => `run_notice:{${id}}`).join(", ")}`,
    );
  }
  return lines.join("\n");
}
