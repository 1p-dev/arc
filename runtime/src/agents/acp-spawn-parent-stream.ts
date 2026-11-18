import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../config/sessions/paths.js";
import { isCutShortLifecycleEnd, onAgentEvent } from "../infra/agent-events.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";
import { noteManagerTold } from "./session-told.js";

const DEFAULT_STREAM_FLUSH_MS = 2_500;
const DEFAULT_NO_OUTPUT_NOTICE_MS = 60_000;
const DEFAULT_NO_OUTPUT_POLL_MS = 15_000;
const DEFAULT_MAX_RELAY_LIFETIME_MS = 6 * 60 * 60 * 1000;
const STREAM_BUFFER_MAX_CHARS = 4_000;
const STREAM_SNIPPET_MAX_CHARS = 220;
// The harness's final answer is relayed verbatim into the parent turn on
// completion; cap it so a runaway transcript cannot flood the parent context.
const FINAL_MESSAGE_MAX_CHARS = 16_000;

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return value.slice(0, maxChars);
  }
  return `${value.slice(0, maxChars - 1)}…`;
}

function toTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function resolveAcpStreamLogPathFromSessionFile(sessionFile: string, sessionId: string): string {
  const baseDir = path.dirname(path.resolve(sessionFile));
  return path.join(baseDir, `${sessionId}.acp-stream.jsonl`);
}

export function resolveAcpSpawnStreamLogPath(params: {
  childSessionKey: string;
  deps?: {
    readAcpSessionEntry?: typeof readAcpSessionEntry;
    resolveSessionFilePath?: typeof resolveSessionFilePath;
    resolveSessionFilePathOptions?: typeof resolveSessionFilePathOptions;
  };
}): string | undefined {
  const childSessionKey = params.childSessionKey.trim();
  if (!childSessionKey) {
    return undefined;
  }
  const readSessionEntry = params.deps?.readAcpSessionEntry ?? readAcpSessionEntry;
  const resolveFilePath = params.deps?.resolveSessionFilePath ?? resolveSessionFilePath;
  const resolveFilePathOptions = params.deps?.resolveSessionFilePathOptions ?? resolveSessionFilePathOptions;
  const storeEntry = readSessionEntry({
    sessionKey: childSessionKey,
  });
  const sessionId = storeEntry?.entry?.sessionId?.trim();
  if (!storeEntry || !sessionId) {
    return undefined;
  }
  try {
    const sessionFile = resolveFilePath(
      sessionId,
      storeEntry.entry,
      resolveFilePathOptions({
        storePath: storeEntry.storePath,
      }),
    );
    return resolveAcpStreamLogPathFromSessionFile(sessionFile, sessionId);
  } catch {
    return undefined;
  }
}

export function startAcpSpawnParentStreamRelay(params: {
  runId: string;
  parentSessionKey: string;
  childSessionKey: string;
  agentId: string;
  logPath?: string;
  streamFlushMs?: number;
  noOutputNoticeMs?: number;
  noOutputPollMs?: number;
  maxRelayLifetimeMs?: number;
  emitStartNotice?: boolean;
  /** When false, suppress progress snippets and stall notices; the relay still
   * watches the run and delivers the completion (with the final message) or the
   * failure to the parent. This is the completion-only mode every ACP spawn
   * with a parent gets; full streaming remains opt-in. */
  streamProgress?: boolean;
  /** Set when the run answers a teammate's team-chat message to a harness
   * session (acp-teammate-reply.ts) rather than a spawn's task: the harness's
   * answer is then handed to this, which sends it as a team-chat message, and
   * the relay writes no completion entry of its own for it. It resolves to
   * the entry to write when the answer was not delivered, else nothing. A
   * failure, and a turn that wrote no answer, still reach the parent as
   * entries. */
  deliverReply?: (text: string) => Promise<string | undefined>;
  /** The run is the turn a boot resumed after a gateway restart cut it short: its end and its failure say so. */
  afterGatewayRestart?: boolean;
  /** Called once when the relay ends, whether the run finished, failed or was cancelled. */
  onDispose?: () => void;
  deps?: {
    deliverSystemSessionInput?: typeof deliverSystemSessionInput;
  };
}): AcpSpawnParentRelayHandle {
  const runId = params.runId.trim();
  const parentSessionKey = params.parentSessionKey.trim();
  if (!runId || !parentSessionKey) {
    params.onDispose?.();
    return {
      dispose: () => {},
      notifyStarted: () => {},
    };
  }

  const streamFlushMs =
    typeof params.streamFlushMs === "number" && Number.isFinite(params.streamFlushMs)
      ? Math.max(0, Math.floor(params.streamFlushMs))
      : DEFAULT_STREAM_FLUSH_MS;
  const noOutputNoticeMs =
    typeof params.noOutputNoticeMs === "number" && Number.isFinite(params.noOutputNoticeMs)
      ? Math.max(0, Math.floor(params.noOutputNoticeMs))
      : DEFAULT_NO_OUTPUT_NOTICE_MS;
  const noOutputPollMs =
    typeof params.noOutputPollMs === "number" && Number.isFinite(params.noOutputPollMs)
      ? Math.max(250, Math.floor(params.noOutputPollMs))
      : DEFAULT_NO_OUTPUT_POLL_MS;
  const maxRelayLifetimeMs =
    typeof params.maxRelayLifetimeMs === "number" && Number.isFinite(params.maxRelayLifetimeMs)
      ? Math.max(1_000, Math.floor(params.maxRelayLifetimeMs))
      : DEFAULT_MAX_RELAY_LIFETIME_MS;

  const relayLabel = truncate(compactWhitespace(params.agentId), 40) || "ACP child";
  const contextPrefix = `acp-spawn:${runId}`;
  const streamProgress = params.streamProgress !== false;
  const deliverSessionInput = params.deps?.deliverSystemSessionInput ?? deliverSystemSessionInput;
  const logPath = toTrimmedString(params.logPath);
  let logDirReady = false;
  let pendingLogLines = "";
  let logFlushScheduled = false;
  let logWriteChain: Promise<void> = Promise.resolve();
  const flushLogBuffer = () => {
    if (!logPath || !pendingLogLines) {
      return;
    }
    const chunk = pendingLogLines;
    pendingLogLines = "";
    logWriteChain = logWriteChain
      .then(async () => {
        if (!logDirReady) {
          await mkdir(path.dirname(logPath), {
            recursive: true,
          });
          logDirReady = true;
        }
        await appendFile(logPath, chunk, {
          encoding: "utf-8",
          mode: 0o600,
        });
      })
      .catch(() => {
        // Best-effort diagnostics; never break relay flow.
      });
  };
  const scheduleLogFlush = () => {
    if (!logPath || logFlushScheduled) {
      return;
    }
    logFlushScheduled = true;
    queueMicrotask(() => {
      logFlushScheduled = false;
      flushLogBuffer();
    });
  };
  const writeLogLine = (entry: Record<string, unknown>) => {
    if (!logPath) {
      return;
    }
    try {
      pendingLogLines += `${JSON.stringify(entry)}\n`;
      if (pendingLogLines.length >= 16_384) {
        flushLogBuffer();
        return;
      }
      scheduleLogFlush();
    } catch {
      // Best-effort diagnostics; never break relay flow.
    }
  };
  const logEvent = (kind: string, fields?: Record<string, unknown>) => {
    writeLogLine({
      ts: new Date().toISOString(),
      epochMs: Date.now(),
      runId,
      parentSessionKey,
      childSessionKey: params.childSessionKey,
      agentId: params.agentId,
      kind,
      ...fields,
    });
  };
  let eventSequence = 0;
  const emit = (
    text: string,
    contextKey: string,
    event: "start" | "progress" | "stall" | "resumed" | "complete" | "error" | "timeout",
  ) => {
    const cleaned = text.trim();
    if (!cleaned) {
      return;
    }
    const terminal = event === "complete" || event === "error" || event === "timeout";
    if (event === "error") {
      // The manager end notice does not tell this failure again.
      noteManagerTold(params.childSessionKey);
    }
    logEvent("system_event", { contextKey, text: cleaned });
    eventSequence += 1;
    void deliverSessionInput({
      sessionKey: parentSessionKey,
      idempotencyKey: `${contextKey}:${eventSequence}`,
      // The terminal signal is what the parent is waiting on; let it join an
      // occupied queue or active run instead of sitting behind queued turns.
      ...(terminal ? { steerMode: "interrupt" as const } : {}),
      input: {
        kind: "system",
        type: "acp-progress",
        text: cleaned,
        rollupKey: `${contextPrefix}:status`,
        modelContextLimit: 1,
        suppressAssistantDisplay: !terminal,
        data: {
          source: "acp",
          event,
          runId,
          childSessionKey: params.childSessionKey,
          agentId: params.agentId,
        },
      },
    })
      .then((result) => {
        logEvent("session_input", {
          contextKey,
          deliveryId: result.deliveryId,
          status: result.status,
        });
      })
      .catch((error) => {
        logEvent("session_input_error", {
          contextKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };
  const emitStartNotice = () => {
    if (!streamProgress) {
      return;
    }
    emit(
      `Started ${relayLabel} session ${params.childSessionKey}. Streaming progress updates to parent session.`,
      `${contextPrefix}:start`,
      "start",
    );
  };

  let disposed = false;
  let pendingText = "";
  let finalText = "";
  let finalTextTruncated = false;
  let lastProgressAt = Date.now();
  let stallNotified = false;
  let flushTimer: NodeJS.Timeout | undefined;
  let relayLifetimeTimer: NodeJS.Timeout | undefined;

  const clearFlushTimer = () => {
    if (!flushTimer) {
      return;
    }
    clearTimeout(flushTimer);
    flushTimer = undefined;
  };
  const clearRelayLifetimeTimer = () => {
    if (!relayLifetimeTimer) {
      return;
    }
    clearTimeout(relayLifetimeTimer);
    relayLifetimeTimer = undefined;
  };

  const flushPending = () => {
    clearFlushTimer();
    if (!pendingText) {
      return;
    }
    const snippet = truncate(compactWhitespace(pendingText), STREAM_SNIPPET_MAX_CHARS);
    pendingText = "";
    if (!snippet) {
      return;
    }
    emit(`${relayLabel}: ${snippet}`, `${contextPrefix}:progress`, "progress");
  };

  const scheduleFlush = () => {
    if (disposed || flushTimer || streamFlushMs <= 0) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushPending();
    }, streamFlushMs);
    flushTimer.unref?.();
  };

  const noOutputWatcherTimer = setInterval(() => {
    if (disposed || noOutputNoticeMs <= 0 || !streamProgress) {
      return;
    }
    if (stallNotified) {
      return;
    }
    if (Date.now() - lastProgressAt < noOutputNoticeMs) {
      return;
    }
    stallNotified = true;
    emit(
      `${relayLabel} has produced no output for ${Math.round(noOutputNoticeMs / 1000)}s. It may be waiting for interactive input.`,
      `${contextPrefix}:stall`,
      "stall",
    );
  }, noOutputPollMs);
  noOutputWatcherTimer.unref?.();

  relayLifetimeTimer = setTimeout(() => {
    if (disposed) {
      return;
    }
    emit(
      `${relayLabel} stream relay timed out after ${Math.max(1, Math.round(maxRelayLifetimeMs / 1000))}s without completion.`,
      `${contextPrefix}:timeout`,
      "timeout",
    );
    dispose();
  }, maxRelayLifetimeMs);
  relayLifetimeTimer.unref?.();

  if (params.emitStartNotice !== false) {
    emitStartNotice();
  }

  const unsubscribe = onAgentEvent((event) => {
    if (disposed || event.runId !== runId) {
      return;
    }

    if (event.stream === "assistant") {
      const data = event.data;
      const deltaCandidate =
        (data as { delta?: unknown } | undefined)?.delta ?? (data as { text?: unknown } | undefined)?.text;
      const delta = typeof deltaCandidate === "string" ? deltaCandidate : undefined;
      if (!delta || !delta.trim()) {
        return;
      }
      logEvent("assistant_delta", { delta });

      // Keep the whole answer (head-capped) for the completion delivery,
      // independent of the rolling progress-snippet buffer below.
      if (finalText.length < FINAL_MESSAGE_MAX_CHARS) {
        const remaining = FINAL_MESSAGE_MAX_CHARS - finalText.length;
        if (delta.length > remaining) {
          finalText += delta.slice(0, remaining);
          finalTextTruncated = true;
        } else {
          finalText += delta;
        }
      } else {
        finalTextTruncated = true;
      }

      lastProgressAt = Date.now();
      if (!streamProgress) {
        return;
      }

      if (stallNotified) {
        stallNotified = false;
        emit(`${relayLabel} resumed output.`, `${contextPrefix}:resumed`, "resumed");
      }

      pendingText += delta;
      if (pendingText.length > STREAM_BUFFER_MAX_CHARS) {
        pendingText = pendingText.slice(-STREAM_BUFFER_MAX_CHARS);
      }
      if (pendingText.length >= STREAM_SNIPPET_MAX_CHARS || delta.includes("\n\n")) {
        flushPending();
        return;
      }
      scheduleFlush();
      return;
    }

    if (event.stream !== "lifecycle") {
      return;
    }

    const phase = toTrimmedString((event.data as { phase?: unknown } | undefined)?.phase);
    logEvent("lifecycle", { phase: phase ?? "unknown", data: event.data });
    // A turn cut short on purpose is no answer, and saying it completed is
    // wrong: whoever cut it says what happened (the end notice, which wakes
    // the manager for the operator's Stop or someone else's newer message,
    // `gateway/session-end-notices.ts`; the Trash's closed line; the manager's
    // own stop needs no word). Roll 121 on mai: a harness chat moved to the
    // Trash mid-turn sent its manager the closed line and then an empty
    // "claude run completed.".
    if (isCutShortLifecycleEnd(event)) {
      dispose();
      return;
    }
    if (phase === "end") {
      flushPending();
      const startedAt = toFiniteNumber((event.data as { startedAt?: unknown } | undefined)?.startedAt);
      const endedAt = toFiniteNumber((event.data as { endedAt?: unknown } | undefined)?.endedAt);
      const durationMs = startedAt != null && endedAt != null && endedAt >= startedAt ? endedAt - startedAt : undefined;
      const resumedNote = params.afterGatewayRestart ? " (resumed after a gateway restart)" : "";
      const headline =
        durationMs != null
          ? `${relayLabel} run${resumedNote} completed in ${Math.max(1, Math.round(durationMs / 1000))}s.`
          : `${relayLabel} run${resumedNote} completed.`;
      // Deliver the harness's answer itself, newlines intact — the parent has
      // no other way to receive it (an external harness cannot call our tools).
      const answer = finalText.trim();
      const truncatedNote = finalTextTruncated ? "\n\n…(final message truncated)" : "";
      if (params.deliverReply && answer) {
        logEvent("team_chat_reply", { chars: answer.length });
        void params
          .deliverReply(`${answer}${truncatedNote}`)
          .then((notice) => {
            if (notice) {
              emit(notice, `${contextPrefix}:done`, "complete");
            }
          })
          .catch((error) => {
            logEvent("team_chat_reply_error", { error: error instanceof Error ? error.message : String(error) });
          });
        dispose();
        return;
      }
      const completionText = params.deliverReply
        ? `${relayLabel} finished your team chat message without a written reply.`
        : answer
          ? `${headline}\n\nFinal message from ${relayLabel}:\n\n${answer}${truncatedNote}`
          : headline;
      emit(completionText, `${contextPrefix}:done`, "complete");
      dispose();
      return;
    }

    if (phase === "error") {
      flushPending();
      const errorText = toTrimmedString((event.data as { error?: unknown } | undefined)?.error);
      if (params.afterGatewayRestart) {
        emit(
          `A gateway restart cut ${relayLabel}'s turn short, and resuming it failed` +
            `${errorText ? `: ${errorText.replace(/\.+$/, "")}` : ""}. ` +
            "Its chat and its work so far are kept: send it a message to have it carry on.",
          `${contextPrefix}:error`,
          "error",
        );
      } else if (errorText) {
        emit(`${relayLabel} run failed: ${errorText}`, `${contextPrefix}:error`, "error");
      } else {
        emit(`${relayLabel} run failed.`, `${contextPrefix}:error`, "error");
      }
      dispose();
    }
  });

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    clearFlushTimer();
    clearRelayLifetimeTimer();
    flushLogBuffer();
    clearInterval(noOutputWatcherTimer);
    unsubscribe();
    params.onDispose?.();
  };

  return {
    dispose,
    notifyStarted: emitStartNotice,
  };
}

export type AcpSpawnParentRelayHandle = {
  dispose: () => void;
  notifyStarted: () => void;
};
