/**
 * Session-recovery tools (old tracker #74).
 *
 * !!! TEMPORARY (TEMPORARY-#74-RECOVERY-TOOLS) !!!
 *
 * These three tools (oc_sessions_repoint, oc_sessions_reload,
 * oc_sessions_cache_status) exist for one reason: the v0.2.15 update flow
 * needs the LLM to call the new runtime RPCs sessions.repoint, sessions.reload,
 * and sessions.cache_status, and the bundled Player One `runtime` tool's
 * GATEWAY_ACTIONS enum (in player-one/src/agents/tools/gateway-tool.ts) is a
 * fixed allowlist that doesn't include them. Driving the same RPCs from
 * a node script via the loopback WebSocket proved unreliable (connection
 * races, auth-challenge edge cases on a freshly-restarted runtime), so we
 * register them as proper plugin tools that share the well-tested
 * LoopbackGatewayClient.
 *
 * When to remove these tools:
 * - Once the v0.2.15 self-clean has propagated across all tenant installs
 *   AND the heal-chat-history skill is the only remaining caller, AND
 *   either:
 *     (a) we extend GATEWAY_ACTIONS in the g1 fork to include sessions.*
 *         mutators (cleanest long-term path), or
 *     (b) we add a `sessions.recovery.*` namespace on the plugin's own RPC
 *         surface and update the skill to call that instead.
 * - Either way, grep for `TEMPORARY-#74-RECOVERY-TOOLS` to find the three
 *   removal sites: this file, the register lines in plugin/index.ts, and
 *   the `export` markers in runtime/src/gateway/loopback/client.ts.
 *
 * Authentication: the plugin process is given PLAYER_ONE_GATEWAY_TOKEN at
 * boot. Using the same loopback pattern as the shared client keeps
 * the auth path identical and avoids reinventing the device-key dance.
 */

import fs from "node:fs";
import { isSamePath } from "../../../canon/paths.js";
import { sessionIndexGetProjectId } from "../../../chat-catalog/session-index.js";
import { getChat } from "../../../chat-catalog/store.js";
import { createChatUsageResetPatch } from "../../../chat-catalog/types.js";
import { loadConfig } from "../../../config/config.js";
import {
  createConservativeSessionTokenUsage,
  resetSessionConversationAccounting,
  resolveSessionProjectedInputTokens,
  resolveSessionTranscriptPath,
  resolveStorePath,
  SAFE_SESSION_ID_RE,
  type SessionEntry,
  SessionStore,
} from "../../../config/sessions.js";
import { dropIndexBestEffort } from "../../../gateway/chat-history-index.js";
import { forgetSessionStickyAccounts } from "../../../gateway/harness-pool/session-pin.js";
import { withLoopbackGateway, type LoopbackGatewayClient } from "../../../gateway/loopback/client.js";
import {
  ENGRAM_SESSION_READ_ONLY_ERROR,
  isReservedEngramSession,
} from "../../../gateway/server-methods/reserved-engram-session.js";
import { addChildBacklink, removeChildBacklink } from "../../../gateway/session-child-backlinks.js";
import { clearSessionTranscriptKeyCache } from "../../../gateway/session-transcript-key.js";
import {
  readFirstUserMessageFromTranscript,
  readLastMessagePreviewFromTranscript,
} from "../../../gateway/session-utils.fs.js";
import {
  classifySessionKey,
  deriveSessionTitle,
  resolveGatewaySessionStoreTarget,
  resolveSessionTranscriptCandidates,
} from "../../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { DEFAULT_PROJECT_ID } from "../../../projects/types.js";
import {
  isAcpSessionKey,
  isValidAgentId,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../../routing/session-key.js";
import { emitSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import { leadKeyOf } from "../../../sessions/session-lineage.js";
import { adoptChatSession, type RestoreChatLineage } from "../../../sessions/session-restore.js";
import { readSessionTarget } from "../../../sessions/session-target.js";
import { isTypedSystemEntry } from "../../../sessions/system-entry-reader.js";
import { openTranscriptSync } from "../../../sessions/transcript-file.js";
import { readTranscript } from "../../../sessions/transcript-read.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { getTrashItem } from "../../../trash/store.js";
import { resolveDefaultAgentId } from "../../agent-scope.js";

const recoveryLog = createSubsystemLogger("sessions/recovery");
import { isAuthorizedSessionAgent } from "../../session-agent-authority.js";
import { runDeleteOp, runRestoreFromTrashOp, sessionDeleteMode, type SessionDeleteMode } from "./trash-ops.js";
import { trashTurnRefusal, type TrashTurnContext } from "./trash-turn-gate.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

interface SessionsCacheStatusPayload {
  ok?: boolean;
  cache?: {
    size: number;
    maxSize: number;
    hits: number;
    misses: number;
    evictions: number;
    hitRate: number | null;
  };
}

interface SessionsRepointPayload {
  ok?: boolean;
  path?: string;
  key?: string;
  previousSessionId?: string;
  sessionId?: string;
  linksVerified?: boolean;
  entry?: Record<string, unknown>;
}

interface AdoptedSessionResult {
  key: string;
  sessionId: string;
  created: boolean;
  previousSessionId?: string;
  linksVerified: boolean;
  messageCount: number;
  title?: string;
  kind?: string;
}

interface SessionsReloadPayload {
  ok?: boolean;
  clearedAt?: number;
  cache?: SessionsCacheStatusPayload["cache"];
}

/** Loopback rationale + lifecycle live in runtime/src/gateway/loopback/client.ts. */
const withGateway = <T>(fn: (client: LoopbackGatewayClient) => Promise<T>): Promise<T> => withLoopbackGateway(fn);

function unavailableError(message: string): Error & { code: "UNAVAILABLE" } {
  const error = new Error(`UNAVAILABLE: ${message}`) as Error & { code: "UNAVAILABLE" };
  error.code = "UNAVAILABLE";
  return error;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readTranscriptHeaderInfo(transcriptPath: string | undefined): {
  playerOneSessionVersion?: number;
  parentSession?: string;
} {
  if (!transcriptPath) {
    return {};
  }
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const buffer = Buffer.alloc(16 * 1024);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf-8", 0, bytesRead);
    const line = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length).trim();
    if (!line) {
      return {};
    }
    const header = JSON.parse(line) as Record<string, unknown>;
    if (header.type !== "session") {
      return {};
    }
    const version = header.playerOneSessionVersion;
    const playerOneSessionVersion =
      typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined;
    const parentRaw = typeof header.parentSession === "string" ? header.parentSession.trim() : undefined;
    // Forked pi transcripts may put a file path in header.parentSession; only
    // treat it as a parent chat link when it is a valid agent session key.
    const parentSession = parentRaw && parseAgentSessionKey(parentRaw) ? parentRaw : undefined;
    return { playerOneSessionVersion, parentSession };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Adopt an already-on-disk transcript through the sanctioned session-restore
 * seam (`runtime/src/sessions/session-restore.ts`), keeping what adopt owns
 * beyond the seam: refusing a generation conflict, maintaining parent
 * backlinks, clearing the in-process binding cache, and emitting
 * `sessions.changed` without routing through the loopback gateway.
 */
async function adoptSession(params: {
  key: string;
  sessionId: string;
  skipExistenceCheck?: boolean;
  transcriptPath?: string;
  spawnedBy?: string;
  parentSessionKey?: string;
}): Promise<AdoptedSessionResult> {
  const key = params.key.trim();
  const sessionId = params.sessionId.trim();
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid_session_id: sessionId must be a session id (the JSONL filename), not '${sessionId}'.`);
  }

  const cfg = loadConfig();
  if (isReservedEngramSession({ sessionKey: key, config: cfg })) {
    throw new Error(ENGRAM_SESSION_READ_ONLY_ERROR);
  }

  const target = resolveGatewaySessionStoreTarget({ cfg, key });
  const canonicalKey = target.canonicalKey;
  const storePath = target.storePath;

  const existingByKey = SessionStore.getMany(storePath, target.storeKeys);
  for (const [storeKey, candidate] of existingByKey) {
    if (candidate.sessionId && candidate.sessionId !== sessionId) {
      throw new Error(
        `entry_exists_with_different_sessionId: ${storeKey} -> ${candidate.sessionId} (refusing adopt to ${sessionId})`,
      );
    }
  }
  const existingEntry = existingByKey.get(canonicalKey) ?? existingByKey.values().next().value;

  const parsedRaw = parseAgentSessionKey(key);
  if ((key.toLowerCase().startsWith("agent:") && !parsedRaw) || (parsedRaw && !isValidAgentId(parsedRaw.agentId))) {
    throw new Error("sessions.repoint invalid session agent id");
  }
  const parsedCanonical = parseAgentSessionKey(canonicalKey);
  const agentId = normalizeAgentId(parsedCanonical?.agentId ?? resolveDefaultAgentId(cfg));
  if (isAcpSessionKey(canonicalKey)) {
    if (!isAuthorizedSessionAgent({ cfg, sessionKey: key, entry: existingEntry })) {
      throw new Error("sessions.repoint unavailable ACP session");
    }
  } else if (!isAuthorizedSessionAgent({ cfg, sessionKey: key, entry: existingEntry })) {
    throw new Error(`sessions.repoint unknown agent id "${agentId}"`);
  }

  const explicitPath = params.transcriptPath?.trim();
  const canonicalCandidates = resolveSessionTranscriptCandidates(sessionId, storePath, undefined, agentId);
  const acceptedExplicitPath =
    explicitPath && canonicalCandidates.some((candidate) => isSamePath(candidate, explicitPath))
      ? explicitPath
      : undefined;
  const candidates = explicitPath
    ? acceptedExplicitPath
      ? [acceptedExplicitPath, ...canonicalCandidates]
      : []
    : canonicalCandidates;
  const existingTranscriptPath = candidates.find(isRegularFile);
  if (!params.skipExistenceCheck && !existingTranscriptPath) {
    throw new Error(`target JSONL not found for sessionId=${sessionId} (pass skipExistenceCheck=true to override)`);
  }
  const effectiveTranscriptPath =
    existingTranscriptPath ??
    acceptedExplicitPath ??
    canonicalCandidates[0] ??
    resolveSessionTranscriptPath(sessionId, agentId);

  const headerInfo = readTranscriptHeaderInfo(existingTranscriptPath);
  let targetTranscriptBytes = Number.MAX_SAFE_INTEGER;
  if (existingTranscriptPath) {
    try {
      targetTranscriptBytes = fs.statSync(existingTranscriptPath).size;
    } catch {
      // Keep the admission bound closed until a turn measures the file.
    }
  }

  const transcript = existingTranscriptPath
    ? await readTranscript(existingTranscriptPath, {
        messagesOnly: true,
        // Count every matching line without buffering message bodies in RAM.
        limit: 0,
      })
    : { entries: [], total: 0, fileBytes: 0 };
  const firstUserMessage = existingTranscriptPath
    ? readFirstUserMessageFromTranscript(sessionId, storePath, existingTranscriptPath, agentId)
    : null;
  const lastMessagePreview = existingTranscriptPath
    ? readLastMessagePreviewFromTranscript(sessionId, storePath, existingTranscriptPath, agentId)
    : null;

  const explicitSpawnedBy = params.spawnedBy?.trim() || undefined;
  const explicitParentSessionKey = params.parentSessionKey?.trim() || undefined;
  let lineage: RestoreChatLineage | undefined;
  if (explicitSpawnedBy) {
    lineage = {
      spawnedBy: explicitSpawnedBy,
      reportsTo: explicitSpawnedBy,
      ...(existingEntry?.childSessionKeys ? { childSessionKeys: existingEntry.childSessionKeys } : {}),
    };
  } else if (explicitParentSessionKey) {
    lineage = {
      parentSessionKey: explicitParentSessionKey,
      reportsTo: explicitParentSessionKey,
      ...(existingEntry?.childSessionKeys ? { childSessionKeys: existingEntry.childSessionKeys } : {}),
    };
  } else if (!existingEntry && headerInfo.parentSession && headerInfo.parentSession !== canonicalKey) {
    lineage = {
      parentSessionKey: headerInfo.parentSession,
      reportsTo: headerInfo.parentSession,
    };
  }

  const sourceTranscriptPath = existingEntry
    ? resolveSessionTranscriptCandidates(existingEntry.sessionId, storePath, existingEntry.sessionFile, agentId).find(
        isRegularFile,
      )
    : undefined;
  const transcriptIdentityChanged =
    existingEntry !== undefined &&
    (sourceTranscriptPath === undefined || !isSamePath(sourceTranscriptPath, effectiveTranscriptPath));
  const conversationChanged = !existingEntry || existingEntry.sessionId !== sessionId || transcriptIdentityChanged;

  const buildNextEntry = (lockedExisting: SessionEntry | undefined, now: number): SessionEntry => {
    const base = lockedExisting ?? existingEntry;
    const lockedChanged = !base || base.sessionId !== sessionId || transcriptIdentityChanged;
    if (base?.sessionTarget !== undefined) {
      const targetState = readSessionTarget({ sessionKey: canonicalKey, entry: base });
      if (targetState.status === "invalid") {
        recoveryLog.warn(`evt=session_repoint_target_invalid session=${canonicalKey} error=${targetState.error}`);
        throw new Error("This chat's recorded run place can't be read; open a new chat.");
      }
      if (lockedChanged && targetState.status === "valid" && targetState.target.kind === "harness") {
        throw new Error(
          "sessions.repoint cannot repoint a harness-bound session to a different transcript; adopt the transcript under a new session key instead.",
        );
      }
    }
    const transcriptUsage = !lockedChanged
      ? {}
      : createConservativeSessionTokenUsage(base ?? {}, targetTranscriptBytes);
    const next: SessionEntry = {
      ...(lockedChanged ? resetSessionConversationAccounting(base ?? {}) : base),
      ...transcriptUsage,
      sessionId,
      updatedAt: now,
    };
    if (headerInfo.playerOneSessionVersion !== undefined) {
      next.playerOneSessionVersion = headerInfo.playerOneSessionVersion;
    } else {
      delete next.playerOneSessionVersion;
    }
    delete next.sessionFile;
    if (lockedChanged) {
      delete next.contextTokens;
    }
    return next;
  };

  const previewEntry = buildNextEntry(existingEntry, Date.now());
  const projectedTokens = resolveSessionProjectedInputTokens(previewEntry); // secret-scan-ok -- numeric token projection
  const existingChat = getChat(canonicalKey);
  const kind = classifySessionKey(canonicalKey, existingEntry);
  const label = existingEntry?.label?.trim() || undefined;
  const existingTitle = existingEntry?.title?.trim() || undefined;
  const derivedTitle = deriveSessionTitle(previewEntry, firstUserMessage);
  const title = label ?? existingTitle ?? derivedTitle;
  const titleSource = label
    ? ("user" as const)
    : existingTitle
      ? (existingEntry?.titleSource ?? undefined)
      : title
        ? ("derived" as const)
        : undefined;
  const projectId = sessionIndexGetProjectId(canonicalKey) || DEFAULT_PROJECT_ID;

  const adopted = await adoptChatSession({
    agentId,
    sessionKey: canonicalKey,
    sessionId,
    transcriptPath: effectiveTranscriptPath,
    skipExistenceCheck: params.skipExistenceCheck,
    storePath,
    projectId,
    buildRuntimeEntry: buildNextEntry,
    ...(lineage ? { lineage } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(titleSource ? { titleSource } : {}),
    messageCount: transcript.total,
    catalogue: {
      ...(existingChat
        ? {
            createdAt: existingChat.createdAt,
            isPinned: existingChat.isPinned,
            pinLabel: existingChat.pinLabel,
            isArchived: existingChat.isArchived,
          }
        : {}),
      kind,
      model: existingEntry?.model ?? existingChat?.model ?? null,
      firstText: derivedTitle ?? existingChat?.firstText ?? null,
      lastText: lastMessagePreview ?? existingChat?.lastText ?? null,
      messageCount: transcript.total,
      usageSchemaVersion: headerInfo.playerOneSessionVersion ?? 0,
      ...(conversationChanged ? createChatUsageResetPatch() : {}),
      lastTurnPromptTokens: projectedTokens, // secret-scan-ok -- numeric token projection
      contextProjectionSource: null,
    },
  });

  // Prune any legacy non-canonical key spellings now that the canonical row is persisted.
  const legacyKeys = target.storeKeys.filter((storeKey) => storeKey !== canonicalKey && existingByKey.has(storeKey));
  if (legacyKeys.length > 0) {
    await SessionStore.delete(storePath, legacyKeys);
  }

  // Drop the in-process binding cache so the next transcript lookup re-derives.
  clearSessionTranscriptKeyCache();
  if (conversationChanged && adopted.previousSessionId) {
    dropIndexBestEffort(adopted.previousSessionId);
  }
  if (adopted.created || conversationChanged) {
    forgetSessionStickyAccounts(canonicalKey);
  }

  // Maintain two-sided parent backlinks (`childSessionKeys`) beyond the seam.
  const restoredParentKey = leadKeyOf(adopted.entry) ?? undefined;
  if (adopted.previousParentKey && adopted.previousParentKey !== restoredParentKey) {
    const removed = await removeChildBacklink({
      parentKey: adopted.previousParentKey,
      childKeys: [key, canonicalKey],
    });
    if (!removed) {
      await adopted.undo();
      throw unavailableError("The previous parent chat link could not be removed.");
    }
  }
  let linksVerified = true;
  if (restoredParentKey) {
    linksVerified = await addChildBacklink({
      parentKey: restoredParentKey,
      childKey: canonicalKey,
    });
    if (!linksVerified) {
      await adopted.undo();
      throw unavailableError("The parent chat link could not be restored or verified.");
    }
  }

  // Broadcast `sessions.changed` through the in-process session lifecycle bus.
  emitSessionLifecycleEvent({
    sessionKey: canonicalKey,
    reason: adopted.created ? "adopt" : "repoint",
    ...(restoredParentKey ? { parentSessionKey: restoredParentKey } : {}),
    ...(adopted.entry.label ? { label: adopted.entry.label } : {}),
    ...(adopted.entry.displayName ? { displayName: adopted.entry.displayName } : {}),
  });

  return {
    key: canonicalKey,
    sessionId: adopted.sessionId,
    created: adopted.created,
    previousSessionId: adopted.previousSessionId,
    linksVerified,
    messageCount: transcript.total,
    title,
    kind,
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_repoint -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsRepointTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_repoint",
    ownerOnly: true,
    label: "Repoint Session",
    description:
      "Atomically repoint a chat session at a different (or the same) transcript file. Drops the redundant `sessionFile` field if set, clears the in-process binding cache, and broadcasts `sessions.changed` so the UI re-renders. Use to clean up legacy `sessionFile` drift (same sessionId is intentional and idempotent), or to restore a session after manually renaming an archive into place. The gateway refuses if the target JSONL is not on disk; pass `skipExistenceCheck: true` only when the rename literally just happened and the file system may race.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to repoint (e.g. 'agent:main:cron:abc-...').",
        },
        sessionId: {
          type: "string",
          description:
            "The target JSONL filename UUID (without the .jsonl extension). Pass the same value the entry already has to drop a stale sessionFile field as a side effect.",
        },
        skipExistenceCheck: {
          type: "boolean",
          description:
            "Skip the on-disk existence check for the target JSONL. Use only when an archive was just renamed and the FS may race the call.",
        },
      },
      required: ["key", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const skipExistenceCheck = params.skipExistenceCheck === true;
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to repoint).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the target JSONL filename UUID).");
      }
      try {
        const payload = await withGateway((c) =>
          c.request<SessionsRepointPayload>("sessions.repoint", {
            key,
            sessionId,
            ...(skipExistenceCheck ? { skipExistenceCheck: true } : {}),
          }),
        );
        return ok({
          key: payload?.key ?? key,
          previousSessionId: payload?.previousSessionId,
          sessionId: payload?.sessionId ?? sessionId,
          sessionFileDropped: payload?.entry
            ? (payload.entry as { sessionFile?: unknown }).sessionFile === undefined
            : undefined,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_reload -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsReloadTool() {
  return {
    name: "oc_sessions_reload",
    label: "Reload Session Cache",
    description:
      "Clear the in-process binding cache that maps transcript paths to session keys. Use after a manual edit to the session store or when a chat appears to be reading the wrong transcript file. SIGUSR1 does not clear this cache; this tool is what does. Returns the post-clear cache shape so you can confirm size dropped to zero.",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) => c.request<SessionsReloadPayload>("sessions.reload", {}));
        return ok({ clearedAt: payload?.clearedAt, cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_batch -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

interface BatchOp {
  do: "repoint" | "adopt" | "delete";
  key: string;
  sessionId?: string;
  skipExistenceCheck?: boolean;
  mode?: SessionDeleteMode;
}

interface BatchOpResult {
  key: string;
  do: BatchOp["do"];
  ok: boolean;
  error?: string;
  sessionId?: string;
  previousSessionId?: string;
  created?: boolean;
  /** Delete ops: true when a matching chat was trashed or permanently removed. */
  deleted?: boolean;
  /** True when authoritative probes proved the exact chat tree was already gone. */
  alreadyAbsent?: boolean;
}

const BATCH_MAX_OPS = 100;

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsBatchTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_batch",
    ownerOnly: true,
    label: "Session Recovery Batch",
    description: `Run up to ${BATCH_MAX_OPS} manually reviewed session-recovery operations on one gateway connection. Start catalogue-drift work with an oc_session_index_repair dry-run. Use typed Trash restore/delete for removed chats; never derive destructive operations from the retired divergence scanners. Each operation runs sequentially and failures do not stop the batch. Supported operations are "repoint" (swap an existing entry's sessionId), "adopt" (create an entry from an existing JSONL), and "delete" (move to Trash by default; set \`mode: "permanent"\` only for explicit irreversible deletion). A delete with a wrong or truncated key returns \`not_found\`. Use the dedicated rename and repoint flow for "restore_from_archive" operations.`,
    parameters: {
      type: "object",
      properties: {
        ops: {
          type: "array",
          maxItems: BATCH_MAX_OPS,
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ["repoint", "adopt", "delete"] },
              key: { type: "string" },
              sessionId: { type: "string" },
              skipExistenceCheck: { type: "boolean" },
              mode: {
                type: "string",
                enum: ["trash", "permanent", "force_permanent"],
                description:
                  "Delete mode. Defaults to reversible Trash. force_permanent is only for a broken typed Trash record and preserves any different current generation at the same key.",
              },
            },
            required: ["do", "key"],
          },
          description: `Manually reviewed operations, up to ${BATCH_MAX_OPS} per call. Each op needs \`do\` and \`key\`; repoint/adopt also need \`sessionId\`.`,
        },
      },
      required: ["ops"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const ops = Array.isArray(params.ops) ? (params.ops as BatchOp[]) : [];
      if (ops.length === 0) {
        return err("missing_argument", "Pass `ops` (an array of operations).");
      }
      if (ops.length > BATCH_MAX_OPS) {
        return err("too_many_ops", `Batch size cap is ${BATCH_MAX_OPS}; split into chunks (got ${ops.length}).`);
      }
      try {
        const needsGateway = ops.some((op) => op.do === "repoint" || op.do === "delete");
        const runOps = async (c?: LoopbackGatewayClient): Promise<BatchOpResult[]> => {
          const out: BatchOpResult[] = [];
          for (const op of ops) {
            const key = typeof op.key === "string" ? op.key.trim() : "";
            if (!key) {
              out.push({ key: "", do: op.do, ok: false, error: "missing key" });
              continue;
            }
            try {
              if (op.do === "adopt") {
                const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                if (!sessionId) {
                  out.push({
                    key,
                    do: op.do,
                    ok: false,
                    error: "missing sessionId",
                  });
                  continue;
                }
                const adopted = await adoptSession({
                  key,
                  sessionId,
                  skipExistenceCheck: op.skipExistenceCheck,
                });
                out.push({
                  key,
                  do: op.do,
                  ok: true,
                  sessionId: adopted.sessionId,
                  previousSessionId: adopted.previousSessionId,
                  created: adopted.created,
                });
              } else if (op.do === "repoint") {
                const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                if (!sessionId) {
                  out.push({
                    key,
                    do: op.do,
                    ok: false,
                    error: "missing sessionId",
                  });
                  continue;
                }
                if (!c) {
                  throw new Error("loopback gateway client unavailable for repoint");
                }
                const r = await c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
                  key,
                  sessionId,
                  ...(op.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
                });
                out.push({
                  key,
                  do: op.do,
                  ok: true,
                  sessionId: r?.sessionId,
                  previousSessionId: r?.previousSessionId,
                  created: r?.created === true,
                });
              } else if (op.do === "delete") {
                if (!c) {
                  throw new Error("loopback gateway client unavailable for delete");
                }
                const { storeDeleted, indexDeleted, alreadyAbsent } = await runDeleteOp(
                  c,
                  key,
                  sessionDeleteMode(op.mode),
                );
                const matched = storeDeleted || indexDeleted;
                out.push({
                  key,
                  do: "delete",
                  ok: matched,
                  deleted: matched,
                  alreadyAbsent,
                  ...(matched ? {} : { error: "not_found: no session matched this key (nothing deleted)" }),
                });
              } else {
                out.push({
                  key,
                  do: op.do,
                  ok: false,
                  error: `unsupported op: ${textFromUnknown(op.do)}`,
                });
              }
            } catch (e) {
              out.push({
                key,
                do: op.do,
                ok: false,
                error: e instanceof Error ? e.message : String(e),
              });
            }
          }
          return out;
        };
        const results = needsGateway ? await withGateway((c) => runOps(c)) : await runOps();
        const okCount = results.filter((r) => r.ok).length;
        const failedCount = results.length - okCount;
        return ok({
          totals: { ok: okCount, failed: failedCount, total: results.length },
          results,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_recover_all -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------
// Single-call wrapper around oc_sessions_batch that owns the
// chunk-and-loop work the v0.2.15 procedure used to leave to the agent.
// Reason: when a doc says "split into chunks of 100 and call this tool
// repeatedly", agents tend to rewrite the loop as an exec'd node script
// to avoid filling chat with N tool-call rows. See engram entry
// `agents-rewrite-tools-that-loop-noisily`. This tool removes the
// temptation: one call, whole `actions[]` array, one aggregated result.

interface RecoverableAction {
  do: BatchOp["do"] | "restore_from_archive";
  key: string;
  sessionId?: string;
  skipExistenceCheck?: boolean;
  mode?: SessionDeleteMode;
  reason?: string;
}

const RECOVER_ALL_HARD_CAP = 5_000;

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsRecoverAllTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_recover_all",
    ownerOnly: true,
    label: "Recover All Sessions (one call)",
    description: `Apply a manually reviewed legacy recovery action list in one call. For current catalogue drift, start with an oc_session_index_repair dry-run; for removed chats, use typed Trash restore/delete. Do not source actions from the retired divergence scanners. This tool splits work into ${BATCH_MAX_OPS}-op chunks on one gateway connection. Filters by \`phase\`: "auto" (default) handles repoint + adopt, "delete" uses reversible Trash deletion unless an action explicitly requests permanent mode, and "all" runs both. \`restore_from_archive\` actions are always skipped; use the dedicated tool for those.`,
    parameters: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          maxItems: RECOVER_ALL_HARD_CAP,
          items: {
            type: "object",
            properties: {
              do: {
                type: "string",
                enum: ["repoint", "adopt", "delete", "restore_from_archive"],
              },
              key: { type: "string" },
              sessionId: { type: "string" },
              skipExistenceCheck: { type: "boolean" },
              mode: {
                type: "string",
                enum: ["trash", "permanent", "force_permanent"],
              },
              reason: { type: "string" },
            },
            required: ["do", "key"],
          },
          description:
            "A manually reviewed legacy action list. Each entry has `do`, `key`, and (for repoint/adopt) `sessionId`; this tool selects operations by `phase`.",
        },
        phase: {
          type: "string",
          enum: ["auto", "delete", "all"],
          description:
            "Which class of ops to run. `auto` (default) = repoint + adopt only (safe reconnect work for steps 5-6 of the update procedure). `delete` = delete ops only (use after the operator answers in step 7). `all` = everything except restore_from_archive (rarely the right choice; phases exist so the delete batch is a separate, after-confirmation operation).",
        },
      },
      required: ["actions"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const actions = Array.isArray(params.actions) ? (params.actions as RecoverableAction[]) : [];
      const phaseRaw = typeof params.phase === "string" ? params.phase : "auto";
      const phase: "auto" | "delete" | "all" = phaseRaw === "delete" || phaseRaw === "all" ? phaseRaw : "auto";

      if (actions.length === 0) {
        return err("missing_argument", "Pass a manually reviewed `actions` array.");
      }
      if (actions.length > RECOVER_ALL_HARD_CAP) {
        return err(
          "too_many_actions",
          `Cap is ${RECOVER_ALL_HARD_CAP} actions per call; received ${actions.length}. Split by sessionKey prefix and call again.`,
        );
      }

      const allow = (op: RecoverableAction): boolean => {
        if (op.do === "restore_from_archive") {
          return false;
        }
        if (phase === "auto") {
          return op.do === "repoint" || op.do === "adopt";
        }
        if (phase === "delete") {
          return op.do === "delete";
        }
        return op.do === "repoint" || op.do === "adopt" || op.do === "delete";
      };

      const ops: BatchOp[] = actions.filter(allow).map((a) => ({
        do: a.do as BatchOp["do"],
        key: a.key,
        ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        ...(a.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
        ...(a.mode ? { mode: a.mode } : {}),
      }));

      const skipped = actions.length - ops.length;

      if (ops.length === 0) {
        return ok({
          phase,
          totals: { ok: 0, failed: 0, total: 0, skipped },
          chunks: 0,
          results: [],
        });
      }

      try {
        const needsGateway = ops.some((op) => op.do === "repoint" || op.do === "delete");
        const runAll = async (c?: LoopbackGatewayClient): Promise<BatchOpResult[]> => {
          const out: BatchOpResult[] = [];
          for (let i = 0; i < ops.length; i += BATCH_MAX_OPS) {
            const chunk = ops.slice(i, i + BATCH_MAX_OPS);
            for (const op of chunk) {
              const key = typeof op.key === "string" ? op.key.trim() : "";
              if (!key) {
                out.push({ key: "", do: op.do, ok: false, error: "missing key" });
                continue;
              }
              try {
                if (op.do === "adopt") {
                  const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                  if (!sessionId) {
                    out.push({
                      key,
                      do: op.do,
                      ok: false,
                      error: "missing sessionId",
                    });
                    continue;
                  }
                  const adopted = await adoptSession({
                    key,
                    sessionId,
                    skipExistenceCheck: op.skipExistenceCheck,
                  });
                  out.push({
                    key,
                    do: op.do,
                    ok: true,
                    sessionId: adopted.sessionId,
                    previousSessionId: adopted.previousSessionId,
                    created: adopted.created,
                  });
                } else if (op.do === "repoint") {
                  const sessionId = typeof op.sessionId === "string" ? op.sessionId.trim() : "";
                  if (!sessionId) {
                    out.push({
                      key,
                      do: op.do,
                      ok: false,
                      error: "missing sessionId",
                    });
                    continue;
                  }
                  if (!c) {
                    throw new Error("loopback gateway client unavailable for repoint");
                  }
                  const r = await c.request<SessionsRepointPayload & { created?: boolean }>("sessions.repoint", {
                    key,
                    sessionId,
                    ...(op.skipExistenceCheck ? { skipExistenceCheck: true } : {}),
                  });
                  out.push({
                    key,
                    do: op.do,
                    ok: true,
                    sessionId: r?.sessionId,
                    previousSessionId: r?.previousSessionId,
                    created: r?.created === true,
                  });
                } else if (op.do === "delete") {
                  if (!c) {
                    throw new Error("loopback gateway client unavailable for delete");
                  }
                  const { storeDeleted, indexDeleted, alreadyAbsent } = await runDeleteOp(
                    c,
                    key,
                    sessionDeleteMode(op.mode),
                  );
                  const matched = storeDeleted || indexDeleted;
                  out.push({
                    key,
                    do: "delete",
                    ok: matched,
                    deleted: matched,
                    alreadyAbsent,
                    ...(matched ? {} : { error: "not_found: no session matched this key (nothing deleted)" }),
                  });
                }
              } catch (e) {
                out.push({
                  key,
                  do: op.do,
                  ok: false,
                  error: e instanceof Error ? e.message : String(e),
                });
              }
            }
          }
          return out;
        };
        const allResults = needsGateway ? await withGateway((c) => runAll(c)) : await runAll();

        const okCount = allResults.filter((r) => r.ok).length;
        const failedCount = allResults.length - okCount;
        const chunks = Math.ceil(ops.length / BATCH_MAX_OPS);
        return ok({
          phase,
          totals: {
            ok: okCount,
            failed: failedCount,
            total: allResults.length,
            skipped,
          },
          chunks,
          results: allResults,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_adopt -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsAdoptTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_adopt",
    ownerOnly: true,
    label: "Adopt Session (orphan recovery)",
    description:
      "Create or restore the session store entry for a sessionKey that has no live entry but has a usable JSONL on disk. Use this for the 'broken chat URL' case where a previous bad bulk edit clobbered the session store entry but the transcript file is still there. Also undeletes the entry if it had a stale deletedAt marker. The tool atomically: creates the entry (or clears deletedAt), drops any stale sessionFile, clears the in-process binding cache, and broadcasts sessions.changed so the UI re-renders. Refuses if the target JSONL is not on disk (pass skipExistenceCheck: true only when you've just renamed an archive into place).",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to adopt (e.g. 'agent:main:aa:<uuid>').",
        },
        sessionId: {
          type: "string",
          description:
            "The JSONL filename UUID (without the .jsonl extension) that this sessionKey should point at. Read the JSONL header to confirm content before calling.",
        },
        skipExistenceCheck: {
          type: "boolean",
          description:
            "Skip the on-disk existence check for the target JSONL. Use only when an archive was just renamed and the FS may race the call.",
        },
        parentSessionKey: {
          type: "string",
          description: "Optional parent sessionKey to link on the adopted entry and update on the parent's child list.",
        },
        spawnedBy: {
          type: "string",
          description:
            "Optional spawning parent sessionKey to link on the adopted entry and update on the parent's child list.",
        },
      },
      required: ["key", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      const skipExistenceCheck = params.skipExistenceCheck === true;
      const parentSessionKey = typeof params.parentSessionKey === "string" ? params.parentSessionKey.trim() : undefined;
      const spawnedBy = typeof params.spawnedBy === "string" ? params.spawnedBy.trim() : undefined;
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to adopt).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the target JSONL filename UUID).");
      }
      try {
        const adopted = await adoptSession({
          key,
          sessionId,
          skipExistenceCheck,
          ...(parentSessionKey ? { parentSessionKey } : {}),
          ...(spawnedBy ? { spawnedBy } : {}),
        });
        return ok({
          key: adopted.key,
          sessionId: adopted.sessionId,
          created: adopted.created,
          previousSessionId: adopted.previousSessionId,
          indexed: true,
          messageCount: adopted.messageCount,
          title: adopted.title,
          kind: adopted.kind,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_restore_from_archive -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsRestoreFromArchiveTool() {
  return {
    name: "oc_sessions_restore_from_archive",
    label: "Restore Session From Archive",
    description:
      "Restore an untrashed chat whose JSONL was archived to `.reset.<ts>` or `.deleted.<ts>`. It proves the archive is a regular file, verifies the header ID, renames that generation into place and adopts it through `sessions.repoint`. If an immutable Trash proof exists, it refuses and directs the caller to `oc_sessions_restore_from_trash`, which restores the complete child tree. Probe errors, an occupied target and header mismatches fail without being treated as absence.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The sessionKey to reconnect.",
        },
        archive: {
          type: "string",
          description: "Absolute path to the archive JSONL (e.g. /home/.../<sid>.jsonl.reset.<ts>).",
        },
        sessionId: {
          type: "string",
          description:
            "The expected sessionId (the JSONL filename UUID without extension). Used both to verify the archive header.id and to derive the rename target.",
        },
      },
      required: ["key", "archive", "sessionId"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const archive = typeof params.archive === "string" ? params.archive.trim() : "";
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to reconnect).");
      }
      if (!archive) {
        return err("missing_argument", "Pass `archive` (path to the .reset/.deleted file).");
      }
      if (!sessionId) {
        return err("missing_argument", "Pass `sessionId` (the JSONL filename UUID).");
      }
      // The restored file is named `<sessionId>.jsonl` beside the archive, so
      // the id is a session id and never a path.
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return err("invalid_session_id", `sessionId must be a session id (the JSONL filename), not '${sessionId}'.`);
      }
      if (getTrashItem("chat", key)) {
        return err(
          "trash_restore_required",
          "This chat has an immutable Trash proof. Use `oc_sessions_restore_from_trash` so every linked child and parent relationship is restored before its Trash markers are cleared.",
        );
      }

      const path = await import("node:path");

      try {
        const archiveStat = fs.statSync(archive);
        if (!archiveStat.isFile()) {
          return err("archive_probe_failed", `Archive path is not a regular file: ${archive}`);
        }
      } catch (e) {
        const candidate = e as NodeJS.ErrnoException;
        if (candidate?.code === "ENOENT") {
          return err("archive_not_found", `archive does not exist: ${archive}`);
        }
        return err(
          "archive_probe_failed",
          `Could not verify the archive path: ${candidate instanceof Error ? candidate.message : String(e)}`,
        );
      }
      // Read header and verify the id matches the requested sessionId.
      let headerId = null;
      try {
        const fd = fs.openSync(archive, "r");
        try {
          const buf = Buffer.alloc(2048);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          const first = buf.subarray(0, n).toString("utf8").split("\n")[0];
          const parsed = JSON.parse(first);
          if (parsed?.type === "session" && typeof parsed?.id === "string") {
            headerId = parsed.id;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch (e) {
        return err("archive_unreadable", e instanceof Error ? e.message : String(e));
      }
      if (headerId !== sessionId) {
        return err(
          "header_mismatch",
          `archive header.id (${headerId ?? "null"}) does not match requested sessionId (${sessionId})`,
        );
      }

      const derivedPath = path.join(path.dirname(archive), `${sessionId}.jsonl`);
      try {
        fs.statSync(derivedPath);
        return err(
          "derived_already_exists",
          `${derivedPath} already exists; refusing to clobber. Move it aside first.`,
        );
      } catch (e) {
        const candidate = e as NodeJS.ErrnoException;
        if (candidate?.code !== "ENOENT") {
          return err(
            "derived_probe_failed",
            `Could not verify the restore target: ${candidate instanceof Error ? candidate.message : String(e)}`,
          );
        }
      }

      try {
        fs.renameSync(archive, derivedPath);
      } catch (e) {
        return err("rename_failed", e instanceof Error ? e.message : String(e));
      }

      // Adopt through the sanctioned session-restore seam. If adoption fails,
      // roll back the rename so we do not leave the filesystem changed while
      // the session store is unchanged.
      try {
        const adopted = await adoptSession({
          key,
          sessionId,
          transcriptPath: derivedPath,
        });
        return ok({
          key: adopted.key,
          sessionId: adopted.sessionId,
          created: adopted.created,
          previousSessionId: adopted.previousSessionId,
          renamedFrom: archive,
          renamedTo: derivedPath,
          indexed: true,
          messageCount: adopted.messageCount,
          title: adopted.title,
          kind: adopted.kind,
        });
      } catch (e) {
        // Roll back the rename so we don't leave the FS in an unexpected
        // state (archive gone, session store unchanged).
        try {
          fs.renameSync(derivedPath, archive);
        } catch {
          // best effort; the rename-back failure is logged but doesn't
          // change the error we surface to the caller.
        }
        return err("adopt_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_delete -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsDeleteTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_delete",
    ownerOnly: true,
    label: "Trash or Permanently Delete Chat",
    description:
      'Move a chat and every linked child chat to the global Trash, or permanently delete the complete subtree\'s runtime entries, captured transcript generations, typed Trash records, parent links and chat-catalogue rows. `mode` defaults to `trash`, which is reversible and preserves live transcripts. Use `mode: "permanent"` only when the operator explicitly wants irreversible deletion. Use `mode: "force_permanent"` only when the operator explicitly asks to remove a broken typed Trash record that normal permanent deletion refused. It purges only the immutable trashed generations and preserves a different current generation at the same key. If the entire requested tree is authoritatively absent, the tool verifies `sessions.delete` for every exact runtime identity and returns `alreadyAbsent: true` without creating a Trash marker. Permission, database and filesystem uncertainty remain errors. Never edit `sessions.db`, `1p.db` or transcript files by hand.',
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The complete sessionKey to trash or permanently delete.",
        },
        mode: {
          type: "string",
          enum: ["trash", "permanent", "force_permanent"],
          description:
            "`trash` keeps the chat recoverable (default). `permanent` performs guarded irreversible deletion. `force_permanent` removes only the generations frozen in a broken Trash record and preserves any different current generation.",
        },
      },
      required: ["key"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const key = typeof params.key === "string" ? params.key.trim() : "";
      const mode = sessionDeleteMode(params.mode);
      if (
        params.mode !== undefined &&
        params.mode !== "trash" &&
        params.mode !== "permanent" &&
        params.mode !== "force_permanent"
      ) {
        return err("invalid_argument", "`mode` must be `trash`, `permanent` or `force_permanent`.");
      }
      if (!key) {
        return err("missing_argument", "Pass `key` (the sessionKey to delete).");
      }
      try {
        // A Trash move only changes the shared Trash and chat indexes. A
        // permanent delete also removes the runtime store/transcript first.
        const { canonicalKey, storeDeleted, indexDeleted, alreadyAbsent } = await withGateway((c) =>
          runDeleteOp(c, key, mode),
        );
        // If neither the store nor the index had a row, the key matched nothing
        // (commonly a truncated/wrong sessionKey). Surface it instead of
        // reporting a phantom success -- a no-op delete reading as "ok" once led
        // an operator to believe throwaway chats were cleared when nothing was.
        if (!storeDeleted && !indexDeleted) {
          return err(
            "not_found",
            `No session matched key "${key}"; nothing was deleted. Check for a truncated or wrong sessionKey.`,
          );
        }
        return ok({
          key: canonicalKey,
          mode,
          trashed: mode === "trash" && indexDeleted && !alreadyAbsent,
          permanentlyDeleted: mode !== "trash" && (storeDeleted || indexDeleted),
          forced: mode === "force_permanent",
          alreadyAbsent,
          storeDeleted,
          indexDeleted,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_restore_from_trash
// ---------------------------------------------------------------------------

/** Owner-only, and refused at call to any turn but an inside one (`trash-turn-gate.ts`), as the `trash` tool is. */
export function createSessionsRestoreFromTrashTool(ctx: TrashTurnContext) {
  return {
    name: "oc_sessions_restore_from_trash",
    ownerOnly: true,
    label: "Restore Chat From Trash",
    description:
      "Restore a chat and every linked child chat from the global Trash. The tool uses the immutable Trash proof for each chat, restores the captured current transcript generation and parent link through the gateway, then removes the complete Trash subtree only after every member is verified. It refuses generation conflicts and incomplete child restoration.",
    parameters: {
      type: "object",
      properties: {
        key: {
          type: "string",
          description: "The complete sessionKey of any chat in the trashed group.",
        },
      },
      required: ["key"],
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const refused = trashTurnRefusal(ctx);
      if (refused) {
        return refused;
      }
      const key = typeof params.key === "string" ? params.key.trim() : "";
      if (!key) {
        return err("missing_argument", "Pass `key` (the trashed chat's sessionKey).");
      }
      try {
        const result = await withGateway((c) => runRestoreFromTrashOp(c, key));
        if (result.restoredSessionKeys.length === 0) {
          return err("not_found", `No Trash item matched key "${key}"; nothing was restored.`);
        }
        return ok({
          key: result.canonicalKey,
          restored: true,
          restoredCount: result.restoredSessionKeys.length,
          sessionKeys: result.restoredSessionKeys,
        });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_cache_status -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------

export function createSessionsCacheStatusTool() {
  return {
    name: "oc_sessions_cache_status",
    label: "Session Cache Status",
    description:
      "Read-only inspection of the in-process binding cache. Returns size, maxSize, hits, misses, evictions, and hit rate. Use to spot a cache that's running hot (low hit rate = lots of churn) or filling up (evictions > 0 means we've hit the cap and started rolling).",
    parameters: {
      type: "object",
      properties: {},
    },
    async execute(_id: string, _params: Record<string, unknown>) {
      try {
        const payload = await withGateway((c) => c.request<SessionsCacheStatusPayload>("sessions.cache_status", {}));
        return ok({ cache: payload?.cache });
      } catch (e) {
        return err("gateway_error", e instanceof Error ? e.message : String(e));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// oc_sessions_find_reset_stubs -- TEMPORARY-#74-RECOVERY-TOOLS
// ---------------------------------------------------------------------------
// Detection for the "reset swap" fault that oc_session_index_repair does not cover.
//
// A directive-only turn (most commonly `/model`, also a reset, channel
// auto-rotation) can trigger a session RESET: the live transcript is renamed
// to `<oldId>.jsonl.reset.<ts>` and a fresh EMPTY stub is slotted in under the
// same sessionKey -- root entry is a gateway-injected ack ("Model set to ..."
// / "Model reset to default ..."), `parentId:null`, header `cwd:"/app"` (the
// runtime process dir, not the agent workspace). The four-surface scan reports
// GREEN because sessions.db + the 1p.db catalogue + the binding cache all agree on
// the stub -- they just agree on the wrong file. The chat opens blank and the
// real conversation sits untouched in the archive next to it.
//
// This tool pairs each blank stub with the `.reset`/`.deleted` archive made at
// the same instant and emits ready-to-apply `oc_sessions_restore_from_archive`
// proposals. Read-only: it never moves files or touches the index. Pass each
// proposal to oc_sessions_restore_from_archive to actually reconnect.

interface ResetStubProposal {
  do: "restore_from_archive";
  key: string;
  archive: string;
  sessionId: string;
  reason: string;
  kind: "stub-swap" | "missing-jsonl";
  stub?: { sessionId: string; bytes: number; cwd: string | null; createdAt: string | null };
  archiveInfo: { bytes: number; archivedAt: string | null };
}

// Real conversations dwarf this; only files under it are parsed to decide
// "is this a content-empty stub?". A blank model-flip stub is ~0.5-3 KB.
const STUB_MAX_BYTES = 16_384;
// A reset writes the archive, then creates the stub a beat later. The stub
// header timestamp lands within this window AFTER the archive's reset ts.
const RESET_MATCH_WINDOW_MS = 20_000;
const FIND_HARD_CAP = 2_000;

/** Turn `2026-06-08T12-20-53.328Z` (filename form) into a parseable ISO. */
function parseArchiveTs(raw: string): number | null {
  const iso = raw.replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function createSessionsFindResetStubsTool() {
  return {
    name: "oc_sessions_find_reset_stubs",
    label: "Find Reset-Swapped Chats",
    description:
      "Find chats that open blank because a reset, usually a `/model` switch, archived the real transcript to `.reset.<ts>` and replaced it with an empty stub. The runtime store in `sessions.db`, the 1p.db catalogue and the binding cache can all agree on that stub, so ordinary divergence checks remain green. This read-only tool pairs each stub with the archive made at the same instant and returns `oc_sessions_restore_from_archive` proposals. It also finds runtime rows whose current JSONL is authoritatively absent but has a matching archive. A directory or file probe error is reported, never treated as absence.",
    parameters: {
      type: "object",
      properties: {
        agentId: {
          type: "string",
          description: "Agent whose sessions to scan (default 'main').",
        },
        sessionKeyPrefix: {
          type: "string",
          description:
            "Optional filter, e.g. 'agent:main:aa:' to scan only webchat sessions and skip cron/flowdown/subagent keys.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const agentId = typeof params.agentId === "string" && params.agentId.trim() ? params.agentId.trim() : "main";
      const keyPrefix = typeof params.sessionKeyPrefix === "string" ? params.sessionKeyPrefix.trim() : "";

      const path = await import("node:path");

      // The per-agent session entries now live in the shared SQLite store (the
      // sessions.json file was migrated away). Read this agent's entries from
      // the store; the archive + JSONL scanning below still works off the real
      // files in sessionsDir. The storePath only supplies the agent namespace,
      // and both come from the one resolver every reader of the store uses.
      const storePath = resolveStorePath(undefined, { agentId });
      const sessionsDir = path.dirname(storePath);
      const index: Record<string, { sessionId?: unknown }> = {};
      try {
        SessionStore.forEach(storePath, (row) => {
          index[row.sessionKey] = row.entry as { sessionId?: unknown };
        });
      } catch (e) {
        return err("session_store_unreadable", e instanceof Error ? e.message : String(e));
      }

      // Index the archives once: sid -> best (largest) archive, plus a flat
      // list for timestamp matching.
      const archiveRe = /^(.+)\.jsonl\.(reset|deleted)\.(.+)$/;
      interface Arch {
        path: string;
        sid: string;
        tsMs: number | null;
        bytes: number;
      }
      const archives: Arch[] = [];
      const archiveBySid = new Map<string, Arch>();
      let dirEntries: string[] = [];
      try {
        dirEntries = fs.readdirSync(sessionsDir);
      } catch (e) {
        return err("sessions_dir_unreadable", e instanceof Error ? e.message : String(e));
      }
      for (const name of dirEntries) {
        const m = archiveRe.exec(name);
        if (!m) {
          continue;
        }
        const full = path.join(sessionsDir, name);
        let bytes = 0;
        try {
          const archiveStat = fs.statSync(full);
          if (!archiveStat.isFile()) {
            return err("archive_probe_failed", `Archive path is not a regular file: ${full}`);
          }
          bytes = archiveStat.size;
        } catch (e) {
          return err(
            "archive_probe_failed",
            `Could not verify archive ${full}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        const a: Arch = { path: full, sid: m[1], tsMs: parseArchiveTs(m[3]), bytes };
        archives.push(a);
        const prev = archiveBySid.get(a.sid);
        if (!prev || a.bytes > prev.bytes) {
          archiveBySid.set(a.sid, a);
        }
      }

      const proposals: ResetStubProposal[] = [];
      let scanned = 0;
      let stubsSeen = 0;
      let capHit = false;

      for (const [key, entry] of Object.entries(index)) {
        if (keyPrefix && !key.startsWith(keyPrefix)) {
          continue;
        }
        const sessionId = typeof entry?.sessionId === "string" ? entry.sessionId : "";
        if (!sessionId) {
          continue;
        } // empty sessionId is Class 3 -- oc_session_index_repair's job
        scanned++;
        if (scanned > FIND_HARD_CAP) {
          capHit = true;
          break;
        }
        const livePath = path.join(sessionsDir, `${sessionId}.jsonl`);

        // --- Class 2a: live JSONL absent but an archive for THIS sessionId exists ---
        let liveBytes: number | null = null;
        try {
          const liveStat = fs.statSync(livePath);
          if (!liveStat.isFile()) {
            return err("transcript_probe_failed", `Transcript path is not a regular file: ${livePath}`);
          }
          liveBytes = liveStat.size;
        } catch (e) {
          const candidate = e as NodeJS.ErrnoException;
          if (candidate?.code !== "ENOENT") {
            return err(
              "transcript_probe_failed",
              `Could not verify transcript ${livePath}: ${candidate instanceof Error ? candidate.message : String(e)}`,
            );
          }
        }
        if (liveBytes === null) {
          const arch = archiveBySid.get(sessionId);
          if (arch) {
            proposals.push({
              do: "restore_from_archive",
              key,
              archive: arch.path,
              sessionId,
              kind: "missing-jsonl",
              reason: "sessions.db points at an absent current JSONL; a matching archive exists on disk",
              archiveInfo: {
                bytes: arch.bytes,
                archivedAt: arch.tsMs ? new Date(arch.tsMs).toISOString() : null,
              },
            });
          }
          continue;
        }

        // --- Class 5: live JSONL exists but is a content-empty reset stub ---
        const bytes = liveBytes;
        if (bytes > STUB_MAX_BYTES) {
          continue;
        } // real content -- not a stub

        // Parse the small file: is it directives-only?
        let realTurns = 0;
        let headerCwd: string | null = null;
        let headerTs: number | null = null;
        let sawHeader = false;
        try {
          const lines = fs.readFileSync(livePath, "utf8").split("\n");
          for (const line of lines) {
            const t = line.trim();
            if (!t) {
              continue;
            }
            let o: any;
            try {
              o = JSON.parse(t);
            } catch {
              continue;
            }
            if (o?.type === "session") {
              sawHeader = true;
              headerCwd = typeof o.cwd === "string" ? o.cwd : null;
              headerTs = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : null;
              continue;
            }
            const msg = o?.message;
            if (!msg || typeof msg !== "object") {
              continue;
            }
            // A typed system entry (a mode change, a Sidekick line, the
            // trailing context) is written into a fresh chat without anybody
            // speaking, so it is never a turn and never makes a stub real.
            if (isTypedSystemEntry(msg)) {
              continue;
            }
            if (msg.role === "user") {
              const c = msg.content;
              const txt = typeof c === "string" ? c : Array.isArray(c) && c[0]?.text ? String(c[0].text) : "";
              if (!txt.startsWith("/model") && !txt.includes("[[oc:")) {
                realTurns++;
              }
            } else if (msg.role === "assistant") {
              // A directive ack is gateway-injected; a real reply has a real model.
              if (msg.model && msg.model !== "gateway-injected") {
                realTurns++;
              }
            }
          }
        } catch (e) {
          return err(
            "transcript_read_failed",
            `Could not read transcript ${livePath}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        if (!sawHeader || realTurns > 0) {
          continue;
        } // has real conversation -- not a blank stub
        stubsSeen++;

        // Pair with the archive written at the reset instant (just before the
        // stub's creation). Prefer the largest such archive (the real chat).
        if (headerTs == null) {
          continue;
        }
        let best: Arch | null = null;
        for (const a of archives) {
          if (a.tsMs == null) {
            continue;
          }
          const delta = headerTs - a.tsMs; // stub created just after the reset archive
          if (delta < -2_000 || delta > RESET_MATCH_WINDOW_MS) {
            continue;
          }
          if (a.bytes <= bytes) {
            continue;
          } // archive must hold more than the stub
          if (!best || a.bytes > best.bytes) {
            best = a;
          }
        }
        if (!best) {
          continue;
        }

        proposals.push({
          do: "restore_from_archive",
          key,
          archive: best.path,
          sessionId: best.sid,
          kind: "stub-swap",
          reason:
            "live transcript is a blank reset stub (directives only); a larger archive was created at the same instant",
          stub: {
            sessionId,
            bytes,
            cwd: headerCwd,
            createdAt: headerTs ? new Date(headerTs).toISOString() : null,
          },
          archiveInfo: {
            bytes: best.bytes,
            archivedAt: best.tsMs ? new Date(best.tsMs).toISOString() : null,
          },
        });
      }

      return ok({
        agentId,
        sessionsDir,
        scanned,
        archivesOnDisk: archives.length,
        stubsSeen,
        proposalsCount: proposals.length,
        capHit,
        proposals,
        note:
          proposals.length > 0
            ? "Apply each proposal with oc_sessions_restore_from_archive({ key, archive, sessionId }). Read the archive header / a few turns first to confirm it's the right conversation."
            : "No reset-swapped chats found. If a chat still opens blank, start with an oc_session_index_repair dry-run, then use typed Trash restore/delete for any removed chat.",
      });
    },
  };
}
