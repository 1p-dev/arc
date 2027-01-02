import { randomUUID } from "node:crypto";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import {
  isModelFallbackFailureError,
  serializeOwnersModelFailure,
  serializeTerminalModelFailure,
} from "../agents/model-fallback-failure.js";
import { refusalCardOf } from "../agents/no-answer/refusal-card.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { withholdsMemoryNotes, withholdsOperatorFacts } from "../agents/prompt/operator-section.js";
import { sessionSandboxedOrUnknown } from "../agents/sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { isDrainRefusalHeldByQueue, isRetryableSessionInputHeldByQueue } from "../agents/session-input/drain-hold.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { isSamePath } from "../canon/paths.js";
import { getChat } from "../chat-catalog/store.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  mergeSessionEntry,
  mutateSessionStoreEntry,
  SessionStore,
} from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { isAcpSessionKey } from "../routing/session-key.js";
import { originOfSessionRow } from "../sessions/session-origin.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";
import { type ChatRequestRows, findChatRequestRows, findChatRequestRowsInTail } from "./chat-request-failure-rows.js";
import { buildRestartResumeFailedEntry, isFailedRestartResume } from "./gateway-restart-resume-failed.js";
import { appendInjectedUserMessageToTranscript } from "./server-methods/chat-transcript-inject.js";
import {
  ensureAndBindSessionGeneration,
  resolveSessionGenerationIdentity,
  type SessionGenerationIdentity,
} from "./session-generation-identity.js";
import { loadSessionEntry } from "./session-utils.js";
import { classifyRunErrorToSystemEntry } from "./system-entry-classify.js";
import { appendSystemEntryToTranscript, type AppendSystemEntryResult } from "./system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

export type PersistChatRequestFailureResult = AppendSystemEntryResult & {
  recorded?: boolean;
  permanent?: boolean;
};

export function buildChatRequestFailureMessage(message: string, attachments: unknown): string {
  const text = message.trim();
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return text;
  }
  const names = attachments.slice(0, 12).map((attachment) => {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
      return "Attachment";
    }
    const fileName = (attachment as { fileName?: unknown }).fileName;
    return typeof fileName === "string" && fileName.trim() ? fileName.trim().slice(0, 160) : "Attachment";
  });
  if (attachments.length > names.length) {
    names.push(`${attachments.length - names.length} more`);
  }
  const attachmentSummary = `Attachments: ${names.join(", ")}`;
  return text ? `${text}\n${attachmentSummary}` : attachmentSummary;
}

type PersistChatRequestFailureParams = {
  sessionKey: string;
  message: string;
  idempotencyKey: string;
  rawError: string;
  /**
   * The failure itself, from a caller that holds it. A refusal at admission by
   * a draining gateway leaves an input the session-input queue holds to the
   * next process (`drain-hold.ts`); every other failure writes the user turn.
   */
  failure?: unknown;
  clientMessageId?: string;
  provenance?: Record<string, unknown>;
  teamChat?: Record<string, unknown>;
  redactForNonOwner?: boolean;
  /**
   * The typed entry the failed turn carried, when it was a system turn (a
   * lock grant, a timer, a restart's resume). When the turn's message is the
   * entry's own text, that text is the runtime's, not the operator's, so no
   * user row is written for it; an operator's message that travels with an
   * entry (a long audio transcript's) is still written. A restart's resume
   * that failed is recorded as the restart's own entry
   * (`gateway-restart-resume-failed.ts`).
   */
  systemEntry?: Pick<InputSystemEntry, "type" | "text" | "data">;
  /**
   * The send was refused before any model was asked (`chat-start-refusal.ts`): the entry's data says so, and the card
   * shows its reason alone. A turn that Arc's busy database stopped carries the same mark (`system-entry-classify.ts`).
   */
  startRefused?: true;
  /** The run was stopped (Stop, or an operator turn that superseded it), not failed. */
  stopped?: boolean;
  /** True when dispatched from the durable `session-input` queue. */
  sessionInputDispatch?: boolean;
  /** True when the turn had already started a tool call, visible answer, or unobservable external run. */
  workStarted?: boolean;
  /**
   * A channel's run whose outside contact was told one sentence: write the entry alone, for the owner's eyes only
   * (`isCardOnlySystemEntry`). The contact's message stays the runner's to write.
   */
  cardOnly?: boolean;
};

/** The failed turn's message is its system entry's own text: the runtime's words, never a user row. */
function isRuntimeTextTurn(params: PersistChatRequestFailureParams): boolean {
  return params.systemEntry !== undefined && params.message.trim() === params.systemEntry.text.trim();
}

/** Whether the failed turn's message is one to write when the transcript does not have it. */
function writesUserRow(params: PersistChatRequestFailureParams, heldByQueue: boolean): boolean {
  return !params.cardOnly && !heldByQueue && !isRuntimeTextTurn(params) && params.message.length > 0;
}

/**
 * Decided when the failure is recorded, never inside the lane task: after an
 * in-process restart a task queued behind a long turn runs with the drain over
 * and the next queue already claiming, and a user row written then would settle
 * the held input without running it.
 */
function isHeldByQueue(params: PersistChatRequestFailureParams, sessionKey: string): boolean {
  return (
    isDrainRefusalHeldByQueue({
      failure: params.failure,
      sessionKey,
      clientMessageId: params.clientMessageId,
    }) ||
    isRetryableSessionInputHeldByQueue({
      sessionInputDispatch: params.sessionInputDispatch,
      stopped: params.stopped,
      workStarted: params.workStarted,
      sessionKey,
      clientMessageId: params.clientMessageId,
    })
  );
}

/** Persist a server-owned request failure in transcript order. If the normal
 * runner already wrote the user turn, or the session-input queue holds it for
 * the next process (`heldByQueue`), only the typed system row is added. */
function persistChatRequestFailureToTranscript(
  params: PersistChatRequestFailureParams,
  transcriptPath: string,
  // The canonical key the admission already resolved. Named on the live push so
  // the listeners do not walk the session index to work it out from the file.
  broadcastSessionKey: string | undefined,
  heldByQueue: boolean,
  // The request's rows found in the whole transcript, by a caller that could wait for that read.
  found?: ChatRequestRows,
  includeRawErrorInRestartText = true,
): PersistChatRequestFailureResult {
  // Read here as well, for a row that landed since `found` was read.
  const tail = findChatRequestRowsInTail(transcriptPath, params.idempotencyKey);
  const existing: ChatRequestRows = {
    userTurn: tail.userTurn || found?.userTurn === true,
    systemError: tail.systemError || found?.systemError === true,
  };
  if (!existing.userTurn && writesUserRow(params, heldByQueue)) {
    const userResult = appendInjectedUserMessageToTranscript({
      transcriptPath,
      message: params.message,
      idempotencyKey: params.idempotencyKey,
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
      ...(params.provenance ? { provenance: params.provenance } : {}),
      ...(params.teamChat ? { teamChat: params.teamChat } : {}),
      ...(broadcastSessionKey ? { broadcastSessionKey } : {}),
    });
    if (!userResult.ok) {
      return { ok: false, error: userResult.error ?? "failed to persist user turn" };
    }
  }

  if (existing.systemError) {
    return { ok: true, recorded: true };
  }

  // A refusal the model walk or the no-model check raised carries the card it
  // would have shown had the run begun: the limit card, "No model is selected".
  // Written from the failure itself, so a turn refused before any lifecycle
  // event reads the same as one the walk ended.
  // A refusal of another kind can carry a card beside it.
  const refusalCard = refusalCardOf(params.failure);
  const classified = classifyRunErrorToSystemEntry(
    params.redactForNonOwner && (!includeRawErrorInRestartText || params.provenance?.kind === "remote_peer")
      ? CONTACT_FAILURE_TEXT
      : params.rawError,
    isModelFallbackFailureError(params.failure)
      ? {
          modelFailure: params.cardOnly
            ? serializeOwnersModelFailure(params.failure)
            : serializeTerminalModelFailure(params.failure),
          rawError: params.rawError,
        }
      : refusalCard
        ? { modelFailure: refusalCard, rawError: params.rawError }
        : undefined,
  );
  const entry =
    params.systemEntry &&
    !params.stopped &&
    isFailedRestartResume({
      sessionKey: broadcastSessionKey ?? params.sessionKey,
      systemEntry: params.systemEntry,
      classified,
    })
      ? buildRestartResumeFailedEntry({
          systemEntry: params.systemEntry,
          rawError: params.rawError,
          resumeRunId: params.idempotencyKey,
          includeRawErrorInText: includeRawErrorInRestartText,
        })
      : {
          ...classified,
          data: {
            ...classified.data,
            runId: params.idempotencyKey,
            ...(params.startRefused ? { startRefused: true } : {}),
          },
        };
  const appended = appendSystemEntryToTranscript({
    transcriptPath,
    type: entry.type,
    severity: entry.severity,
    text: entry.text,
    rollupKey: entry.rollupKey,
    data: params.cardOnly ? { ...entry.data, cardOnly: true } : entry.data,
    idempotencyKey: `${params.idempotencyKey}:system-error`,
    ...(broadcastSessionKey ? { sessionKey: broadcastSessionKey } : {}),
  });
  return appended.ok ? { ...appended, recorded: true } : appended;
}

function admitChatFailureGeneration(sessionKey: string):
  | {
      ok: true;
      identity: SessionGenerationIdentity;
      createGeneration: boolean;
      requireCatalogueRow: boolean;
      includeRawErrorInRestartText: boolean;
    }
  | { ok: false; error: string; permanent?: boolean } {
  const loaded = loadSessionEntry(sessionKey);
  if (!loaded.storePath) {
    return { ok: false, error: "chat failure session store not resolved", permanent: true };
  }
  const createGeneration = !loaded.entry?.sessionId;
  const sessionId = loaded.entry?.sessionId?.trim() || randomUUID();
  const agentId = resolveSessionAgentId({
    sessionKey: loaded.canonicalKey,
    config: loaded.cfg,
  });
  if (isEngramAgentId(agentId)) {
    return { ok: false, error: "engram_coordinator_admission_required", permanent: true };
  }
  if (!isAuthorizedSessionAgent({ cfg: loaded.cfg, sessionKey, entry: loaded.entry })) {
    return {
      ok: false,
      error: isAcpSessionKey(sessionKey)
        ? "chat failure unavailable ACP session"
        : `chat failure unknown agent id "${agentId}"`,
      permanent: true,
    };
  }
  try {
    const entryStartedBy = typeof loaded.entry?.startedBy === "string" ? loaded.entry.startedBy.trim() : "";
    const entryOrigin = originOfSessionRow(loaded.canonicalKey, loaded.entry);
    const entryBelongsToNonOwner =
      entryStartedBy.toLowerCase().startsWith("software:") || (entryOrigin !== undefined && entryOrigin !== "operator");
    const includeRawErrorInRestartText = !(
      withholdsOperatorFacts({ agentId, sessionKey: loaded.canonicalKey }) ||
      withholdsMemoryNotes({ agentId, sessionKey: loaded.canonicalKey }) ||
      entryBelongsToNonOwner ||
      sessionSandboxedOrUnknown({ cfg: loaded.cfg, sessionKey: loaded.canonicalKey, sessionId })
    );
    return {
      ok: true,
      createGeneration,
      requireCatalogueRow: getChat(loaded.canonicalKey) !== null,
      includeRawErrorInRestartText,
      identity: resolveSessionGenerationIdentity({
        sessionKey: loaded.canonicalKey,
        sessionId,
        agentId,
        storePath: loaded.storePath,
        sessionFile: loaded.entry?.sessionFile,
        playerOneSessionVersion:
          loaded.entry?.playerOneSessionVersion ?? (createGeneration ? CURRENT_PLAYER_ONE_SESSION_VERSION : undefined),
      }),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function materializeAdmittedChatFailureGeneration(params: {
  identity: SessionGenerationIdentity;
  createGeneration: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!params.createGeneration) {
    return { ok: true };
  }
  let generationConflict: string | undefined;
  let transcriptConflict = false;
  try {
    const entry = await mutateSessionStoreEntry({
      storePath: params.identity.storePath,
      sessionKey: params.identity.sessionKey,
      mutate: (existing) => {
        if (existing?.sessionId) {
          generationConflict = existing.sessionId;
          return undefined;
        }
        const next = mergeSessionEntry(existing, {
          sessionId: params.identity.sessionId,
          playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
          updatedAt: Date.now(),
          startRefused: true,
        });
        const nextIdentity = resolveSessionGenerationIdentity({
          sessionKey: params.identity.sessionKey,
          sessionId: params.identity.sessionId,
          agentId: params.identity.agentId,
          storePath: params.identity.storePath,
          sessionFile: next.sessionFile,
          playerOneSessionVersion: next.playerOneSessionVersion,
        });
        // Both sides are the transcript this failure belongs to: one resolved
        // when the request was admitted, one derived from the entry as it
        // stands now. A symlinked or differently spelled route to the same file
        // is the same transcript, and only a different FILE is a conflict.
        if (!isSamePath(nextIdentity.transcriptPath, params.identity.transcriptPath)) {
          transcriptConflict = true;
          return undefined;
        }
        return next;
      },
    });
    if (generationConflict) {
      return {
        ok: false,
        error: `chat session generation changed from missing to ${generationConflict}`,
      };
    }
    if (transcriptConflict) {
      return { ok: false, error: "chat session transcript identity changed before creation" };
    }
    return entry?.sessionId === params.identity.sessionId
      ? { ok: true }
      : { ok: false, error: "chat failure session entry not created" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Records a failure at once, looking for the request's rows in the transcript's tail only. */
export function persistChatRequestFailure(params: PersistChatRequestFailureParams): PersistChatRequestFailureResult {
  const admitted = admitChatFailureGeneration(params.sessionKey);
  if (!admitted.ok) {
    return admitted;
  }
  if (admitted.createGeneration) {
    return { ok: false, error: "chat failure session id not resolved" };
  }
  const bound = ensureAndBindSessionGeneration(admitted.identity, {
    requireCatalogueRow: admitted.requireCatalogueRow,
  });
  if (!bound.ok) {
    return bound;
  }
  return persistChatRequestFailureToTranscript(
    params,
    admitted.identity.transcriptPath,
    admitted.identity.sessionKey,
    isHeldByQueue(params, admitted.identity.sessionKey),
    undefined,
    admitted.includeRawErrorInRestartText,
  );
}

export function persistChatRequestFailureInSessionLane(
  params: PersistChatRequestFailureParams,
): Promise<PersistChatRequestFailureResult> {
  const admitted = admitChatFailureGeneration(params.sessionKey);
  if (!admitted.ok) {
    return Promise.resolve(admitted);
  }
  const heldByQueue = isHeldByQueue(params, admitted.identity.sessionKey);
  // Recording a failure must not queue behind a drain: during a restart the
  // failure being recorded is very often the drain itself (#542), and that is
  // exactly when the operator needs the row. Lane serialisation is unchanged.
  return enqueueCommandInLane(
    resolveSessionLane(admitted.identity.sessionKey),
    async () => {
      const sessionReady = await materializeAdmittedChatFailureGeneration(admitted);
      if (!sessionReady.ok) {
        return sessionReady;
      }
      const { transcriptPath } = admitted.identity;
      // Every read that is linear in the transcript is made here, off the event
      // loop and before the generation is bound, so nothing awaits between that
      // check and the writes.
      const found = await findChatRequestRows(transcriptPath, params.idempotencyKey);
      if (!found.userTurn && writesUserRow(params, heldByQueue)) {
        // The user row needs a sequence; without one the writer opens the whole transcript.
        await prepareTranscriptForSystemEntryAppend(transcriptPath);
      }
      const bound = ensureAndBindSessionGeneration(admitted.identity, {
        requireCatalogueRow: admitted.requireCatalogueRow,
      });
      if (!bound.ok) {
        if (admitted.createGeneration) {
          await SessionStore.deleteIfSessionId(
            admitted.identity.storePath,
            admitted.identity.sessionKey,
            admitted.identity.sessionId,
          );
        }
        return bound;
      }
      return persistChatRequestFailureToTranscript(
        params,
        transcriptPath,
        admitted.identity.sessionKey,
        heldByQueue,
        found,
        admitted.includeRawErrorInRestartText,
      );
    },
    { allowWhileDraining: true },
  );
}
