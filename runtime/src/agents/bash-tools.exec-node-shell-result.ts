import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import type { NodeShellRunResult, NodeShellSession } from "./bash-tools.exec-node-shell-contract.js";

/**
 * Turn a `shell.run` result into the text the model reads.
 *
 * Ruling 4 of `planning/easy-rider/FULL-ACCESS.md`: nothing is done or dropped
 * silently. So both streams appear, labelled, and an empty one says it is empty
 * rather than being omitted (an omitted stream reads as "there was no error").
 * The computer, the shell, the exit code, the timeout, the shell session's
 * state, the references substituted and the number of values scrubbed are all
 * stated, and a cut output says how much was cut and how to read the rest.
 */

const EMPTY = "(empty)";

function describeComputer(result: NodeShellRunResult): string {
  const name = result.computer.name ?? "the paired computer";
  const platform = [result.computer.platform, result.computer.osVersion].filter(Boolean).join(" ");
  return platform ? `${name} (${platform})` : name;
}

function describeShell(result: NodeShellRunResult): string {
  const name = result.shell.name ?? "unknown shell";
  return result.shell.version ? `${name} ${result.shell.version}` : name;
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

/**
 * A `run` cut its output on the computer, so the bytes past the cap never
 * crossed the wire and the process log cannot page them: the only ways to see
 * them are a bigger cap or a backgrounded run, which streams.
 */
function truncationMarker(params: { shown: string; totalBytes?: number }): string {
  const shownBytes = Buffer.byteLength(params.shown, "utf8");
  const total = params.totalBytes ?? shownBytes;
  return (
    `[output truncated: showing first ${shownBytes} of ${total} bytes; ` +
    `re-run with a higher maxOutput or background it to page with the process tool]`
  );
}

export function buildNodeShellResultText(params: {
  result: NodeShellRunResult;
  sessionId: string;
  /** Reference ids the gateway resolved, whatever the computer echoed back. */
  substitutedRefs: readonly string[];
  scrubbedMatches: number;
  warningText?: string;
}): string {
  const { result } = params;
  const lines: string[] = [];
  if (params.warningText?.trim()) {
    lines.push(params.warningText.trim(), "");
  }
  lines.push(`computer: ${describeComputer(result)}`);
  lines.push(`shell: ${describeShell(result)}`);
  lines.push(`shell session: ${describeShellSession(result.session)}`);
  lines.push("");
  lines.push("stdout:");
  lines.push(result.stdout.trimEnd() || EMPTY);
  if (result.truncated.stdout) {
    lines.push(truncationMarker({ shown: result.stdout, totalBytes: result.totalBytes.stdout }));
  }
  lines.push("");
  lines.push("stderr:");
  lines.push(result.stderr.trimEnd() || EMPTY);
  if (result.truncated.stderr) {
    lines.push(truncationMarker({ shown: result.stderr, totalBytes: result.totalBytes.stderr }));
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
  if (result.error?.message || result.error?.code) {
    lines.push(`error: ${[result.error.code, result.error.message].filter(Boolean).join(" - ")}`);
  }
  lines.push(`session id for the process tool: ${params.sessionId}`);
  return lines.join("\n");
}

export function buildNodeShellStartedText(params: {
  sessionId: string;
  computerName?: string;
  session: NodeShellSession;
  substitutedRefs: readonly string[];
  warningText?: string;
}): string {
  const lines: string[] = [];
  if (params.warningText?.trim()) {
    lines.push(params.warningText.trim(), "");
  }
  lines.push(
    `Started on ${params.computerName ?? "the paired computer"} (session ${params.sessionId}). ` +
      "Output is streaming from the computer; read it with the process tool " +
      `(log, poll or kill on sessionId=${params.sessionId}).`,
  );
  lines.push(`shell session: ${describeShellSession(params.session)}`);
  if (params.substitutedRefs.length > 0) {
    lines.push(`vault: substituted ${params.substitutedRefs.map((id) => `vault:{${id}}`).join(", ")}`);
  }
  return lines.join("\n");
}
