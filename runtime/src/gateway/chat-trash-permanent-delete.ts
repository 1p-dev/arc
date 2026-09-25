import type { ChatRecord } from "../chat-catalog/types.js";
import type { TrashItem } from "../trash/types.js";
import { dropIndex } from "./chat-history-index.js";
import {
  dropCapturedChatTrashHistoryIndexes,
  verifyCapturedChatTrashGenerationsAbsent,
  verifyChatTrashProofIdentity,
  type ChatTrashParentProof,
  type ChatTrashProofSnapshotV1,
  type ChatTrashRuntimeIdentity,
} from "./chat-trash-proof.js";
import { purgeSessionTranscriptsForSession } from "./session-reset-service.js";

export type PermanentChatDeleteOutcome = "deleted" | "already_absent" | "unverified";

export type PermanentChatDeletePlan = Readonly<{
  mode: "trash" | "legacy";
  sessionKey: string;
  currentSessionId: string;
  generationIds: readonly string[];
  agentId: string;
  parent: ChatTrashParentProof | null;
  runtimeState: "present" | "already_absent" | "different_generation";
  preserveCurrentGeneration: boolean;
  snapshot: ChatTrashProofSnapshotV1 | null;
}>;

export type PermanentChatDeletePlanError = Readonly<{
  ok: false;
  code:
    | "trash_item_missing"
    | "trash_lineage_unverified"
    | "trash_parent_mismatch"
    | "trash_identity_mismatch"
    | "catalogue_session_id_mismatch"
    | "catalogue_agent_id_mismatch"
    | "runtime_session_id_mismatch";
  message: string;
  expected?: string;
  actual?: string;
}>;

export type PermanentChatDeletePlanResult =
  | Readonly<{ ok: true; plan: PermanentChatDeletePlan }>
  | PermanentChatDeletePlanError;

type RuntimeIdentity = ChatTrashRuntimeIdentity | null;

export type ChatTrashChildAbsenceResult = Readonly<{
  ok: boolean;
  unverifiedKeys: readonly string[];
}>;

/** Child markers remain until the final atomic Trash purge; their files must not. */
export function verifyChatTrashChildProofsAbsent(children: readonly TrashItem[]): ChatTrashChildAbsenceResult {
  const unverifiedKeys = children
    .filter((child) => !verifyCapturedChatTrashGenerationsAbsent(child.snapshot).completeHistoryAbsent)
    .map((child) => child.entityKey);
  return { ok: unverifiedKeys.length === 0, unverifiedKeys };
}

/**
 * A catalogue row carries no generation until a turn binds one: every chat is
 * inserted blank (`recordExternalUserActivity`) and filled in later by
 * `bindChatSessionIdentity`. A chat whose first turn never got that far keeps
 * the blank, and blank is not a rival chat -- there is nothing at this key to
 * protect, so a permanent delete of the captured generation is safe. Reading it
 * as "the generation changed" refused the delete outright and printed the blank
 * as a dangling value (#550).
 */
function boundGeneration(catalogue: Pick<ChatRecord, "sessionKey" | "sessionId" | "agentId"> | null): string | null {
  const sessionId = catalogue?.sessionId?.trim();
  return sessionId ? sessionId : null;
}

function mismatch(params: {
  code: PermanentChatDeletePlanError["code"];
  subject: string;
  expected: string;
  actual: string;
}): PermanentChatDeletePlanError {
  return {
    ok: false,
    code: params.code,
    message:
      `${params.subject} changed from ${params.expected} to ${params.actual || "(none)"}; ` +
      "permanent deletion was refused. A newer chat now holds this key, and deleting the trashed " +
      'version could take it with it. Delete the newer chat itself, or use "Force delete broken ' +
      'chats" in Trash to remove only the trashed version.',
    expected: params.expected,
    actual: params.actual,
  };
}

function planParent(params: { runtime: RuntimeIdentity; requestedParentKey?: string }): ChatTrashParentProof | null {
  if (params.runtime?.parent) {
    return params.runtime.parent;
  }
  const requestedParentKey = params.requestedParentKey?.trim();
  return requestedParentKey ? { key: requestedParentKey, relation: "parentSessionKey" } : null;
}

/**
 * Bind a destructive request to the immutable Trash generation and both mutable
 * identity stores. No filesystem or database state is changed here.
 */
export function preparePermanentChatDelete(params: {
  requestedSessionKey: string;
  requestedSessionId: string;
  targetAgentId: string;
  requestedParentKey?: string;
  runtime: RuntimeIdentity;
  catalogue: Pick<ChatRecord, "sessionKey" | "sessionId" | "agentId"> | null;
  trash: TrashItem | null;
  requireTrashItem: boolean;
  /**
   * Delete only the immutable Trash generation when the mutable runtime or
   * catalogue has moved on. The current generation is never selected as a
   * replacement target.
   */
  forceTrashGeneration?: boolean;
}): PermanentChatDeletePlanResult {
  const requestedSessionKey = params.requestedSessionKey.trim();
  const requestedSessionId = params.requestedSessionId.trim();
  const requestedParentKey = params.requestedParentKey?.trim() || undefined;
  const trash = params.trash;

  if (params.requireTrashItem && !trash) {
    return {
      ok: false,
      code: "trash_item_missing",
      message:
        "The chat is no longer in Trash, so permanent deletion was refused. A chat trash.move answered " +
        'alreadyAbsent for was never put in Trash: remove it with internalDeleteKind: "stale_absent" instead.',
    };
  }

  if (trash) {
    const snapshot = trash.snapshot;
    const proofGenerationIds = snapshot.generations.map((generation) => generation.sessionId);
    const proofStructureIsValid = snapshot.generations.every(
      (generation) =>
        typeof generation.sessionId === "string" &&
        generation.sessionId.length > 0 &&
        Array.isArray(generation.candidatePaths) &&
        generation.candidatePaths.every((candidate) => typeof candidate === "string") &&
        Array.isArray(generation.variants) &&
        generation.variants.every(
          (variant) => typeof variant.path === "string" && variant.header?.id === generation.sessionId,
        ),
    );
    const proofIsComplete =
      snapshot.lineageStatus === "complete" &&
      snapshot.probeErrors.length === 0 &&
      snapshot.issues.length === 0 &&
      proofStructureIsValid &&
      new Set(proofGenerationIds).size === proofGenerationIds.length &&
      proofGenerationIds.length === snapshot.generationIds.length &&
      proofGenerationIds.every((sessionId, index) => sessionId === snapshot.generationIds[index]) &&
      proofGenerationIds[0] === snapshot.currentSessionId;
    if (!proofIsComplete) {
      return {
        ok: false,
        code: "trash_lineage_unverified",
        message: `Trash transcript lineage is ${snapshot.lineageStatus} or internally inconsistent; permanent deletion cannot be verified.`,
        expected: "complete_consistent_proof",
        actual: snapshot.lineageStatus,
      };
    }
    if (requestedParentKey && requestedParentKey !== snapshot.parent?.key) {
      return mismatch({
        code: "trash_parent_mismatch",
        subject: "The Trash parent identity",
        expected: snapshot.parent?.key ?? "none",
        actual: requestedParentKey,
      });
    }
    const identity = verifyChatTrashProofIdentity({
      snapshot,
      requestedSessionKey,
      requestedSessionId,
      runtime: params.runtime,
    });
    if (!identity.ok && !params.forceTrashGeneration) {
      return mismatch({
        code: "trash_identity_mismatch",
        subject: identity.code,
        expected: identity.expected,
        actual: identity.actual,
      });
    }
    const requestedIdentity = verifyChatTrashProofIdentity({
      snapshot,
      requestedSessionKey,
      requestedSessionId,
      runtime: null,
    });
    if (!requestedIdentity.ok) {
      return mismatch({
        code: "trash_identity_mismatch",
        subject: requestedIdentity.code,
        expected: requestedIdentity.expected,
        actual: requestedIdentity.actual,
      });
    }
    if (params.runtime?.sessionKey !== undefined && params.runtime.sessionKey !== snapshot.sessionKey) {
      return mismatch({
        code: "trash_identity_mismatch",
        subject: "runtime_session_key_mismatch",
        expected: snapshot.sessionKey,
        actual: params.runtime.sessionKey,
      });
    }
    if (params.runtime?.agentId !== undefined && params.runtime.agentId !== snapshot.agentId) {
      return mismatch({
        code: "trash_identity_mismatch",
        subject: "runtime_agent_id_mismatch",
        expected: snapshot.agentId,
        actual: params.runtime.agentId,
      });
    }
    if (params.targetAgentId !== snapshot.agentId) {
      return mismatch({
        code: "trash_identity_mismatch",
        subject: "The resolved agent identity",
        expected: snapshot.agentId,
        actual: params.targetAgentId,
      });
    }
    const boundCatalogueGeneration = boundGeneration(params.catalogue);
    if (
      boundCatalogueGeneration &&
      boundCatalogueGeneration !== snapshot.currentSessionId &&
      !params.forceTrashGeneration
    ) {
      return mismatch({
        code: "catalogue_session_id_mismatch",
        subject: "The current chat catalogue generation",
        expected: snapshot.currentSessionId,
        actual: boundCatalogueGeneration,
      });
    }
    if (params.catalogue && params.catalogue.agentId !== snapshot.agentId) {
      return mismatch({
        code: "catalogue_agent_id_mismatch",
        subject: "The current chat catalogue agent",
        expected: snapshot.agentId,
        actual: params.catalogue.agentId,
      });
    }
    return {
      ok: true,
      plan: {
        mode: "trash",
        sessionKey: snapshot.sessionKey,
        currentSessionId: snapshot.currentSessionId,
        generationIds: snapshot.generationIds,
        agentId: snapshot.agentId,
        parent: snapshot.parent,
        runtimeState: params.runtime
          ? params.runtime.sessionId === snapshot.currentSessionId
            ? "present"
            : "different_generation"
          : "already_absent",
        preserveCurrentGeneration:
          (params.runtime?.sessionId !== undefined && params.runtime.sessionId !== snapshot.currentSessionId) ||
          (boundCatalogueGeneration !== null && boundCatalogueGeneration !== snapshot.currentSessionId),
        snapshot,
      },
    };
  }

  if (params.runtime && params.runtime.sessionId !== requestedSessionId) {
    return mismatch({
      code: "runtime_session_id_mismatch",
      subject: "The live session generation",
      expected: requestedSessionId,
      actual: params.runtime.sessionId,
    });
  }
  const boundLegacyGeneration = boundGeneration(params.catalogue);
  if (boundLegacyGeneration && boundLegacyGeneration !== requestedSessionId) {
    return mismatch({
      code: "catalogue_session_id_mismatch",
      subject: "The current chat catalogue generation",
      expected: requestedSessionId,
      actual: boundLegacyGeneration,
    });
  }
  if (params.catalogue && params.catalogue.agentId !== params.targetAgentId) {
    return mismatch({
      code: "catalogue_agent_id_mismatch",
      subject: "The current chat catalogue agent",
      expected: params.targetAgentId,
      actual: params.catalogue.agentId,
    });
  }
  return {
    ok: true,
    plan: {
      mode: "legacy",
      sessionKey: requestedSessionKey,
      currentSessionId: requestedSessionId,
      generationIds: [requestedSessionId],
      agentId: params.targetAgentId,
      parent: planParent(params),
      runtimeState: params.runtime ? "present" : "already_absent",
      preserveCurrentGeneration: false,
      snapshot: null,
    },
  };
}

export type PermanentChatTranscriptPurgeResult =
  | Readonly<{
      ok: true;
      purged: readonly string[];
      purgedGenerationIds: readonly string[];
      historyIndexesDropped: readonly string[];
    }>
  | Readonly<{
      ok: false;
      code: "transcript_purge_failed" | "transcript_absence_unverified" | "history_index_purge_failed";
      message: string;
      purged: readonly string[];
      purgedGenerationIds: readonly string[];
      remainingPaths?: readonly string[];
      probeErrors?: readonly { path: string; code: string | null; message: string }[];
    }>;

type PermanentChatTranscriptPurgeDependencies = Readonly<{
  purgeGeneration?: typeof purgeSessionTranscriptsForSession;
  dropHistoryIndex?: (sessionId: string) => void;
}>;

/** Permanently remove every generation represented by a verified delete plan. */
export function purgePermanentChatDeleteTranscripts(params: {
  plan: PermanentChatDeletePlan;
  storePath: string;
  sessionFile?: string;
  dependencies?: PermanentChatTranscriptPurgeDependencies;
}): PermanentChatTranscriptPurgeResult {
  const purgeGeneration = params.dependencies?.purgeGeneration ?? purgeSessionTranscriptsForSession;
  const purged = new Set<string>();
  const purgedGenerationIds: string[] = [];

  try {
    if (params.plan.snapshot) {
      for (const generation of params.plan.snapshot.generations) {
        const candidateSessionFiles = new Set<string | undefined>(
          generation.candidatePaths.filter((candidate) =>
            generation.variants.some(
              (variant) =>
                variant.path === candidate ||
                variant.path.startsWith(`${candidate}.deleted.`) ||
                variant.path.startsWith(`${candidate}.reset.`),
            ),
          ),
        );
        if (candidateSessionFiles.size === 0) {
          candidateSessionFiles.add(undefined);
        }
        for (const sessionFile of candidateSessionFiles) {
          for (const filePath of purgeGeneration({
            sessionId: generation.sessionId,
            storePath: params.storePath,
            sessionFile,
            agentId: params.plan.agentId,
          })) {
            purged.add(filePath);
          }
        }
        purgedGenerationIds.push(generation.sessionId);
      }
    } else {
      for (const filePath of purgeGeneration({
        sessionId: params.plan.currentSessionId,
        storePath: params.storePath,
        sessionFile: params.sessionFile,
        agentId: params.plan.agentId,
      })) {
        purged.add(filePath);
      }
      purgedGenerationIds.push(params.plan.currentSessionId);
    }
  } catch (error) {
    return {
      ok: false,
      code: "transcript_purge_failed",
      message: error instanceof Error ? error.message : String(error),
      purged: [...purged],
      purgedGenerationIds,
    };
  }

  if (params.plan.snapshot) {
    const absence = verifyCapturedChatTrashGenerationsAbsent(params.plan.snapshot);
    if (!absence.completeHistoryAbsent) {
      return {
        ok: false,
        code: "transcript_absence_unverified",
        message:
          absence.probeErrors.length > 0
            ? `Transcript absence could not be verified after ${absence.probeErrors.length} filesystem probe error(s).`
            : `Transcript purge left ${absence.remainingPaths.length} captured file(s).`,
        purged: [...purged],
        purgedGenerationIds,
        remainingPaths: absence.remainingPaths,
        probeErrors: absence.probeErrors,
      };
    }
    const dropped = dropCapturedChatTrashHistoryIndexes(
      params.plan.snapshot,
      params.dependencies?.dropHistoryIndex ?? dropIndex,
    );
    if (!dropped.ok) {
      return {
        ok: false,
        code: "history_index_purge_failed",
        message: `Paging-index cleanup failed for ${dropped.failures.length} captured generation(s).`,
        purged: [...purged],
        purgedGenerationIds,
      };
    }
    return {
      ok: true,
      purged: [...purged],
      purgedGenerationIds,
      historyIndexesDropped: dropped.droppedSessionIds,
    };
  }

  try {
    (params.dependencies?.dropHistoryIndex ?? dropIndex)(params.plan.currentSessionId);
  } catch (error) {
    return {
      ok: false,
      code: "history_index_purge_failed",
      message: error instanceof Error ? error.message : String(error),
      purged: [...purged],
      purgedGenerationIds,
    };
  }
  return {
    ok: true,
    purged: [...purged],
    purgedGenerationIds,
    historyIndexesDropped: [params.plan.currentSessionId],
  };
}
