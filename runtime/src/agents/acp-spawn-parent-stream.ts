import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { harnessNoticeStamp } from "../acp/harness-notice-stamp.js";
import { RESUME_HELD_LEAD } from "../acp/runtime/resume-held.js";
import { readAcpSessionEntry, upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../config/sessions/paths.js";
import { isCutShortLifecycleEnd, onAgentEvent } from "../infra/agent-events.js";
import { cleanTagLabel } from "../sessions/session-label.js";
import { queueTeamChatChainForNextTurn } from "../sessions/team-chat-turn-chain.js";
import { nextTeamChatWakeChain, type TeamChatCausalChain } from "../sessions/team-chat.js";
import { deliverSystemSessionInput } from "./session-input/system-delivery.js";
import { noteManagerTold } from "./session-told.js";
import { harnessSecretValues } from "./tool-result-mask/harness-secrets.js";
import { scrubHarnessText } from "./tool-result-mask/harness-text.js";

const DEFAULT_MAX_RELAY_LIFETIME_MS = 6 * 60 * 60 * 1000;
export const RESTART_BEFORE_SESSION_LEAD = "This coding app had not opened a session before the restart";
// The harness's final answer is relayed verbatim into the parent turn on
// completion; cap it so a runaway transcript cannot flood the parent context.

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return value.slice(0, maxChars);
  }
  return `${value.slice(0, maxChars - 1)}…`;
}

function formatUtcHm(epochMs: number): string {
  return `${new Date(epochMs).toISOString().slice(11, 16)} UTC`;
}

function toTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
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
 * Watches a harness run for the session that started it, and tells that
 * session what the runtime itself has to say of it: the failure when it fails,
 * and a timeout when it never ends. A harness answers with `teammate` or
 * `manager_respond` on Arc's MCP, as any agent does, so nothing is sent for it
 * when it completes (Frank, 21 Nov: "there should be no auto reply ofc, agents
 * decide who they reply to"); every harness has that MCP, on this installation
 * and on a paired computer (lane L). Nothing reaches the parent before the run ends: the progress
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
  /** The run is the turn a boot resumed after a gateway restart cut it short: its end and its failure say so. */
  afterGatewayRestart?: boolean;
  /** Root run id of the restart recovery chain, so a no-session alert deduplicates across repeated restarts. */
  restartRootRunId?: string;
  /**
   * The teammate chain the harness's start continued: what the relay brings wakes the starter one hop further on it,
   * so the turn it wakes counts (security review of lane J, M2).
   */
  teamChatChain?: TeamChatCausalChain;
  /** Called once when the relay ends, whether the run finished, failed or was cancelled. */
  onDispose?: () => void;
  deps?: {
    deliverSystemSessionInput?: typeof deliverSystemSessionInput;
    /** The values what it brings is masked of (`agents/tool-result-mask/harness-secrets.ts`); a test gives its own. */
    secretValues?: (sessionKey: string) => Promise<readonly string[]>;
    hasRunningTurn?: (sessionKey: string) => boolean;
    readAcpSessionEntry?: typeof readAcpSessionEntry;
    upsertAcpSessionMeta?: typeof upsertAcpSessionMeta;
    noteManagerTold?: typeof noteManagerTold;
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

  const relayLabel = truncate(cleanTagLabel(params.agentId), 40) || "ACP child";
  const contextPrefix = `acp-spawn:${runId}`;
  const deliverSessionInput = params.deps?.deliverSystemSessionInput ?? deliverSystemSessionInput;
  const checkHasRunningTurn =
    params.deps?.hasRunningTurn ?? ((sessionKey: string) => getAcpSessionManager().hasRunningTurn(sessionKey));
  const readSessionEntry = params.deps?.readAcpSessionEntry ?? readAcpSessionEntry;
  const updateSessionMeta = params.deps?.upsertAcpSessionMeta ?? upsertAcpSessionMeta;
  const markManagerTold = params.deps?.noteManagerTold ?? noteManagerTold;
  // What it tells the starter (a failure, in the harness's or its adapter's words) can quote what the harness's files
  // held: masked before it reaches the starter's model (security re-read of lane J, G1). Read as the relay starts.
  let secretValues: readonly string[] = [];
  void (params.deps?.secretValues ?? harnessSecretValues)(params.childSessionKey).then(
    (values) => {
      secretValues = values;
    },
    () => undefined,
  );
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
  const emit = (text: string, contextKey: string, event: "error" | "timeout", extraData?: Record<string, unknown>) => {
    const cleaned = text.trim();
    if (!cleaned) {
      return;
    }
    if (event === "error" || event === "timeout") {
      // The manager end notice / heartbeat does not tell this failure or timeout again (T-1213).
      markManagerTold(params.childSessionKey);
    }
    const masked = scrubHarnessText(cleaned, secretValues);
    logEvent("system_event", { contextKey, text: masked });
    eventSequence += 1;
    // Stamped from the harness's and parent's own records (`harnessNoticeStamp` / `sessionEndNoticeTurn`), carrying
    // both the more-outside origin and the scheduled jobs both sides descend from so an inside lead woken after a
    // failure or restart can act on its coder while outside or unreadable chains stay refused.
    const stamp = harnessNoticeStamp({
      childSessionKey: params.childSessionKey,
      targetSessionKey: parentSessionKey,
      runId,
    });
    if (params.teamChatChain) {
      queueTeamChatChainForNextTurn(parentSessionKey, nextTeamChatWakeChain(params.teamChatChain));
    }
    void deliverSessionInput({
      sessionKey: parentSessionKey,
      idempotencyKey: `${contextKey}:${eventSequence}`,
      // The end is what the parent is waiting on; let it join an occupied
      // queue or active run instead of sitting behind queued turns.
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "acp-progress",
        ...stamp,
        text: masked,
        rollupKey: `${contextPrefix}:status`,
        modelContextLimit: 1,
        suppressAssistantDisplay: false,
        data: {
          source: "acp",
          event,
          runId,
          childSessionKey: params.childSessionKey,
          agentId: params.agentId,
          ...extraData,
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

  const relayLifetimeTimer = setTimeout(() => {
    if (disposed) {
      return;
    }
    let running = false;
    try {
      running = Boolean(checkHasRunningTurn(params.childSessionKey));
    } catch {
      running = false;
    }
    let lastActivityAt: number | undefined;
    try {
      const stored = readSessionEntry({ sessionKey: params.childSessionKey });
      const rawAt = stored?.acp?.lastActivityAt ?? stored?.entry?.updatedAt;
      if (typeof rawAt === "number" && Number.isFinite(rawAt)) {
        lastActivityAt = rawAt;
      }
    } catch {
      lastActivityAt = undefined;
    }
    const timeoutSeconds = Math.max(1, Math.round(maxRelayLifetimeMs / 1000));
    const quietSuffix = lastActivityAt !== undefined ? `, quiet since ${formatUtcHm(lastActivityAt)}` : "";
    const statusText = running ? `still running${quietSuffix}` : `not running${quietSuffix}`;
    const actionHint = running
      ? "Send it a message or stop it."
      : "Check its transcript, send it a message, or stop it.";
    const timeoutMessage = `${relayLabel} stream relay timed out after ${timeoutSeconds}s without completion (${statusText}). ${actionHint}`;
    try {
      void updateSessionMeta({
        sessionKey: params.childSessionKey,
        mutate: (current) => {
          if (!current) {
            return undefined;
          }
          return {
            ...current,
            state: running ? "running" : "error",
            lastError: timeoutMessage,
          };
        },
      }).catch(() => {
        // Best-effort status sync; never block or drop the parent notice.
      });
    } catch {
      // Best-effort status sync; never block or drop the parent notice.
    }
    emit(timeoutMessage, `${contextPrefix}:timeout`, "timeout", {
      running,
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    });
    dispose();
  }, maxRelayLifetimeMs);
  relayLifetimeTimer.unref?.();

  const unsubscribe = onAgentEvent((event) => {
    if (disposed || event.runId !== runId) {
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
    if (isCutShortLifecycleEnd(event) || (phase === "error" && event.data.aborted === true)) {
      dispose();
      return;
    }
    if (phase === "end") {
      // Every harness answers for itself, with `teammate` or `manager_respond` on Arc's MCP, which every harness has
      // everywhere (lane L), so nothing is sent for a completed run.
      logEvent("end_left_to_harness");
      dispose();
      return;
    }

    if (phase === "error") {
      const errorText = toTrimmedString((event.data as { error?: unknown } | undefined)?.error);
      // Harness error text stays out of the notice itself: the full error is persisted in the harness's chat
      // transcript (`persistChatRequestFailureInSessionLane`) and session metadata (`acp.lastError`).
      if (params.afterGatewayRestart && errorText?.startsWith(RESTART_BEFORE_SESSION_LEAD)) {
        emit(
          `A gateway restart cut ${relayLabel} short before its coding app opened a session, and it was not told to carry on. Its task may stand in its chat (${params.childSessionKey}) although the coding app never got it. If the chat shows no work on it, send the whole task again.`,
          params.restartRootRunId ? `acp-restart-no-session:${params.restartRootRunId}` : `${contextPrefix}:error`,
          "error",
        );
        dispose();
        return;
      }
      if (params.afterGatewayRestart) {
        const held = errorText?.startsWith(RESUME_HELD_LEAD) === true;
        emit(
          held
            ? `A gateway restart cut ${relayLabel}'s turn short, and its harness session is held because it could not be resumed. Nothing was started fresh and its session is kept. Check its chat (${params.childSessionKey}) for the error, then send it a message once the cause is fixed.`
            : `A gateway restart cut ${relayLabel}'s turn short, and resuming it failed. Its chat and its work so far are kept: send it a message to have it carry on. Check its chat (${params.childSessionKey}) for the error.`,
          `${contextPrefix}:error`,
          "error",
        );
      } else {
        emit(
          `${relayLabel} run failed. Check its chat (${params.childSessionKey}) for the error.`,
          `${contextPrefix}:error`,
          "error",
        );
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
