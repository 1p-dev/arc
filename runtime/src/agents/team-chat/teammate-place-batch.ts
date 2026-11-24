import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { revokeHarnessSessionCredential } from "../../mcp-server/harness-session/credential.js";
import {
  newArcPlaceId,
  writeArcPlaceRecord,
  type ArcPlaceRecord,
  type ArcPlaceRecordEntry,
} from "../../sessions/arc-place-log.js";
import { isSessionRunQueued } from "../pi-embedded-runner/queued-runs.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import { isSubagentSessionRunActive, purgeSubagentRunsForSession } from "../subagent-registry.js";
import { tellMovedSession } from "./teammate-move.js";
import { fileInChatFolder } from "./teammate-place-folder.js";

const log = createSubsystemLogger("agents/team-chat");

/**
 * What a place batch and its undo share (`teammate-place.ts`): the answer's
 * shape, the running check, what follows a detach, and the batch's record and
 * folder filing.
 */

/** The most sessions one call places: a batch is decided and written one by one in the move queue. */
export const MAX_PLACE_BATCH = 200;

export type PlaceItemResult = {
  sessionKey: string;
  status: string;
  error?: string;
  /** The sessions below it that came with it. */
  below?: number;
  from?: { manager: string | null; division: string | null };
  to?: { manager: string | null; division: string | null };
};

export type TeammatePlaceResult =
  | {
      status: "placed" | "dry_run";
      mode: "detach" | "attach" | "undo";
      /** The id to undo the batch with; none when nothing was placed, or on a dry run. */
      placeId?: string;
      placed: number;
      refused: number;
      results: PlaceItemResult[];
      chatFolder?: { folder: string; filed: number } | { folder: string; error: string };
      undoes?: string;
    }
  | { status: string; error: string };

/** Does a session run now: a turn going or queued, a spawned run, or a coding harness's turn. */
export async function runningCheck(): Promise<(sessionKey: string) => boolean> {
  const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
  const acp = getAcpSessionManager();
  return (sessionKey) => {
    const sessionId = loadSessionEntry(sessionKey).entry?.sessionId;
    return (
      Boolean(sessionId && isEmbeddedPiRunActive(sessionId)) ||
      isSessionRunQueued({ sessionKey, ...(sessionId ? { sessionId } : {}) }) ||
      isSubagentSessionRunActive(sessionKey) ||
      acp.hasActiveTurn(sessionKey)
    );
  };
}

/**
 * What follows a detach outside the session store: its old manager's runs no
 * longer reach it (the registry's rows for it go, as a deleted chat's do), a
 * coding harness's credential, which spoke for the old manager, is revoked (its
 * next turn connects as any chat's does), and it is told once.
 */
export function followArcDetach(sessionKey: string, idempotencyKey: string): void {
  try {
    purgeSubagentRunsForSession(sessionKey);
  } catch (error) {
    log.warn("a detached session's old runs were not cleared", {
      evt: "arc-detach-runs-not-cleared",
      session: sessionKey,
      error: formatErrorMessage(error),
    });
  }
  revokeHarnessSessionCredential(sessionKey);
  tellMovedSession({
    sessionKey,
    text:
      "You were detached: you are now a top-level chat and report to nobody. " +
      "The sessions below you are still yours. Your task, pins and todos are as they were.",
    idempotencyKey: `arc-detached:${idempotencyKey}`,
  });
}

/** Record the batch and file it into its folder; the answer the tool gives. */
export async function finishBatch(params: {
  mode: "detach" | "attach" | "undo";
  recordMode?: "detach" | "attach";
  callerKey: string;
  dryRun: boolean;
  results: PlaceItemResult[];
  entries: ArcPlaceRecordEntry[];
  chatFolder?: string;
  undoes?: string;
}): Promise<TeammatePlaceResult> {
  const { results, entries } = params;
  const placedKeys = entries.map((entry) => entry.sessionKey);
  const refused = results.filter(
    (result) =>
      !["detached", "attached", "would_detach", "would_attach", "already_top", "comes_with"].includes(result.status),
  ).length;
  const answer: Extract<TeammatePlaceResult, { status: "placed" | "dry_run" }> = {
    status: params.dryRun ? "dry_run" : "placed",
    mode: params.mode,
    placed: placedKeys.length,
    refused,
    results,
    ...(params.undoes ? { undoes: params.undoes } : {}),
  };
  if (params.dryRun || placedKeys.length === 0) {
    if (params.chatFolder) {
      answer.chatFolder = { folder: params.chatFolder, filed: 0 };
    }
    return answer;
  }
  const record: ArcPlaceRecord = {
    placeId: newArcPlaceId(),
    mode: params.recordMode ?? (params.mode === "attach" ? "attach" : "detach"),
    by: params.callerKey,
    at: new Date().toISOString(),
    entries,
    ...(params.undoes ? { undoes: params.undoes } : {}),
    ...(params.chatFolder ? { chatFolder: params.chatFolder } : {}),
  };
  await writeArcPlaceRecord(record);
  answer.placeId = record.placeId;
  if (params.chatFolder) {
    answer.chatFolder = fileInChatFolder({
      callerKey: params.callerKey,
      sessionKeys: placedKeys,
      folder: params.chatFolder,
    });
  }
  return answer;
}
