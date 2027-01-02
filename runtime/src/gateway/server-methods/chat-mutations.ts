import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveSessionLane } from "../../agents/pi-embedded-runner/lanes.js";
import { isAuthorizedSessionAgent } from "../../agents/session-agent-authority.js";
import { updateChat } from "../../chat-catalog/store.js";
import { publishSessionIndexUpdated } from "../../chat-catalog/title-cache.js";
import { createChatTranscriptPathUsagePatch, createChatUsageResetPatch } from "../../chat-catalog/types.js";
import {
  copySessionTokenUsage,
  createConservativeSessionTokenUsage,
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  hasKnownSessionProjectedInputTokens,
  resolveSessionProjectedInputTokens,
  SessionStore,
  type SessionEntry,
} from "../../config/sessions.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { inheritSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { applyCredentialRedaction, planCredentialRedaction } from "../../sessions/transcript-redaction.js";
import {
  applyDeletePlan,
  extractCoherentPath,
  indexTranscript,
  planDelete,
  writeHeaderOnly,
  writeRangesFromSource,
} from "../../sessions/transcript-tree.js";
import { refreshLastReply } from "../../sidebar/last-reply-store.js";
import { resolveExistingSessionTranscriptPath } from "../session-utils.fs.js";
import { loadSessionEntry } from "../session-utils.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import { harnessChatMutationRefusal } from "./harness-chat-mutation-refusal.js";
import type { GatewayRequestHandlers } from "./types.js";

type MutationTarget = {
  sessionKey: string;
  agentId: string;
  storePath: string;
  filePath: string;
  entry: NonNullable<ReturnType<typeof loadSessionEntry>["entry"]>;
};

function resolveMutationTarget(requestedSessionKey: string): MutationTarget | null {
  const loaded = loadSessionEntry(requestedSessionKey);
  const entry = loaded.entry;
  const sessionId = entry?.sessionId?.trim();
  if (!entry || !sessionId) {
    return null;
  }
  if (
    !isAuthorizedSessionAgent({
      cfg: loaded.cfg,
      sessionKey: requestedSessionKey,
      entry,
    })
  ) {
    return null;
  }

  const agentId = resolveAgentIdFromSessionKey(loaded.canonicalKey);
  const filePath = resolveExistingSessionTranscriptPath(sessionId, loaded.storePath, entry.sessionFile, agentId);
  if (!filePath) {
    return null;
  }

  return {
    sessionKey: loaded.canonicalKey,
    agentId,
    storePath: loaded.storePath,
    filePath,
    entry,
  };
}

const log = createSubsystemLogger("chat-mutations");

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) {
      return message;
    }
  }
  // A thrown string, or anything else without a usable `message`, still says
  // more than the fallback: "Failed to delete message" on its own leaves the
  // operator and whoever reads the report with nothing to go on.
  if (typeof error === "string" && error) {
    return error;
  }
  return fallback;
}

/**
 * Record why a mutation failed before answering the client.
 *
 * These handlers used to catch, flatten the error to a fixed sentence and
 * return it -- so an exception anywhere in the rewrite (indexing, planning,
 * the file rewrite, usage projection) reached the operator as "Failed to
 * delete message" and left no trace anywhere else. There was nothing to debug
 * from: not the message, not the type, not the stack.
 */
function logMutationFailure(method: string, sessionKey: string | undefined, error: unknown): void {
  log.error(`${method} failed`, {
    sessionKey,
    errorType: error?.constructor?.name ?? typeof error,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
}

async function createRewrittenTranscriptUsage(
  entry: SessionEntry,
  filePath: string,
  selectedPathConservativeInputTokens?: number,
): Promise<Partial<SessionEntry>> {
  // Rewind and finite fork can select an older sibling path across a compaction,
  // so the current leaf's post-compaction snapshot is not a safe bound. Prefer
  // the selected path's compaction-aware bound. Delete is shrink-only because
  // compaction entries are protected; legacy paths without a measurement retain
  // the conservative current projection. Never add retained bytes to a known
  // projection.
  if (
    typeof selectedPathConservativeInputTokens === "number" &&
    Number.isFinite(selectedPathConservativeInputTokens) &&
    selectedPathConservativeInputTokens >= 0
  ) {
    return createConservativeSessionTokenUsage({}, Math.floor(selectedPathConservativeInputTokens));
  }
  const transcriptBytes = hasKnownSessionProjectedInputTokens(entry) ? 0 : (await fs.stat(filePath)).size;
  return createConservativeSessionTokenUsage(entry, transcriptBytes);
}

async function persistRewrittenTranscriptUsage(
  target: MutationTarget,
  selectedPathConservativeInputTokens?: number,
): Promise<number> {
  const usage = await createRewrittenTranscriptUsage(
    target.entry,
    target.filePath,
    selectedPathConservativeInputTokens,
  );
  await SessionStore.mutate(target.storePath, target.sessionKey, (existing) =>
    existing ? { ...existing, ...usage } : undefined,
  );
  return resolveSessionProjectedInputTokens({ ...target.entry, ...usage });
}

/**
 * Read the chat's last reply again after its transcript was rewritten, then tell
 * the open lists. Called in a `finally`: a failure in the steps after the rewrite
 * must not leave words in a list that are no longer in the chat.
 */
async function announceRewrite(
  target: MutationTarget,
  action: "message_delete" | "message_redact" | "rewind",
): Promise<void> {
  await refreshLastReply({
    sessionKey: target.sessionKey,
    agentId: target.agentId,
    transcriptPath: target.filePath,
  });
  publishSessionIndexUpdated(target.sessionKey, { action });
}

export const chatMutationHandlers: GatewayRequestHandlers = {
  "chat.fork": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may fork a chat." });
      return;
    }
    const p = params as {
      sourceSessionKey?: string;
      /** Keep entries with seq <= transcriptSeq (default: all). */
      transcriptSeq?: number;
      /** @deprecated Legacy positional count. Use transcriptSeq instead. */
      messageCount?: number;
    };
    const { sourceSessionKey } = p;
    if (!sourceSessionKey) {
      respond(false, { error: "missing sourceSessionKey", message: "sourceSessionKey is required." });
      return;
    }

    const cutoffSeq = typeof p.transcriptSeq === "number" && p.transcriptSeq > 0 ? p.transcriptSeq : Infinity;
    const { canonicalKey: laneKey, entry: sourceEntry } = loadSessionEntry(sourceSessionKey);
    const harnessRefusal = harnessChatMutationRefusal(laneKey, sourceEntry);
    if (harnessRefusal) {
      respond(false, harnessRefusal);
      return;
    }

    try {
      await enqueueCommandInLane(resolveSessionLane(laneKey), async () => {
        const source = resolveMutationTarget(sourceSessionKey);
        if (!source) {
          respond(false, {
            error: "source_not_found",
            message: "Could not locate source transcript.",
          });
          return;
        }

        const extract = await extractCoherentPath(source.filePath, cutoffSeq);
        if (!extract.targetFound || extract.pathRanges.length === 0) {
          respond(false, {
            error: "empty_transcript",
            message: "Source transcript has no messages to fork at that point.",
          });
          return;
        }
        if (!extract.reachedRoot) {
          respond(false, {
            error: "incoherent_history",
            message:
              "Can't fork here: the history before this point is detached from the start of the conversation. This happens across a compaction or branch boundary -- pick a message that's on the main thread.",
          });
          return;
        }

        const newSessionId = randomUUID();
        const newSessionKey = `agent:${source.agentId}:aa:${randomUUID()}`;
        const sessionsDir = path.dirname(source.storePath);
        await fs.mkdir(sessionsDir, { recursive: true });
        const newFile = path.join(sessionsDir, `${newSessionId}.jsonl`);
        const sourcePlayerOneSessionVersion =
          source.entry.playerOneSessionVersion === CURRENT_PLAYER_ONE_SESSION_VERSION
            ? CURRENT_PLAYER_ONE_SESSION_VERSION
            : undefined;
        const baseHeader = extract.header ?? {
          type: "session",
          version: 3,
        };
        const newHeader: Record<string, unknown> = {
          ...baseHeader,
          type: "session",
          id: newSessionId,
          parentSession: source.filePath,
        };
        if (sourcePlayerOneSessionVersion !== undefined) {
          newHeader.playerOneSessionVersion = sourcePlayerOneSessionVersion;
        } else {
          delete newHeader.playerOneSessionVersion;
        }

        await writeRangesFromSource({
          sourceFile: source.filePath,
          destination: newFile,
          headerLine: JSON.stringify(newHeader),
          ranges: extract.pathRanges,
          inPlace: false,
        });

        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const sourceProjectedTokens = resolveSessionProjectedInputTokens(source.entry);
        const selectedPathMatchesSource =
          !extract.hasMeasuredProjection ||
          extract.conservativeProjectedInputTokens === undefined ||
          extract.conservativeProjectedInputTokens === sourceProjectedTokens;
        const copiesSourceUsage =
          cutoffSeq === Infinity && hasKnownSessionProjectedInputTokens(source.entry) && selectedPathMatchesSource;
        const forkUsage = copiesSourceUsage
          ? copySessionTokenUsage(source.entry)
          : await createRewrittenTranscriptUsage(source.entry, newFile, extract.conservativeProjectedInputTokens);
        const forkProjectedTokens = resolveSessionProjectedInputTokens({
          ...source.entry,
          ...forkUsage,
        });
        await SessionStore.upsert(source.storePath, newSessionKey, {
          sessionId: newSessionId,
          ...(sourcePlayerOneSessionVersion !== undefined
            ? { playerOneSessionVersion: sourcePlayerOneSessionVersion }
            : {}),
          sessionFile: newFile,
          updatedAt: nowMs,
          label: source.entry.label ? `Fork of ${source.entry.label}` : undefined,
          ...forkUsage,
        });

        const forkTitle = source.entry.title ? `Fork of ${source.entry.title}` : "Forked chat";
        await SessionStore.setTitle(source.storePath, newSessionKey, forkTitle, "system", {
          publish: false,
        });
        const sourceProjectId = inheritSessionProjectId(source.sessionKey, newSessionKey);
        updateChat(newSessionKey, {
          usageSchemaVersion:
            sourcePlayerOneSessionVersion === CURRENT_PLAYER_ONE_SESSION_VERSION
              ? CURRENT_PLAYER_ONE_SESSION_VERSION
              : 0,
          messageCount: extract.messageCount,
          ...createChatUsageResetPatch(),
          ...createChatTranscriptPathUsagePatch(
            copiesSourceUsage ? forkProjectedTokens : (extract.projectedInputTokens ?? forkProjectedTokens),
          ),
          lastTextAt: now,
          updatedAt: now,
        });
        await refreshLastReply({ sessionKey: newSessionKey, agentId: source.agentId, transcriptPath: newFile });
        publishSessionIndexUpdated(newSessionKey, {
          action: "fork",
          projectId: sourceProjectId,
        });

        respond(true, {
          sessionKey: newSessionKey,
          sessionId: newSessionId,
          projectId: sourceProjectId,
          title: forkTitle,
          messagesCopied: extract.messageCount,
        });
      });
    } catch (error) {
      logMutationFailure("chat.fork", sourceSessionKey, error);
      respond(false, { message: errorMessage(error, "Failed to fork chat") });
    }
  },

  "chat.deleteMessage": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may delete chat messages." });
      return;
    }
    const p = params as {
      sessionKey?: string;
      /** Transcript seq number(s) to delete. */
      transcriptSeqs?: number[];
      /** @deprecated Legacy 1-based positional index. Use transcriptSeqs instead. */
      messageIndex?: number;
    };
    const { sessionKey } = p;
    const seqsToRemove = new Set(
      Array.isArray(p.transcriptSeqs) && p.transcriptSeqs.length > 0
        ? p.transcriptSeqs
        : typeof p.messageIndex === "number" && p.messageIndex >= 1
          ? [p.messageIndex]
          : [],
    );
    if (!sessionKey || seqsToRemove.size === 0) {
      respond(false, { error: "sessionKey and transcriptSeqs (non-empty) are required" });
      return;
    }

    const { canonicalKey: laneKey, entry: deleteEntry } = loadSessionEntry(sessionKey);
    const harnessRefusal = harnessChatMutationRefusal(laneKey, deleteEntry);
    if (harnessRefusal) {
      respond(false, harnessRefusal);
      return;
    }
    try {
      await enqueueCommandInLane(resolveSessionLane(laneKey), async () => {
        const target = resolveMutationTarget(sessionKey);
        if (!target) {
          respond(false, {
            error: "session_not_found",
            message: "Could not locate transcript.",
          });
          return;
        }

        const plan = planDelete(await indexTranscript(target.filePath), seqsToRemove);
        if (!plan.ok) {
          if (plan.error === "no_match") {
            respond(false, {
              error: "message_not_found",
              message: "No matching transcript entries found.",
            });
          } else if (plan.error === "compaction_protected") {
            respond(false, {
              error: "compaction_protected",
              message:
                "A compaction boundary or the start of its retained trail can't be deleted because the remaining conversation depends on it. Rewind to an earlier message instead.",
            });
          } else {
            respond(false, {
              error: "incoherent_result",
              message:
                "Can't delete that here: it would detach the rest of the conversation from its start. Try deleting a different message.",
            });
          }
          return;
        }

        await applyDeletePlan(target.filePath, plan);
        const remaining = plan.totalMessageCount - plan.removedMessageCount;
        try {
          const selectedPath = await extractCoherentPath(target.filePath, Infinity);
          const selectedDisplayTokens = selectedPath.targetFound // secret-scan-ok -- numeric token projection
            ? selectedPath.projectedInputTokens
            : 0;
          const selectedConservativeTokens = selectedPath.targetFound // secret-scan-ok -- numeric token projection
            ? selectedPath.conservativeProjectedInputTokens
            : 0;
          const projectedTokens = await persistRewrittenTranscriptUsage(target, selectedConservativeTokens);
          updateChat(target.sessionKey, {
            messageCount: remaining,
            ...createChatTranscriptPathUsagePatch(selectedDisplayTokens ?? projectedTokens),
            updatedAt: new Date().toISOString(),
          });
        } finally {
          await announceRewrite(target, "message_delete");
        }
        respond(true, { ok: true, messagesRemaining: remaining });
      });
    } catch (error) {
      logMutationFailure("chat.deleteMessage", sessionKey, error);
      respond(false, { message: errorMessage(error, "Failed to delete message") });
    }
  },

  /**
   * Remediate a transcript that holds one of the gateway's own credential
   * values (local-ai #7). A dry run is the default: it reports which entries
   * hold which variable NAMES and how many times, and changes nothing. With
   * `apply: true` the matched lines are rewritten with `[REDACTED:NAME]`
   * markers; ids, parents and sequence are kept, so locators stay valid. No
   * value is ever read from the caller, returned, or logged.
   */
  "chat.redactCredentials": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may redact chat transcripts." });
      return;
    }
    const p = params as { sessionKey?: string; apply?: boolean };
    const { sessionKey } = p;
    const apply = p.apply === true;
    if (!sessionKey) {
      respond(false, { error: "sessionKey is required" });
      return;
    }

    const laneKey = loadSessionEntry(sessionKey).canonicalKey;
    try {
      await enqueueCommandInLane(resolveSessionLane(laneKey), async () => {
        const target = resolveMutationTarget(sessionKey);
        if (!target) {
          respond(false, { error: "session_not_found", message: "Could not locate transcript." });
          return;
        }
        const plan = apply
          ? await applyCredentialRedaction(target.filePath)
          : await planCredentialRedaction(target.filePath);
        if (apply && plan.entries.length > 0) {
          try {
            updateChat(target.sessionKey, { updatedAt: new Date().toISOString() });
          } finally {
            await announceRewrite(target, "message_redact");
          }
        }
        respond(true, {
          ok: true,
          dryRun: !apply,
          rewritten: apply && plan.entries.length > 0,
          searched: plan.searched.length,
          matchedEntries: plan.entries.length,
          countsByName: plan.countsByName,
          entries: plan.entries,
          ...(plan.searched.length === 0
            ? { note: "The gateway holds no credential-named variables, so there is nothing to look for." }
            : {}),
        });
      });
    } catch (error) {
      logMutationFailure("chat.redactCredentials", sessionKey, error);
      respond(false, { message: errorMessage(error, "Failed to redact credentials") });
    }
  },

  "chat.rewind": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may rewind a chat." });
      return;
    }
    const p = params as {
      sessionKey?: string;
      /** Keep entries with seq <= transcriptSeq. Zero keeps only the header. */
      transcriptSeq?: number;
      /** @deprecated Legacy 1-based positional index. Use transcriptSeq instead. */
      messageIndex?: number;
    };
    const { sessionKey } = p;
    const cutoffSeq =
      typeof p.transcriptSeq === "number" ? p.transcriptSeq : typeof p.messageIndex === "number" ? p.messageIndex : -1;
    if (!sessionKey || cutoffSeq < 0) {
      respond(false, { error: "sessionKey and transcriptSeq (>= 0) are required" });
      return;
    }

    const { canonicalKey: laneKey, entry: rewindEntry } = loadSessionEntry(sessionKey);
    const harnessRefusal = harnessChatMutationRefusal(laneKey, rewindEntry);
    if (harnessRefusal) {
      respond(false, harnessRefusal);
      return;
    }
    try {
      await enqueueCommandInLane(resolveSessionLane(laneKey), async () => {
        const target = resolveMutationTarget(sessionKey);
        if (!target) {
          respond(false, {
            error: "session_not_found",
            message: "Could not locate transcript.",
          });
          return;
        }

        const extract = await extractCoherentPath(target.filePath, cutoffSeq === 0 ? -1 : cutoffSeq);
        if (!extract.headerLine) {
          respond(false, {
            error: "no_header",
            message: "Transcript has no session header to rewind onto.",
          });
          return;
        }

        if (cutoffSeq === 0 || (!extract.targetFound && extract.steppedOffStart)) {
          await writeHeaderOnly(target.filePath, extract.headerLine);
          try {
            const projectedTokens = await persistRewrittenTranscriptUsage(target, 0);
            updateChat(target.sessionKey, {
              messageCount: 0,
              ...createChatTranscriptPathUsagePatch(projectedTokens),
              updatedAt: new Date().toISOString(),
            });
          } finally {
            await announceRewrite(target, "rewind");
          }
          respond(true, {
            ok: true,
            messagesRemoved: extract.totalMessageCount,
            messagesRemaining: 0,
          });
          return;
        }

        if (!extract.targetFound) {
          respond(true, {
            ok: true,
            messagesRemoved: 0,
            messagesRemaining: extract.totalMessageCount,
          });
          return;
        }
        if (!extract.reachedRoot) {
          respond(false, {
            error: "incoherent_history",
            message:
              "Can't rewind here: the history before this point is detached from the start of the conversation. This happens across a compaction or branch boundary -- pick a message that's on the main thread.",
          });
          return;
        }

        await writeRangesFromSource({
          sourceFile: target.filePath,
          destination: target.filePath,
          headerLine: extract.headerLine,
          ranges: extract.pathRanges,
          inPlace: true,
        });

        const remaining = extract.messageCount;
        const removedCount = Math.max(0, extract.totalMessageCount - remaining);
        try {
          const projectedTokens = await persistRewrittenTranscriptUsage(
            target,
            extract.conservativeProjectedInputTokens,
          );
          updateChat(target.sessionKey, {
            messageCount: remaining,
            ...createChatTranscriptPathUsagePatch(extract.projectedInputTokens ?? projectedTokens),
            updatedAt: new Date().toISOString(),
          });
        } finally {
          await announceRewrite(target, "rewind");
        }
        respond(true, {
          ok: true,
          messagesRemoved: removedCount,
          messagesRemaining: remaining,
        });
      });
    } catch (error) {
      logMutationFailure("chat.rewind", sessionKey, error);
      respond(false, { message: errorMessage(error, "Failed to rewind chat") });
    }
  },
};
