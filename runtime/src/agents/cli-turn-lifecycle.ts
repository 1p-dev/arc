import { persistExternalTurnTranscript } from "../commands/acp-turn-writer.js";
import type { AgentCommandOpts } from "../commands/agent/types.js";
import { mutateSessionStoreEntry, type SessionEntry } from "../config/sessions.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import {
  clearStoppedCliTurn,
  formatStoppedCliTurnContext,
  peekStoppedCliTurn,
  type StoppedCliTurnContext,
} from "./cli-active-runs.js";
import * as cliRunner from "./cli-runner.js";
import { setCliSessionId } from "./cli-session.js";
import { didAgentRunAnswerSuccessfully } from "./pi-embedded-helpers/result.js";
import type { EmbeddedPiRunResult } from "./pi-embedded-runner.js";

export type CliTurnTranscriptParams = {
  body: string;
  sessionAgentId: string;
  sessionCwd: string;
  sessionFile?: string;
  /** Pass storePath/sessionStore into `persistExternalTurnTranscript` when resolving or validating the row. */
  useStoreForTranscript?: boolean;
  threadId?: string | number;
  userIdempotencyKey?: string;
  skipUserMessage?: boolean;
  systemEntries?: readonly InputSystemEntry[];
  beforeTranscriptWrite?: () => void | Promise<void>;
  clientMessageId?: AgentCommandOpts["clientMessageId"];
  uiResponse?: AgentCommandOpts["uiResponse"];
  replyToMessage?: boolean;
  inputProvenance?: AgentCommandOpts["inputProvenance"];
  teamChat?: AgentCommandOpts["teamChat"];
  suppressAssistantDisplay?: boolean;
  expectedSessionId?: string | null;
  /** Emitted on the assistant event when the turn answers; omit for callers that emit without sessionKey. */
  emitAssistantSessionKey?: boolean;
};

/**
 * Read any pending stopped-turn note for a CLI chat turn.
 *
 * Groups, heartbeats/sentries, and background/cron turns never read or consume
 * the operator's stopped-turn note.
 */
export function readPendingStoppedCliTurn(params: {
  sessionKey: string | undefined;
  sessionId: string | undefined;
  isGroupTurn?: boolean;
  isBackgroundOrHeartbeat?: boolean;
}): { stoppedTurn: StoppedCliTurnContext; contextText: string } | undefined {
  const expectedSessionId = params.sessionId?.trim();
  if (!params.sessionKey || !expectedSessionId || params.isGroupTurn || params.isBackgroundOrHeartbeat) {
    return undefined;
  }
  const stoppedTurn = peekStoppedCliTurn(params.sessionKey, { expectedSessionId });
  if (!stoppedTurn) {
    return undefined;
  }
  return {
    stoppedTurn,
    contextText: formatStoppedCliTurnContext(stoppedTurn),
  };
}

/**
 * Shared CLI turn lifecycle used by all `runCliAgent` callers (`commands/agent.ts`,
 * `auto-reply/reply/agent-runner-execution.ts`, and `cron/isolated-agent/run.ts`).
 *
 * Owns:
 * 1. Generation-guarded early CLI session-id persistence once the backend proves the
 *    program has written its session on disk (callers without a durable session store
 *    omit `onCliSessionId` so the runner treats them as unresumable).
 * 2. Clearing the pending stopped-turn note once the replacement turn starts.
 * 3. Running the turn's aftermath (locked transcript write with reply or
 *    interrupted marker, and final session-id save) inside `runCliAgent`'s
 *    `onBeforeRelease` hook BEFORE the runner records the stopped-turn note or
 *    releases the active run and wakes the next turn. Store errors during aftermath
 *    are logged and never fail an answered or stopped run.
 */
export async function runCliTurnWithLifecycle(params: {
  cli: Omit<Parameters<typeof cliRunner.runCliAgent>[0], "onCliSessionId" | "onBeforeRelease" | "onRunStarted">;
  storePath?: string;
  sessionStore?: Record<string, SessionEntry>;
  getSessionEntry: () => SessionEntry | undefined;
  onSessionEntryUpdated?: (entry: SessionEntry) => void;
  pendingStoppedCliTurn?: StoppedCliTurnContext;
  onRunStarted?: () => void;
  onBeforeAftermath?: () => void;
  onTurnPersisted?: () => void;
  onAftermathError?: (kind: "stopped" | "reply" | "session", error: unknown) => void;
  transcript: CliTurnTranscriptParams;
}): Promise<EmbeddedPiRunResult> {
  const { cli, storePath, sessionStore, transcript } = params;
  const sessionKey = cli.sessionKey;
  const sessionId = cli.sessionId;
  const provider = cli.provider;
  const model = cli.model;
  const canPersistToStore = Boolean(sessionKey && storePath);

  const persistEarlyCliSessionId = async (info: { sessionId: string; startedHere: boolean }): Promise<boolean> => {
    if (!sessionKey || !storePath) {
      return false;
    }
    try {
      let persisted = false;
      const updated = await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: (current) => {
          if (!current || current.sessionId !== sessionId) {
            return undefined;
          }
          persisted = true;
          const next = { ...current };
          setCliSessionId(next, provider, info.sessionId, { startedHere: info.startedHere });
          next.updatedAt = Date.now();
          return next;
        },
      });
      if (persisted && updated) {
        if (sessionStore) {
          sessionStore[sessionKey] = updated;
        }
        params.onSessionEntryUpdated?.(updated);
      }
      return persisted;
    } catch (error) {
      params.onAftermathError?.("session", error);
      return false;
    }
  };

  const persistFinalCliSessionId = async (
    finalCliSessionId: string | undefined,
    startedHere: boolean,
    opts?: { abortedLastRun?: boolean },
  ): Promise<boolean> => {
    const trimmed = finalCliSessionId?.trim();
    if (!sessionKey || !storePath) {
      return false;
    }
    if (!trimmed && opts?.abortedLastRun !== true) {
      return false;
    }
    try {
      let persisted = false;
      const updated = await mutateSessionStoreEntry({
        storePath,
        sessionKey,
        mutate: (current) => {
          if (!current || current.sessionId !== sessionId) {
            return undefined;
          }
          const next = { ...current };
          if (trimmed) {
            setCliSessionId(next, provider, trimmed, { startedHere });
          }
          if (opts?.abortedLastRun !== undefined) {
            next.abortedLastRun = opts.abortedLastRun;
          }
          next.updatedAt = Date.now();
          persisted = true;
          return next;
        },
      });
      if (persisted && updated) {
        if (sessionStore) {
          sessionStore[sessionKey] = updated;
        }
        params.onSessionEntryUpdated?.(updated);
      }
      return persisted;
    } catch (error) {
      params.onAftermathError?.("session", error);
      return false;
    }
  };

  let aftermathRan = false;
  const runAftermathOnce = async (result: EmbeddedPiRunResult): Promise<void> => {
    if (aftermathRan) {
      return;
    }
    aftermathRan = true;

    const superseded = result.meta?.aborted === true && result.meta?.abortReason === "superseded";
    if (superseded) {
      params.onBeforeAftermath?.();
      if (sessionKey) {
        try {
          const updatedEntry = await persistExternalTurnTranscript({
            body: transcript.body,
            finalText: "",
            sessionId,
            sessionKey,
            sessionEntry: params.getSessionEntry(),
            ...(transcript.useStoreForTranscript || !transcript.sessionFile ? { sessionStore, storePath } : {}),
            ...(transcript.sessionFile ? { sessionFile: transcript.sessionFile } : {}),
            sessionAgentId: transcript.sessionAgentId,
            threadId: transcript.threadId,
            sessionCwd: transcript.sessionCwd,
            userIdempotencyKey: transcript.userIdempotencyKey,
            skipUserMessage: transcript.skipUserMessage,
            ...(transcript.systemEntries ? { systemEntries: transcript.systemEntries } : {}),
            beforeTranscriptWrite: transcript.beforeTranscriptWrite,
            clientMessageId: transcript.clientMessageId,
            uiResponse: transcript.uiResponse,
            replyToMessage: transcript.replyToMessage,
            inputProvenance: transcript.inputProvenance,
            teamChat: transcript.teamChat,
            suppressAssistantDisplay: transcript.suppressAssistantDisplay,
            assistantProvider: provider,
            assistantModel: model,
            expectedSessionId: transcript.expectedSessionId,
            abortedTurn: {
              runId: cli.runId,
              abortOrigin: "rpc",
              abortReason: "superseded",
            },
          });
          if (updatedEntry) {
            params.onSessionEntryUpdated?.(updatedEntry);
          }
          params.onTurnPersisted?.();
        } catch (error) {
          params.onAftermathError?.("stopped", error);
        }
      }
      const saved = await persistFinalCliSessionId(
        result.meta?.agentMeta?.sessionId,
        result.meta?.agentMeta?.cliSessionStarted === true,
        { abortedLastRun: true },
      );
      if (saved && result.meta?.agentMeta) {
        result.meta.agentMeta.cliSessionPersisted = true;
      }
      return;
    }

    if (!didAgentRunAnswerSuccessfully(result)) {
      return;
    }
    params.onBeforeAftermath?.();
    const replyText = (result.payloads ?? [])
      .map((payload) => payload.text?.trim())
      .filter((text): text is string => Boolean(text))
      .join("\n\n");
    if (replyText && !transcript.suppressAssistantDisplay) {
      emitAgentEvent({
        runId: cli.runId,
        ...(transcript.emitAssistantSessionKey !== false && sessionKey ? { sessionKey } : {}),
        stream: "assistant",
        data: { text: replyText },
      });
    }
    if (sessionKey) {
      try {
        const updatedEntry = await persistExternalTurnTranscript({
          body: transcript.body,
          finalText: replyText,
          sessionId,
          sessionKey,
          sessionEntry: params.getSessionEntry(),
          ...(transcript.useStoreForTranscript || !transcript.sessionFile ? { sessionStore, storePath } : {}),
          ...(transcript.sessionFile ? { sessionFile: transcript.sessionFile } : {}),
          sessionAgentId: transcript.sessionAgentId,
          threadId: transcript.threadId,
          sessionCwd: transcript.sessionCwd,
          userIdempotencyKey: transcript.userIdempotencyKey,
          skipUserMessage: transcript.skipUserMessage,
          ...(transcript.systemEntries ? { systemEntries: transcript.systemEntries } : {}),
          beforeTranscriptWrite: transcript.beforeTranscriptWrite,
          clientMessageId: transcript.clientMessageId,
          uiResponse: transcript.uiResponse,
          replyToMessage: transcript.replyToMessage,
          inputProvenance: transcript.inputProvenance,
          teamChat: transcript.teamChat,
          suppressAssistantDisplay: transcript.suppressAssistantDisplay,
          assistantProvider: provider,
          assistantModel: model,
          assistantUsage: result.meta?.agentMeta?.usage,
          expectedSessionId: transcript.expectedSessionId,
        });
        if (updatedEntry) {
          params.onSessionEntryUpdated?.(updatedEntry);
        }
        params.onTurnPersisted?.();
      } catch (error) {
        params.onAftermathError?.("reply", error);
      }
    }
    const saved = await persistFinalCliSessionId(
      result.meta?.agentMeta?.sessionId,
      result.meta?.agentMeta?.cliSessionStarted === true,
    );
    if (saved && result.meta?.agentMeta) {
      result.meta.agentMeta.cliSessionPersisted = true;
    }
  };

  const result = await cliRunner.runCliAgent({
    ...cli,
    onRunStarted: () => {
      if (sessionKey && params.pendingStoppedCliTurn) {
        clearStoppedCliTurn(sessionKey, params.pendingStoppedCliTurn.stoppedAt);
      }
      params.onRunStarted?.();
    },
    ...(canPersistToStore ? { onCliSessionId: persistEarlyCliSessionId } : {}),
    onBeforeRelease: runAftermathOnce,
  });

  // Fallback for unit tests that mock `runCliAgent` without invoking `onBeforeRelease`.
  if (!aftermathRan) {
    await runAftermathOnce(result);
  }
  return result;
}
