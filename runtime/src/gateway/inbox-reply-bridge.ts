/**
 * Gateway-side runtime bridge for unified inbox step 2b:
 * - Follow-up-only queued reply delivery (`steerMode: "defer"`, never steer),
 *   supporting workspace attachments and returning the real queued `runDispatchId`
 *   so live `chat` events and `observeOperatorReplyAssistantOutput` match by `runId`.
 * - Same-agent-only live session lookup & fresh-session creation (reusing
 *   `sessions.create`'s exact store/lineage/generation/project sequence).
 * - Read-only reply-target inspection (`{ agentId, agentName, live }`).
 * - Pointer-based transcript reading for `operator.inboxThread` (surviving
 *   compaction and `/reset`, stripping non-card tool steps).
 * - Body-card lookup and card-response recording (`ui_instances`).
 */

import fs from "node:fs";
import path from "node:path";
import { isHarnessSessionRow } from "../acp/runtime/session-meta.js";
import { resolveOwnAgentName } from "../agents/agent-name.js";
import { harnessTurnOutsideRefusal } from "../agents/harness-permissions/index.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { toInboxHeldReply } from "../agents/session-input/inbox-held.js";
import { systemInputProvenance } from "../agents/session-input/system-input-provenance.js";
import type {
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  QueuedSessionInput,
} from "../agents/session-input/types.js";
import { readTurnOrigin } from "../agents/turn-origin.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import type { InboxBodyCardSnapshot } from "../channels/operator/card-lifting.js";
import type {
  InboxHeldReply,
  InboxThreadMessage,
  InboxThreadPointer,
  InboxThreadReplyTarget,
} from "../channels/operator/inbox-conversation-contract.js";
import {
  OPERATOR_REQUEST_ENTRY_TYPE,
  isSameAgentSessionKey,
  type OperatorChatBridge,
  type OperatorReplySessionResolution,
  type OperatorReplyTurnDeliveryParams,
  type OperatorReplyTurnDeliveryResult,
} from "../channels/operator/request-entries.js";
import { getChat, listChats } from "../chat-catalog/store.js";
import { loadConfig } from "../config/config.js";
import { SessionStore, updateSessionStoreKeys } from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { getProject } from "../projects/store.js";
import { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
import { buildDashboardSessionKey } from "../sessions/dashboard-session-key.js";
import { type MessageOrigin, turnProvenanceStamp } from "../sessions/message-origin.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { projectSessionLineage } from "../sessions/session-lineage-stamp.js";
import { assignInitialSessionProject } from "../sessions/session-project-change.js";
import { isSessionAncestor } from "../sessions/session-subtree.js";
import { getUiCardById, recordInboxCardResponse } from "../ui-cards/index.js";
import { readHistoryPageAsync } from "./chat-history-index.js";
import { preflightInboxReplyFiles, prepareInboxReplyFiles } from "./inbox-reply-files.js";
import {
  readPointedInboxTurn,
  readPointedInboxTurnShared,
  type PointedTurnPageSource,
} from "./inbox-thread-turn-read.js";
import { readChatHistoryPageAsync } from "./server-methods/chat-history-page.js";
import { resolveCooldownAccountDisplayName } from "./session-cooldown-release.js";
import { ensureAndBindSessionGeneration, resolveSessionGenerationIdentity } from "./session-generation-identity.js";
import {
  loadSessionEntry,
  resolveGatewaySessionStoreTarget,
  resolveSessionTranscriptCandidates,
} from "./session-utils.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

export type InboxReplyBridgeDeps = {
  deliverSessionInput: (
    params: DeliverSessionInputParams,
  ) => DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  readRunDispatchId?: (deliveryId: string) => string | undefined;
  listHeldReplies?: (options?: { requestIds?: readonly string[]; heldOnly?: boolean }) => QueuedSessionInput[];
  retryHeldReply?: (params: { requestId: string; idempotencyKey?: string; deliveryId?: string }) =>
    | Promise<
        | {
            retried: true;
            previousState: "held" | "waiting";
            deliveryId: string;
            sessionKey: string;
            idempotencyKey: string;
            runDispatchId: string;
            kind: "reply" | "answer";
          }
        | { retried: false }
      >
    | {
        retried: true;
        previousState: "held" | "waiting";
        deliveryId: string;
        sessionKey: string;
        idempotencyKey: string;
        runDispatchId: string;
        kind: "reply" | "answer";
      }
    | { retried: false };
  discardHeldReply?: (params: { requestId: string; idempotencyKey?: string; deliveryId?: string }) => Promise<
    | {
        discarded: true;
        deliveryId: string;
        sessionKey: string;
        idempotencyKey: string;
        kind: "reply" | "answer";
        hasMoreHeld: boolean;
      }
    | { discarded: false }
  >;
  settleHeldRepliesForEntry?: (params: { requestId: string; includeAnswers?: boolean }) => Promise<number>;
  now?: () => number;
  loadGatewayModelCatalog?: () => Promise<Array<{ id: string; name: string; provider: string }>>;
  emitSessionsChanged?: (sessionKey: string) => void;
  warn?: (message: string) => void;
};

function isSessionLiveForAgent(sessionKey: string, expectedAgentId: string): { live: boolean; sessionId?: string } {
  const key = sessionKey.trim();
  if (!key) {
    return { live: false };
  }
  const parsed = parseAgentSessionKey(key);
  if (!parsed?.agentId || parsed.agentId !== expectedAgentId.toLowerCase()) {
    return { live: false };
  }
  try {
    const loaded = loadSessionEntry(key);
    const sessionId = loaded.entry?.sessionId?.trim();
    if (!sessionId) {
      return { live: false };
    }
    if (
      !isAuthorizedSessionAgent({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        entry: loaded.entry,
      })
    ) {
      return { live: false };
    }
    const catalog = getChat(loaded.canonicalKey);
    if (catalog && (catalog.deletedAt !== null || catalog.isArchived)) {
      return { live: false };
    }
    return { live: true, sessionId };
  } catch {
    return { live: false };
  }
}

function sameAgentInTree(askingSessionKey: string, candidateSessionKey: string): boolean {
  if (!isSameAgentSessionKey(askingSessionKey, candidateSessionKey)) {
    return false;
  }
  if (askingSessionKey.trim().toLowerCase() === candidateSessionKey.trim().toLowerCase()) {
    return true;
  }
  return (
    isSessionAncestor({ ancestorKey: candidateSessionKey, sessionKey: askingSessionKey }) ||
    isSessionAncestor({ ancestorKey: askingSessionKey, sessionKey: candidateSessionKey })
  );
}

/**
 * Create a fresh session for a registered non-engram agent using the same
 * store/lineage/generation/project sequence as `sessions.create`.
 */
async function createFreshAgentSessionForInbox(params: {
  agentId: string;
  projectId?: string;
  label?: string;
  loadGatewayModelCatalog?: InboxReplyBridgeDeps["loadGatewayModelCatalog"];
  emitSessionsChanged?: (sessionKey: string) => void;
}): Promise<OperatorReplySessionResolution> {
  const rawAgent = params.agentId.trim();
  if (!rawAgent || !isValidAgentId(rawAgent)) {
    return { ok: false, error: "invalid_agent", message: "Reply target agent id is not valid." };
  }
  const agentId = normalizeAgentId(rawAgent);
  if (isEngramAgentId(agentId) || agentId === "passthrough") {
    return { ok: false, error: "agent_unavailable", message: `Agent "${agentId}" cannot host inbox conversations.` };
  }
  const cfg = loadConfig();
  const key = buildDashboardSessionKey(agentId);
  const target = resolveGatewaySessionStoreTarget({ cfg, key });
  if (
    !isAuthorizedSessionAgent({
      cfg,
      sessionKey: target.canonicalKey,
      entry: undefined,
    })
  ) {
    return {
      ok: false,
      error: "agent_unavailable",
      message: `Agent "${agentId}" is not registered on this installation.`,
    };
  }

  const projectId = params.projectId?.trim();
  if (projectId && !getProject(projectId)) {
    return {
      ok: false,
      error: "session_create_failed",
      message: `Unknown project "${projectId}" for fresh inbox reply session.`,
    };
  }
  const validProjectId = projectId || undefined;
  const label = params.label?.trim().slice(0, 80) || undefined;
  const requireCatalogueRow = getChat(target.canonicalKey) !== null;

  const created = await updateSessionStoreKeys({
    storePath: target.storePath,
    caller: "gateway:inbox-reply",
    sessionKeys: target.storeKeys,
    mutate: async (store) => {
      return await applySessionsPatchToStore({
        cfg,
        store,
        storePath: target.storePath,
        storeKey: target.canonicalKey,
        patch: {
          key: target.canonicalKey,
          ...(label ? { label } : {}),
        },
        loadGatewayModelCatalog: params.loadGatewayModelCatalog ?? (async () => []),
      });
    },
  });
  if (!created.ok) {
    return {
      ok: false,
      error: "session_create_failed",
      message: created.error?.message || "Could not create a fresh session for the agent.",
    };
  }

  projectSessionLineage(target.canonicalKey, created.lineage);
  let bound: ReturnType<typeof ensureAndBindSessionGeneration> | { ok: false; error: string };
  try {
    bound = ensureAndBindSessionGeneration(
      resolveSessionGenerationIdentity({
        sessionKey: target.canonicalKey,
        sessionId: created.entry.sessionId,
        agentId,
        storePath: target.storePath,
        sessionFile: created.entry.sessionFile,
        playerOneSessionVersion: created.entry.playerOneSessionVersion,
      }),
      { requireCatalogueRow },
    );
  } catch (error) {
    bound = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!bound.ok) {
    await SessionStore.deleteIfSessionId(target.storePath, target.canonicalKey, created.entry.sessionId);
    return {
      ok: false,
      error: "session_create_failed",
      message: `Failed to initialize session identity: ${bound.error}`,
    };
  }

  if (validProjectId) {
    try {
      await assignInitialSessionProject(target.canonicalKey, validProjectId);
    } catch (error) {
      await SessionStore.deleteIfSessionId(target.storePath, target.canonicalKey, created.entry.sessionId);
      return {
        ok: false,
        error: "session_create_failed",
        message: `Failed to bind fresh session to project ${validProjectId}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  params.emitSessionsChanged?.(target.canonicalKey);

  return {
    ok: true,
    sessionKey: target.canonicalKey,
    sessionId: created.entry.sessionId,
    changed: true,
    createdFresh: true,
  };
}

function checkCodingAppReplyRefusal(params: {
  cfg: ReturnType<typeof loadSessionEntry>["cfg"];
  sessionKey: string;
  entry: ReturnType<typeof loadSessionEntry>["entry"];
  deliveryParams: DeliverSessionInputParams;
  hasAttachments: boolean;
  sameAsAsker?: boolean;
  via?: string;
  origin?: MessageOrigin;
}): string | null {
  if (!isHarnessSessionRow(params.sessionKey, params.entry)) {
    return null;
  }
  const input = params.deliveryParams.input;
  const { inputProvenance } =
    input.kind === "user" ? { inputProvenance: input.inputProvenance } : systemInputProvenance(input);
  const turnOrigin = readTurnOrigin({
    sessionKey: params.sessionKey,
    ...(inputProvenance ? { inputProvenance } : {}),
    ...(input.kind === "system"
      ? {
          inputSystemEntries: [
            {
              type: input.type,
              text: input.text,
              data: input.data,
            },
          ],
        }
      : {}),
    trigger: "user",
    senderIsOwner: false,
    ownerAuthoritySource: "none",
  });
  if (!harnessTurnOutsideRefusal(params.sessionKey, turnOrigin, inputProvenance)) {
    return null;
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId ?? "main";
  const agentName = resolveOwnAgentName(params.cfg, agentId) ?? agentId;
  const harnessName = harnessDefinitionOf(params.entry?.acp?.agent)?.displayName ?? "a coding app";
  if (params.sameAsAsker === false) {
    return `${agentName} runs on ${harnessName}, which doesn't take Inbox replies sent to another chat. Your reply wasn't sent. Open the chat in Arc and write there instead.`;
  }
  if (params.via === "arc-app" && params.hasAttachments) {
    return `${agentName} runs on ${harnessName}, which takes replies with files only from Arc's own page. Your reply wasn't sent. Open this entry in Arc to answer.`;
  }
  if (params.origin !== "operator") {
    return `${agentName} runs on ${harnessName}, which takes replies only from Arc's own page. Your reply wasn't sent. Open this entry in Arc to answer.`;
  }
  return `${agentName} runs on ${harnessName}, which can't take replies in this chat from the Inbox. Your reply wasn't sent. Open the chat in Arc to check it.`;
}

/**
 * Build the step 2b bridge methods wired into `installOperatorChatBridge`.
 */
export function createInboxReplyBridge(
  deps: InboxReplyBridgeDeps,
): Pick<
  OperatorChatBridge,
  | "deliverReplyTurn"
  | "resolveReplySession"
  | "inspectReplyTarget"
  | "readThreadTurn"
  | "listHeldReplies"
  | "retryHeldReply"
  | "discardHeldReply"
  | "settleHeldRepliesForEntry"
  | "getBodyCard"
  | "recordCardResponse"
> {
  return {
    deliverReplyTurn: async (params: OperatorReplyTurnDeliveryParams): Promise<OperatorReplyTurnDeliveryResult> => {
      const loaded = loadSessionEntry(params.sessionKey);
      const sessionId = loaded.entry?.sessionId?.trim() || "";
      const files = await prepareInboxReplyFiles({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        text: params.operatorText,
        attachments: params.attachments ?? [],
        ...(deps.warn ? { warn: deps.warn } : {}),
      });
      if (!files.ok) {
        return { delivered: false, refusal: files.message };
      }
      const hasAttachments = files.hasFiles;

      // Always force `steerMode: "defer"` (follow-up turn only, NEVER steer).
      // Delivered via plain `deliver` (no run authority / no owner-turn auth) so
      // inbox replies never mint a sticky owner stamp.
      // When attachments are present, deliver as `kind: "user"` with explicit
      // `inputProvenance` so `prepareWorkspaceAttachmentInput` runs while an
      // app-originated or outside reply never reads as an owner-typed chat turn.
      const userAttachmentOrigin = params.data.via === "arc-app" ? "api" : (params.origin ?? "api");
      const deliveryParams: DeliverSessionInputParams = hasAttachments
        ? {
            sessionKey: params.sessionKey,
            idempotencyKey: params.idempotencyKey,
            steerMode: "defer",
            input: {
              kind: "user",
              text: files.text,
              ...(files.attachments.length > 0 ? { attachments: files.attachments } : {}),
              ...(files.readGrants.length > 0 ? { inboundReadGrants: files.readGrants } : {}),
              extraSystemPrompt: params.entryContextText,
              ...(params.threadSection ? { inboxThread: params.threadSection } : {}),
              inputProvenance: {
                kind: "external_user",
                // The operator's reply, from their page or their own app alike: only they may reply to an entry
                // (`isOperatorDismissCaller` + `isOwnerOperatorCaller` for files).
                sourceChannel: "in-app",
                ...turnProvenanceStamp({
                  origin: userAttachmentOrigin,
                  passedOn: true,
                }),
              },
            },
          }
        : {
            sessionKey: params.sessionKey,
            idempotencyKey: params.idempotencyKey,
            steerMode: "defer",
            input: {
              kind: "system",
              type: OPERATOR_REQUEST_ENTRY_TYPE,
              text: [params.entryContextText, `Operator reply: ${files.text}`].join("\n"),
              ...(params.threadSection ? { inboxThread: params.threadSection } : {}),
              severity: "info",
              rollupKey: `${OPERATOR_REQUEST_ENTRY_TYPE}:${params.data.requestId}:reply:${params.idempotencyKey}`,
              modelContextLimit: 1,
              ...(params.origin ? { origin: params.origin } : {}),
              data: params.data as unknown as Record<string, unknown>,
            },
          };

      const codingAppRefusal = checkCodingAppReplyRefusal({
        cfg: loaded.cfg,
        sessionKey: loaded.canonicalKey,
        entry: loaded.entry,
        deliveryParams,
        hasAttachments,
        sameAsAsker: params.sameAsAsker,
        via: params.data.via,
        origin: params.origin,
      });
      if (codingAppRefusal) {
        return { delivered: false, refusal: codingAppRefusal, refusalError: "harness_reply_refused" };
      }

      const receipt = await deps.deliverSessionInput(deliveryParams);
      if (receipt.status === "dropped") {
        return { delivered: false };
      }
      // Never fall back to `receipt.deliveryId` (which differs from `runDispatchId`
      // and would never match `onChatReplyFinal.runId`).
      const runId = deps.readRunDispatchId?.(receipt.deliveryId)?.trim() || undefined;
      return {
        delivered: true,
        ...(runId ? { runId } : {}),
        ...(sessionId ? { sessionId } : {}),
        userMessageId: params.idempotencyKey,
      };
    },

    resolveReplySession: async (params): Promise<OperatorReplySessionResolution> => {
      const expectedAgentId = normalizeAgentId(params.agentId);
      if (!expectedAgentId || isEngramAgentId(expectedAgentId) || expectedAgentId === "passthrough") {
        return {
          ok: false,
          error: "agent_unavailable",
          message: `Agent "${params.agentId}" cannot host inbox conversations.`,
        };
      }

      // 1. Reuse the preferred session if live and belonging to the exact same agent
      //    (skipped on flow owner's first reply when `preferFresh` is true).
      if (!params.preferFresh && params.preferredSessionKey?.trim()) {
        const preferred = params.preferredSessionKey.trim();
        const check = isSessionLiveForAgent(preferred, expectedAgentId);
        if (check.live && check.sessionId) {
          return {
            ok: true,
            sessionKey: preferred,
            sessionId: check.sessionId,
            changed: false,
            createdFresh: false,
          };
        }
      }

      // 2. Fallback: find another live session of the EXACT SAME agent in the
      //    entry's project AND in the asker's tree (same rule as `replyTo`).
      if (!params.preferFresh && params.askingSessionKey?.trim()) {
        const asking = params.askingSessionKey.trim();
        try {
          const candidates = listChats({
            agentId: expectedAgentId,
            ...(params.projectId ? { projectId: params.projectId } : {}),
            isArchived: false,
            includeTrashed: false,
            limit: 50,
          });
          for (const candidate of candidates) {
            if (candidate.sessionKey.toLowerCase() === params.preferredSessionKey?.trim().toLowerCase()) {
              continue;
            }
            if (!sameAgentInTree(asking, candidate.sessionKey)) {
              continue;
            }
            const check = isSessionLiveForAgent(candidate.sessionKey, expectedAgentId);
            if (check.live && check.sessionId) {
              return {
                ok: true,
                sessionKey: candidate.sessionKey,
                sessionId: check.sessionId,
                changed: true,
                createdFresh: false,
              };
            }
          }
        } catch {
          // Fall through to fresh session creation.
        }
      }

      // 3. No live same-agent session found (or flow owner's first reply): verify
      //    any attached files BEFORE creating a fresh session so a refused reply
      //    never leaves an empty chat behind.
      if (params.attachments?.length || params.operatorText?.includes("<chat-attachments>")) {
        const preflight = await preflightInboxReplyFiles({
          agentId: expectedAgentId,
          ...(params.projectId ? { projectId: params.projectId } : {}),
          text: params.operatorText ?? "",
          attachments: params.attachments ?? [],
          ...(deps.warn ? { warn: deps.warn } : {}),
        });
        if (!preflight.ok) {
          return {
            ok: false,
            error: "attachment_refused",
            message: preflight.message,
          };
        }
      }
      return await createFreshAgentSessionForInbox({
        agentId: expectedAgentId,
        projectId: params.projectId,
        label: params.label,
        loadGatewayModelCatalog: deps.loadGatewayModelCatalog,
        emitSessionsChanged: deps.emitSessionsChanged,
      });
    },

    inspectReplyTarget: ({ agentId, sessionKey }): InboxThreadReplyTarget | null => {
      const normalized = normalizeAgentId(agentId);
      if (!normalized || isEngramAgentId(normalized) || normalized === "passthrough") {
        return null;
      }
      let agentName = normalized;
      try {
        agentName = resolveOwnAgentName(loadConfig(), normalized) ?? normalized;
      } catch {
        agentName = normalized;
      }
      const live = sessionKey ? isSessionLiveForAgent(sessionKey, normalized).live : false;
      return { agentId: normalized, agentName, live };
    },

    readThreadTurn: (pointer: InboxThreadPointer): Promise<InboxThreadMessage[]> =>
      readPointedInboxTurnShared(pointer, async () => {
        try {
          const loaded = loadSessionEntry(pointer.sessionKey);
          const agentId = parseAgentSessionKey(pointer.sessionKey)?.agentId;
          const currentSessionId = loaded.entry?.sessionId?.trim() || "";
          const sessionId = pointer.sessionId || currentSessionId;
          if (!sessionId) {
            return [];
          }
          const sources: PointedTurnPageSource[] = [];
          if (sessionId === currentSessionId) {
            // The chat's own paged reader, exactly as an open chat reads its history, so one warm index serves both.
            sources.push(async (request) => {
              const read = await readChatHistoryPageAsync({ sessionKey: pointer.sessionKey, ...request });
              return read.ok && read.payload.sessionId === sessionId ? read.payload : undefined;
            });
          } else {
            // An earlier generation (archived by `/reset`): its first existing transcript, through the same index.
            // Only one file per id: the index is keyed by session id, and a second path would force it to rebuild.
            const archived = resolveSessionTranscriptCandidates(sessionId, loaded.storePath, undefined, agentId).find(
              (candidate) => fs.existsSync(candidate),
            );
            if (archived) {
              const transcriptPath = path.resolve(archived);
              sources.push((request) => readHistoryPageAsync(sessionId, transcriptPath, request));
            }
          }
          return await readPointedInboxTurn({ pointer, sources, warn: deps.warn });
        } catch (err) {
          deps.warn?.(
            `inbox thread transcript read failed for ${pointer.runId}: ${err instanceof Error ? err.message : typeof err}`,
          );
          return [];
        }
      }),

    getBodyCard: (uiId: string): InboxBodyCardSnapshot | null => {
      const card = getUiCardById(uiId);
      if (!card) {
        return null;
      }
      return {
        uiId: card.uiId,
        sessionKey: card.sessionKey,
        state: card.state,
        round: card.round,
        revision: card.revision,
        finalActions: card.finalActions,
        spec: card.spec,
        data: card.data,
      };
    },

    listHeldReplies: (requestIds?: readonly string[]): ReadonlyMap<string, InboxHeldReply[]> => {
      const grouped = new Map<string, InboxHeldReply[]>();
      if (!deps.listHeldReplies) {
        return grouped;
      }
      const nowMs = deps.now ? deps.now() : Date.now();
      const rows = deps.listHeldReplies(requestIds ? { requestIds } : undefined);
      const accountCache = new Map<string, string | undefined>();
      const resolveAccount = (sessionKey: string): string | undefined => {
        if (accountCache.has(sessionKey)) {
          return accountCache.get(sessionKey);
        }
        let label: string | undefined;
        try {
          label = resolveCooldownAccountDisplayName({ entry: loadSessionEntry(sessionKey).entry });
        } catch {
          label = undefined;
        }
        accountCache.set(sessionKey, label);
        return label;
      };
      for (const row of rows) {
        const projected = toInboxHeldReply(row, { nowMs, resolveAccount });
        if (!projected) {
          continue;
        }
        const list = grouped.get(projected.requestId);
        if (list) {
          list.push(projected.reply);
        } else {
          grouped.set(projected.requestId, [projected.reply]);
        }
      }
      return grouped;
    },

    retryHeldReply: async (params) => {
      if (!deps.retryHeldReply) {
        return { retried: false };
      }
      return await deps.retryHeldReply(params);
    },

    discardHeldReply: async (params) => {
      if (!deps.discardHeldReply) {
        return { discarded: false };
      }
      return await deps.discardHeldReply(params);
    },

    settleHeldRepliesForEntry: async (params) => {
      if (!deps.settleHeldRepliesForEntry) {
        return 0;
      }
      return await deps.settleHeldRepliesForEntry(params);
    },

    recordCardResponse: (params) => recordInboxCardResponse(params),
  };
}
