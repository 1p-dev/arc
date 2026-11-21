import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../config/sessions/paths.js";
import { isCutShortLifecycleEnd, onAgentEvent } from "../infra/agent-events.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";
import { noteManagerTold } from "./session-told.js";

const DEFAULT_MAX_RELAY_LIFETIME_MS = 6 * 60 * 60 * 1000;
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

/**
 * Watches a harness run for the session that started or messaged it, and
 * tells that session how it ended: its final message when it completes, the
 * failure when it fails, and a timeout when it never ends. An external harness
 * cannot call Player One's tools, so this is how its answer reaches its
 * starter. Nothing reaches the parent before the run ends: the progress
 * snippets, stall notices and start notice that `sessions_spawn`'s
 * `streamTo: "parent"` turned on went with that route (lane G of the harness
 * agents round, 21 November 2026).
 */
export function startAcpSpawnParentStreamRelay(params: {
  runId: string;
  parentSessionKey: string;
  childSessionKey: string;
  agentId: string;
  /** Where the relay's diagnostics log goes, beside the child's transcript (`resolveAcpSpawnStreamLogPath`). */
  logPath?: string;
  maxRelayLifetimeMs?: number;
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
    };
  }

  const maxRelayLifetimeMs =
    typeof params.maxRelayLifetimeMs === "number" && Number.isFinite(params.maxRelayLifetimeMs)
      ? Math.max(1_000, Math.floor(params.maxRelayLifetimeMs))
      : DEFAULT_MAX_RELAY_LIFETIME_MS;

  const relayLabel = truncate(compactWhitespace(params.agentId), 40) || "ACP child";
  const contextPrefix = `acp-spawn:${runId}`;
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
  const emit = (text: string, contextKey: string, event: "complete" | "error" | "timeout") => {
    const cleaned = text.trim();
    if (!cleaned) {
      return;
    }
    if (event === "error") {
      // The manager end notice does not tell this failure again.
      noteManagerTold(params.childSessionKey);
    }
    logEvent("system_event", { contextKey, text: cleaned });
    eventSequence += 1;
    void deliverSessionInput({
      sessionKey: parentSessionKey,
      idempotencyKey: `${contextKey}:${eventSequence}`,
      // The end is what the parent is waiting on; let it join an occupied
      // queue or active run instead of sitting behind queued turns.
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "acp-progress",
        text: cleaned,
        rollupKey: `${contextPrefix}:status`,
        modelContextLimit: 1,
        suppressAssistantDisplay: false,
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

  let disposed = false;
  let finalText = "";
  let finalTextTruncated = false;

  const relayLifetimeTimer = setTimeout(() => {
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

      // Keep the whole answer (head-capped) for the completion delivery.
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
    clearTimeout(relayLifetimeTimer);
    flushLogBuffer();
    unsubscribe();
    params.onDispose?.();
  };

  return {
    dispose,
  };
}

export type AcpSpawnParentRelayHandle = {
  dispose: () => void;
};
