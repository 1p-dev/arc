import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { getDiagnosticSessionState } from "../logging/diagnostic-session-state.js";
import { killProcessTree } from "../process/kill-tree.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import {
  type ProcessSession,
  deleteSession,
  drainSession,
  getFinishedSession,
  getPrunedSession,
  getSession,
  listFinishedSessions,
  listRunningSessions,
  markExited,
  setJobTtlMs,
} from "./bash-process-registry.js";
import { deriveSessionName, pad, sliceLogLines, truncateMiddle } from "./bash-tools.shared.js";
import { recordCommandPoll, resetCommandPollCount } from "./command-poll-backoff.js";
import {
  describeDurableWake,
  durableWakeScopeKey,
  listDurableWakes,
  MAX_DURABLE_WAKE_ATTEMPTS,
} from "./durable-wake-ledger.js";
import { encodeKeySequence, encodePaste } from "./pty-keys.js";
import { stringEnum } from "./schema/typebox.js";

export type ProcessToolDefaults = {
  cleanupMs?: number;
  scopeKey?: string;
};

export type ProcessToolDeps = {
  supervisor?: Pick<ReturnType<typeof getProcessSupervisor>, "cancel" | "getRecord" | "listRecords">;
  killProcessTree?: typeof killProcessTree;
  /**
   * Whether a pid still names a live process. The pid fallback kills a tree
   * and then waits on this, so it pairs with `killProcessTree`: a caller that
   * fakes the kill must fake this too, or the wait asks the real host about
   * a pid that some unrelated process may hold.
   */
  isProcessAlive?: (pid: number) => boolean;
};

/** Signal 0 checks without sending anything; EPERM means alive but not ours. */
function isHostProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

type WritableStdin = {
  write: (data: string, cb?: (err?: Error | null) => void) => void;
  end: () => void;
  destroyed?: boolean;
};
const DEFAULT_LOG_TAIL_LINES = 200;
const PROCESS_TERMINATION_CONFIRM_TIMEOUT_MS = 5000;
const PROCESS_TERMINATION_POLL_MS = 25;
const PROCESS_ACTIONS = [
  "list",
  "poll",
  "log",
  "write",
  "send-keys",
  "submit",
  "paste",
  "kill",
  "clear",
  "remove",
] as const;
type ProcessAction = (typeof PROCESS_ACTIONS)[number];

function resolveLogSliceWindow(offset?: number, limit?: number) {
  const usingDefaultTail = offset === undefined && limit === undefined;
  const effectiveLimit =
    typeof limit === "number" && Number.isFinite(limit) ? limit : usingDefaultTail ? DEFAULT_LOG_TAIL_LINES : undefined;
  return { effectiveOffset: offset, effectiveLimit, usingDefaultTail };
}

function defaultTailNote(totalLines: number, usingDefaultTail: boolean) {
  if (!usingDefaultTail || totalLines <= DEFAULT_LOG_TAIL_LINES) {
    return "";
  }
  return `\n\n[showing last ${DEFAULT_LOG_TAIL_LINES} of ${totalLines} lines; pass offset/limit to page]`;
}

/**
 * What an empty slice means, when the log itself is not empty.
 *
 * `offset` and `limit` are LINE numbers, and anything that reports a size in
 * characters -- a Sidekick run's truncation marker, a skill's worked example
 * -- invites an offset in characters, which lands past the end of the log. The
 * old answer was the same `(no output recorded)` a run with no output gets, so
 * an intact retained log read as a lost one and was reported as a platform
 * defect (macOS lane 4, 2026-09-10). An empty slice now says which it is.
 */
function emptySliceText(params: { totalLines: number; totalChars: number; offset?: number; whenEmpty: string }) {
  if (params.totalLines === 0) {
    return params.whenEmpty;
  }
  const offset = typeof params.offset === "number" && Number.isFinite(params.offset) ? Math.floor(params.offset) : 0;
  return (
    `(nothing at offset ${offset}: this log has ${params.totalLines} lines and ${params.totalChars} chars, ` +
    "and offset and limit count lines, not chars)"
  );
}

const processSchema = Type.Object({
  action: stringEnum(PROCESS_ACTIONS, { description: "Process action" }),
  sessionId: Type.Optional(Type.String({ description: "Session id for actions other than list" })),
  data: Type.Optional(Type.String({ description: "Data to write for write" })),
  keys: Type.Optional(Type.Array(Type.String(), { description: "Key tokens to send for send-keys" })),
  hex: Type.Optional(Type.Array(Type.String(), { description: "Hex bytes to send for send-keys" })),
  literal: Type.Optional(Type.String({ description: "Literal string for send-keys" })),
  text: Type.Optional(Type.String({ description: "Text to paste for paste" })),
  bracketed: Type.Optional(Type.Boolean({ description: "Wrap paste in bracketed mode" })),
  eof: Type.Optional(Type.Boolean({ description: "Close stdin after write" })),
  offset: Type.Optional(Type.Number({ description: "Log offset, counted in LINES (not characters)" })),
  limit: Type.Optional(Type.Number({ description: "Log length, counted in LINES (not characters)" })),
  timeout: Type.Optional(
    Type.Number({
      description: "For poll: wait up to this many milliseconds before returning",
      minimum: 0,
    }),
  ),
});

const MAX_POLL_WAIT_MS = 120_000;

function resolvePollWaitMs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(MAX_POLL_WAIT_MS, Math.floor(value)));
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(MAX_POLL_WAIT_MS, parsed));
    }
  }
  return 0;
}

type ProcessExitRecord = Pick<ProcessSession, "exitCode" | "exitSignal" | "exitFailure">;

/**
 * The last line of a poll on a run that has ended. The signal alone says
 * nothing about who sent it: the runtime's own tree kill sends SIGTERM first
 * for the memory guard, a timeout and a cancel alike. So when exec explained
 * the exit, the explanation follows the signal.
 */
function describeProcessExit(record: ProcessExitRecord): string {
  const ended = `Process exited with ${
    record.exitSignal ? `signal ${record.exitSignal}` : `code ${record.exitCode ?? 0}`
  }.`;
  const reason = record.exitFailure?.reason.trim();
  return reason ? `${ended} ${reason}` : ended;
}

function processExitFailureDetails(record: ProcessExitRecord) {
  return {
    ...(record.exitSignal ? { exitSignal: record.exitSignal } : {}),
    ...(record.exitFailure ? { failureKind: record.exitFailure.kind, reason: record.exitFailure.reason } : {}),
  };
}

function failText(text: string): AgentToolResult<unknown> {
  return {
    content: [
      {
        type: "text",
        text,
      },
    ],
    details: { status: "failed" },
  };
}

function recordPollRetrySuggestion(sessionId: string, hasNewOutput: boolean): number | undefined {
  try {
    const sessionState = getDiagnosticSessionState({ sessionId });
    return recordCommandPoll(sessionState, sessionId, hasNewOutput);
  } catch {
    return undefined;
  }
}

function resetPollRetrySuggestion(sessionId: string): void {
  try {
    const sessionState = getDiagnosticSessionState({ sessionId });
    resetCommandPollCount(sessionState, sessionId);
  } catch {
    // Ignore diagnostics state failures for process tool behavior.
  }
}

export function createProcessTool(
  defaults?: ProcessToolDefaults,
  deps: ProcessToolDeps = {},
  // oxlint-disable-next-line typescript/no-explicit-any
): AgentTool<any, unknown> {
  if (defaults?.cleanupMs !== undefined) {
    setJobTtlMs(defaults.cleanupMs);
  }
  const scopeKey = defaults?.scopeKey;
  const supervisor = deps.supervisor ?? getProcessSupervisor();
  const terminateProcessTree = deps.killProcessTree ?? killProcessTree;
  const isProcessAlive = deps.isProcessAlive ?? isHostProcessAlive;
  const isInScope = (session?: { scopeKey?: string } | null) => !scopeKey || session?.scopeKey === scopeKey;

  const cancelManagedSession = async (sessionId: string): Promise<"not-managed" | "confirmed" | "pending"> => {
    const record = supervisor.getRecord(sessionId);
    if (!record || record.state === "exited") {
      return "not-managed";
    }
    supervisor.cancel(sessionId, "manual-cancel");
    const deadline = Date.now() + PROCESS_TERMINATION_CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (supervisor.getRecord(sessionId)?.state === "exited") {
        return "confirmed";
      }
      await new Promise((resolve) => setTimeout(resolve, PROCESS_TERMINATION_POLL_MS));
    }
    return supervisor.getRecord(sessionId)?.state === "exited" ? "confirmed" : "pending";
  };

  const terminateSessionFallback = (session: ProcessSession) => {
    const pid = session.pid ?? session.child?.pid;
    if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) {
      return false;
    }
    terminateProcessTree(pid, { graceMs: 0 });
    return pid;
  };

  /**
   * Stop a run that has no local process (a command on a paired computer).
   *
   * Returns undefined when this session is an ordinary local one, so the pid
   * path below still owns every case it always owned.
   */
  const terminateRemoteSession = async (session: ProcessSession) => {
    const remoteKill = session.remoteKill;
    if (!remoteKill) {
      return undefined;
    }
    try {
      const outcome = await remoteKill();
      if (!outcome.ok) {
        return { ok: false as const, message: outcome.message };
      }
      markExited(session, session.exitCode ?? null, null, "killed");
      return { ok: true as const, message: outcome.message };
    } catch (error) {
      return { ok: false as const, message: String(error) };
    }
  };

  const waitForProcessExit = async (pid: number) => {
    const deadline = Date.now() + PROCESS_TERMINATION_CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, PROCESS_TERMINATION_POLL_MS));
    }
    return !isProcessAlive(pid);
  };

  return {
    name: "process",
    label: "process",
    description:
      "Manage exec sessions: list, poll, log, write, send-keys, submit, paste, kill, clear, remove. Ordinary interactive exec completion arrives through its automatic callback, so do not poll for it. Use a bounded poll only to keep a scheduled or orchestrated run active until its own command finishes; never end an orchestrated worker turn while relying on the interactive callback.",
    parameters: processSchema,
    execute: async (_toolCallId, args, _signal, _onUpdate): Promise<AgentToolResult<unknown>> => {
      const params = args as {
        action: ProcessAction;
        sessionId?: string;
        data?: string;
        keys?: string[];
        hex?: string[];
        literal?: string;
        text?: string;
        bracketed?: boolean;
        eof?: boolean;
        offset?: number;
        limit?: number;
        timeout?: unknown;
      };

      if (params.action === "list") {
        const registeredRunning = listRunningSessions()
          .filter((s) => isInScope(s))
          .map((s) => ({
            sessionId: s.id,
            status: "running",
            pid: s.pid ?? undefined,
            startedAt: s.startedAt,
            runtimeMs: Date.now() - s.startedAt,
            cwd: s.cwd,
            command: s.command,
            name: deriveSessionName(s.command),
            tail: s.tail,
            truncated: s.truncated,
          }));
        const registeredIds = new Set(registeredRunning.map((session) => session.sessionId));
        const recoveredManaged = supervisor
          .listRecords()
          .filter((record) => record.state !== "exited" && isInScope(record) && !registeredIds.has(record.runId))
          .map((record) => ({
            sessionId: record.runId,
            status: record.state,
            pid: record.pid,
            startedAt: record.startedAtMs,
            runtimeMs: Date.now() - record.startedAtMs,
            cwd: undefined,
            command: record.commandLabel ?? "",
            name: record.commandLabel ? deriveSessionName(record.commandLabel) : "managed exec process",
            tail: "",
            truncated: false,
            recovered: true,
          }));
        const running = [...registeredRunning, ...recoveredManaged];
        const finished = listFinishedSessions()
          .filter((s) => isInScope(s))
          .map((s) => ({
            sessionId: s.id,
            status: s.status,
            startedAt: s.startedAt,
            endedAt: s.endedAt,
            runtimeMs: s.endedAt - s.startedAt,
            cwd: s.cwd,
            command: s.command,
            name: deriveSessionName(s.command),
            tail: s.tail,
            truncated: s.truncated,
            exitCode: s.exitCode ?? undefined,
            exitSignal: s.exitSignal ?? undefined,
          }));
        const lines = [...running, ...finished]
          .toSorted((a, b) => b.startedAt - a.startedAt)
          .map((s) => {
            const label = s.name ? truncateMiddle(s.name, 80) : truncateMiddle(s.command, 120);
            return `${s.sessionId} ${pad(s.status, 9)} ${formatDurationCompact(s.runtimeMs) ?? "n/a"} :: ${label}`;
          });
        // Anything the durable wake ledger still owes this chat. A background
        // command whose exit is waiting on a reload, and one that was parked
        // after three attempts, are both invisible in the lists above: the
        // process registry is in-memory and a restart emptied it. Listing them
        // is the difference between "nothing to see" and "this will wake you,
        // or it never will".
        const unresolvedWakes = listDurableWakes()
          .filter((record) => isInScope({ scopeKey: durableWakeScopeKey(record) }))
          .toSorted((a, b) => b.createdAt - a.createdAt)
          .map((record) => ({
            idempotencyKey: record.idempotencyKey,
            kind: record.kind,
            state: record.state,
            attempts: record.attempts,
            createdAt: record.createdAt,
            ageMs: Date.now() - record.createdAt,
            label: describeDurableWake(record),
          }));
        const unresolvedLines = unresolvedWakes.map((wake) => {
          const status = wake.state === "parked" ? "parked" : "exit-pending";
          const note =
            wake.state === "parked"
              ? "[parked, no further wakes]"
              : `[attempt ${wake.attempts}/${MAX_DURABLE_WAKE_ATTEMPTS}]`;
          return `${pad(status, 12)} ${formatDurationCompact(wake.ageMs) ?? "n/a"} :: ${wake.label} ${note}`;
        });
        const listBody = lines.join("\n") || "No running or recent sessions.";
        return {
          content: [
            {
              type: "text",
              text: unresolvedLines.length
                ? `${listBody}\n\nunresolved background commands:\n${unresolvedLines.join("\n")}`
                : listBody,
            },
          ],
          details: { status: "completed", sessions: [...running, ...finished], unresolvedWakes },
        };
      }

      if (!params.sessionId) {
        return {
          content: [{ type: "text", text: "sessionId is required for this action." }],
          details: { status: "failed" },
        };
      }

      const session = getSession(params.sessionId);
      const finished = getFinishedSession(params.sessionId);
      const scopedSession = isInScope(session) ? session : undefined;
      const scopedFinished = isInScope(finished) ? finished : undefined;
      const pruned = getPrunedSession(params.sessionId);
      const scopedPruned = isInScope(pruned) ? pruned : undefined;
      // A swept id is a real id whose output expired. Saying "no session found"
      // reads as "you invented that id" and invites a re-run of a command that
      // already succeeded, so an expired one says so and says for how long
      // output is kept.
      const expiredText = () =>
        scopedPruned
          ? `Session ${params.sessionId} finished ${formatDurationCompact(Date.now() - scopedPruned.endedAt) ?? "a while"} ago` +
            ` (${scopedPruned.status}${
              scopedPruned.exitCode === undefined || scopedPruned.exitCode === null
                ? ""
                : `, exit code ${scopedPruned.exitCode}`
            }); its output is no longer retained. Output is kept for ${
              formatDurationCompact(scopedPruned.retainMs) ?? `${scopedPruned.retainMs}ms`
            } after a run finishes, so read a long run's output before then or re-run the command.`
          : undefined;
      const managedRecord = supervisor.getRecord(params.sessionId);
      const scopedManagedRecord =
        managedRecord && managedRecord.state !== "exited" && isInScope(managedRecord) ? managedRecord : undefined;

      const failedResult = (text: string): AgentToolResult<unknown> => ({
        content: [{ type: "text", text }],
        details: { status: "failed" },
      });

      const resolveBackgroundedWritableStdin = () => {
        if (!scopedSession) {
          return {
            ok: false as const,
            result: failedResult(`No active session found for ${params.sessionId}`),
          };
        }
        if (!scopedSession.backgrounded) {
          return {
            ok: false as const,
            result: failedResult(`Session ${params.sessionId} is not backgrounded.`),
          };
        }
        const stdin = scopedSession.stdin ?? scopedSession.child?.stdin;
        if (!stdin || stdin.destroyed) {
          return {
            ok: false as const,
            result: failedResult(`Session ${params.sessionId} stdin is not writable.`),
          };
        }
        return { ok: true as const, session: scopedSession, stdin: stdin as WritableStdin };
      };

      const writeToStdin = async (stdin: WritableStdin, data: string) => {
        await new Promise<void>((resolve, reject) => {
          stdin.write(data, (err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      };

      const runningSessionResult = (session: ProcessSession, text: string): AgentToolResult<unknown> => ({
        content: [{ type: "text", text }],
        details: {
          status: "running",
          sessionId: params.sessionId,
          name: deriveSessionName(session.command),
        },
      });

      switch (params.action) {
        case "poll": {
          if (!scopedSession) {
            if (scopedFinished) {
              resetPollRetrySuggestion(params.sessionId);
              return {
                content: [
                  {
                    type: "text",
                    text:
                      (scopedFinished.tail ||
                        `(no output recorded${scopedFinished.truncated ? " — truncated to cap" : ""})`) +
                      `\n\n${describeProcessExit(scopedFinished)}`,
                  },
                ],
                details: {
                  status: scopedFinished.status === "completed" ? "completed" : "failed",
                  sessionId: params.sessionId,
                  exitCode: scopedFinished.exitCode ?? undefined,
                  ...processExitFailureDetails(scopedFinished),
                  aggregated: scopedFinished.aggregated,
                  name: deriveSessionName(scopedFinished.command),
                },
              };
            }
            resetPollRetrySuggestion(params.sessionId);
            return failText(expiredText() ?? `No session found for ${params.sessionId}`);
          }
          if (!scopedSession.backgrounded) {
            return failText(`Session ${params.sessionId} is not backgrounded.`);
          }
          const pollWaitMs = resolvePollWaitMs(params.timeout);
          if (pollWaitMs > 0 && !scopedSession.exited) {
            const deadline = Date.now() + pollWaitMs;
            while (!scopedSession.exited && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(250, deadline - Date.now()))));
            }
          }
          const { stdout, stderr } = drainSession(scopedSession);
          const exited = scopedSession.exited;
          const exitCode = scopedSession.exitCode ?? 0;
          const exitSignal = scopedSession.exitSignal ?? undefined;
          const exitedCleanly = exitCode === 0 && exitSignal == null && !scopedSession.exitFailure;
          if (exited) {
            markExited(
              scopedSession,
              scopedSession.exitCode ?? null,
              scopedSession.exitSignal ?? null,
              exitedCleanly ? "completed" : "failed",
            );
          }
          const status = exited ? (exitedCleanly ? "completed" : "failed") : "running";
          const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n").trim();
          const hasNewOutput = output.length > 0;
          const retryInMs = exited ? undefined : recordPollRetrySuggestion(params.sessionId, hasNewOutput);
          if (exited) {
            resetPollRetrySuggestion(params.sessionId);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  (output || "(no new output)") +
                  (exited ? `\n\n${describeProcessExit(scopedSession)}` : "\n\nProcess still running."),
              },
            ],
            details: {
              status,
              sessionId: params.sessionId,
              // A run the runtime stopped has no exit code, and reporting the
              // missing one as 0 read as a clean exit.
              exitCode: exited ? (scopedSession.exitCode ?? undefined) : undefined,
              ...(exited ? processExitFailureDetails(scopedSession) : {}),
              aggregated: scopedSession.aggregated,
              name: deriveSessionName(scopedSession.command),
              ...(typeof retryInMs === "number" ? { retryInMs } : {}),
            },
          };
        }

        case "log": {
          if (scopedSession) {
            if (!scopedSession.backgrounded) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Session ${params.sessionId} is not backgrounded.`,
                  },
                ],
                details: { status: "failed" },
              };
            }
            const window = resolveLogSliceWindow(params.offset, params.limit);
            const { slice, totalLines, totalChars } = sliceLogLines(
              scopedSession.aggregated,
              window.effectiveOffset,
              window.effectiveLimit,
            );
            const logDefaultTailNote = defaultTailNote(totalLines, window.usingDefaultTail);
            return {
              content: [
                {
                  type: "text",
                  text:
                    (slice ||
                      emptySliceText({
                        totalLines,
                        totalChars,
                        offset: window.effectiveOffset,
                        whenEmpty: "(no output yet)",
                      })) + logDefaultTailNote,
                },
              ],
              details: {
                status: scopedSession.exited ? "completed" : "running",
                sessionId: params.sessionId,
                total: totalLines,
                totalLines,
                totalChars,
                truncated: scopedSession.truncated,
                name: deriveSessionName(scopedSession.command),
              },
            };
          }
          if (scopedFinished) {
            const window = resolveLogSliceWindow(params.offset, params.limit);
            const { slice, totalLines, totalChars } = sliceLogLines(
              scopedFinished.aggregated,
              window.effectiveOffset,
              window.effectiveLimit,
            );
            const status = scopedFinished.status === "completed" ? "completed" : "failed";
            const logDefaultTailNote = defaultTailNote(totalLines, window.usingDefaultTail);
            return {
              content: [
                {
                  type: "text",
                  text:
                    (slice ||
                      emptySliceText({
                        totalLines,
                        totalChars,
                        offset: window.effectiveOffset,
                        whenEmpty: "(no output recorded)",
                      })) + logDefaultTailNote,
                },
              ],
              details: {
                status,
                sessionId: params.sessionId,
                total: totalLines,
                totalLines,
                totalChars,
                truncated: scopedFinished.truncated,
                exitCode: scopedFinished.exitCode ?? undefined,
                exitSignal: scopedFinished.exitSignal ?? undefined,
                name: deriveSessionName(scopedFinished.command),
              },
            };
          }
          return {
            content: [
              {
                type: "text",
                text: expiredText() ?? `No session found for ${params.sessionId}`,
              },
            ],
            details: { status: "failed" },
          };
        }

        case "write": {
          const resolved = resolveBackgroundedWritableStdin();
          if (!resolved.ok) {
            return resolved.result;
          }
          await writeToStdin(resolved.stdin, params.data ?? "");
          if (params.eof) {
            resolved.stdin.end();
          }
          return runningSessionResult(
            resolved.session,
            `Wrote ${(params.data ?? "").length} bytes to session ${params.sessionId}${
              params.eof ? " (stdin closed)" : ""
            }.`,
          );
        }

        case "send-keys": {
          const resolved = resolveBackgroundedWritableStdin();
          if (!resolved.ok) {
            return resolved.result;
          }
          const { data, warnings } = encodeKeySequence({
            keys: params.keys,
            hex: params.hex,
            literal: params.literal,
          });
          if (!data) {
            return {
              content: [
                {
                  type: "text",
                  text: "No key data provided.",
                },
              ],
              details: { status: "failed" },
            };
          }
          await writeToStdin(resolved.stdin, data);
          return runningSessionResult(
            resolved.session,
            `Sent ${data.length} bytes to session ${params.sessionId}.` +
              (warnings.length ? `\nWarnings:\n- ${warnings.join("\n- ")}` : ""),
          );
        }

        case "submit": {
          const resolved = resolveBackgroundedWritableStdin();
          if (!resolved.ok) {
            return resolved.result;
          }
          await writeToStdin(resolved.stdin, "\r");
          return runningSessionResult(resolved.session, `Submitted session ${params.sessionId} (sent CR).`);
        }

        case "paste": {
          const resolved = resolveBackgroundedWritableStdin();
          if (!resolved.ok) {
            return resolved.result;
          }
          const payload = encodePaste(params.text ?? "", params.bracketed !== false);
          if (!payload) {
            return {
              content: [
                {
                  type: "text",
                  text: "No paste text provided.",
                },
              ],
              details: { status: "failed" },
            };
          }
          await writeToStdin(resolved.stdin, payload);
          return runningSessionResult(
            resolved.session,
            `Pasted ${params.text?.length ?? 0} chars to session ${params.sessionId}.`,
          );
        }

        case "kill": {
          if (!scopedSession && !scopedManagedRecord) {
            return failText(`No active session found for ${params.sessionId}`);
          }
          if (scopedSession && !scopedSession.backgrounded) {
            return failText(`Session ${params.sessionId} is not backgrounded.`);
          }
          const remote = scopedSession ? await terminateRemoteSession(scopedSession) : undefined;
          if (remote && !remote.ok) {
            return failText(
              `Termination did not complete for session ${params.sessionId}${remote.message ? `: ${remote.message}` : "."}`,
            );
          }
          const remoteNote = remote?.message;
          if (!remote && scopedManagedRecord) {
            const cancellation = await cancelManagedSession(params.sessionId);
            if (cancellation !== "confirmed") {
              return failText(
                `Termination did not complete for session ${params.sessionId}; the process remains registered.`,
              );
            }
          } else if (!remote && scopedSession) {
            const pid = terminateSessionFallback(scopedSession);
            if (!pid) {
              return failText(
                `Unable to terminate session ${params.sessionId}: no active supervisor run or process id.`,
              );
            }
            if (!(await waitForProcessExit(pid))) {
              return failText(
                `Termination did not complete for session ${params.sessionId}; the process remains registered.`,
              );
            }
            markExited(scopedSession, null, "SIGKILL", "failed");
          }
          resetPollRetrySuggestion(params.sessionId);
          return {
            content: [
              {
                type: "text",
                text: `Killed session ${params.sessionId}.${remoteNote ? ` ${remoteNote}` : ""}`,
              },
            ],
            details: {
              status: "completed",
              name: scopedSession ? deriveSessionName(scopedSession.command) : undefined,
            },
          };
        }

        case "clear": {
          if (scopedFinished) {
            resetPollRetrySuggestion(params.sessionId);
            deleteSession(params.sessionId);
            return {
              content: [{ type: "text", text: `Cleared session ${params.sessionId}.` }],
              details: { status: "completed" },
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `No finished session found for ${params.sessionId}`,
              },
            ],
            details: { status: "failed" },
          };
        }

        case "remove": {
          if (scopedSession || scopedManagedRecord) {
            if (scopedSession && !scopedSession.backgrounded) {
              return failText(`Session ${params.sessionId} is not backgrounded.`);
            }
            const remote = scopedSession ? await terminateRemoteSession(scopedSession) : undefined;
            if (remote && !remote.ok) {
              return failText(`Unable to remove session ${params.sessionId}: termination was not confirmed.`);
            }
            if (!remote && scopedManagedRecord) {
              const cancellation = await cancelManagedSession(params.sessionId);
              if (cancellation !== "confirmed") {
                return failText(`Unable to remove session ${params.sessionId}: termination was not confirmed.`);
              }
            } else if (!remote && scopedSession) {
              const pid = terminateSessionFallback(scopedSession);
              if (!pid) {
                return failText(
                  `Unable to remove session ${params.sessionId}: no active supervisor run or process id.`,
                );
              }
              if (!(await waitForProcessExit(pid))) {
                return failText(`Unable to remove session ${params.sessionId}: termination was not confirmed.`);
              }
              markExited(scopedSession, null, "SIGKILL", "failed");
            }
            if (scopedSession) {
              scopedSession.backgrounded = false;
            }
            deleteSession(params.sessionId);
            resetPollRetrySuggestion(params.sessionId);
            return {
              content: [
                {
                  type: "text",
                  text: `Removed session ${params.sessionId}.`,
                },
              ],
              details: {
                status: "completed",
                name: scopedSession ? deriveSessionName(scopedSession.command) : undefined,
              },
            };
          }
          if (scopedFinished) {
            resetPollRetrySuggestion(params.sessionId);
            deleteSession(params.sessionId);
            return {
              content: [{ type: "text", text: `Removed session ${params.sessionId}.` }],
              details: { status: "completed" },
            };
          }
          return {
            content: [
              {
                type: "text",
                text: `No session found for ${params.sessionId}`,
              },
            ],
            details: { status: "failed" },
          };
        }
      }

      return {
        content: [{ type: "text", text: `Unknown action ${params.action as string}` }],
        details: { status: "failed" },
      };
    },
  };
}

// Deliberately no eager singleton -- see the note where `execTool` used to be
// in bash-tools.exec.ts. Constructing at module scope runs on IMPORT and takes
// out any suite whose graph is still initialising; this one kept
// bash-tools.exec.pty-fallback-failure dark. Callers build their own.
