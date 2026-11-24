import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import {
  liveSessionCompactionDeps,
  requestSessionCompaction,
  type SessionCompactionOutcome,
} from "../../agents/compaction-request.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded.js";
import { normalizeThinkLevel } from "../../auto-reply/thinking.shared.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import {
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveSessionAccount } from "../../sessions/session-account.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry, resolveSessionModelRef } from "../session-utils.js";
import { resolveSessionStoreAgentId } from "../session-utils.lookup.js";
import { rejectReservedEngramSessionMutation } from "./reserved-engram-session.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `chat.compact`: "Compact now" (private-repo/1p/plans/session-compaction-strategies/sections/05-outside-a-live-turn.md).
 *
 * One call on the compaction service (agents/compaction-request.ts): with a
 * turn running, the compaction joins it at its next seam; with none, a run
 * that only compacts makes the cache-reusing call; with one under way, the
 * request joins it. It answers as soon as the request is placed, with what
 * became of it or `started` and the episode, since a compaction can take
 * minutes; the chat shows the episode from its entries, and hears its end,
 * with the outcome, as `chat.compaction.end` for the same episode
 * (agents/compaction-activity.ts).
 *
 * It replaced `sessions.compact`, which cut the transcript file to a number of
 * lines and made no summary.
 */

const log = createSubsystemLogger("gateway/chat-compact");

const PARAM_FIELDS = new Set(["sessionKey"]);

/** What the answer says of an outcome: everything but the summary call's usage, which is for the log and usage.db. */
type AnsweredOutcome =
  | Exclude<SessionCompactionOutcome, { status: "compacted" }>
  | Omit<Extract<SessionCompactionOutcome, { status: "compacted" }>, "usage">;

function answeredOutcome(outcome: SessionCompactionOutcome): AnsweredOutcome {
  if (outcome.status !== "compacted") {
    return outcome;
  }
  const { usage: _usage, ...rest } = outcome;
  return rest;
}

export type ChatCompactAnswer =
  | ({ ok: true; key: string } & AnsweredOutcome)
  | { ok: true; key: string; status: "started"; episodeId: string };

/**
 * The account the separate compactor names: the session's own (`sessions/session-account.ts`), so a spawned session,
 * which has no override, does not compact on whichever account is first free. A named account skips the order and its
 * cooldowns (`getApiKeyForModel`), so one the session only recorded (its pin, its last request) is named only while
 * it is still in the order and not resting; otherwise none is, and the compactor picks as it always did. An override
 * is the session's chosen account and is passed as it always was.
 */
function compactionAccount(params: {
  cfg: PlayerOneConfig;
  entry: SessionEntry;
  provider: string | undefined;
  agentDir: string;
}): string | undefined {
  const { provider } = params;
  const account = resolveSessionAccount(params.entry, provider);
  if (!account || account.source === "override-user" || account.source === "override-auto") {
    return account?.profileId;
  }
  if (!provider) {
    return undefined;
  }
  try {
    const store = ensureAuthProfileStore(params.agentDir);
    const order = resolveAuthProfileOrder({ cfg: params.cfg, store, provider, routableFor: "chat" });
    return order.includes(account.profileId) && !isProfileInCooldown(store, account.profileId)
      ? account.profileId
      : undefined;
  } catch (error) {
    log.warn(`evt=chat_compact_account_unread error=${error instanceof Error ? error.name : typeof error}`);
    return undefined;
  }
}

/** The separate compactor for this session, as `/compact` calls it, from the session's own record. */
function compactWithSeparateCompactor(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agentId: string;
  entry: SessionEntry & { sessionId: string };
  sessionFile: string;
  episodeId: string;
}) {
  const { cfg, entry, agentId } = params;
  const model = resolveSessionModelRef(cfg, entry, agentId);
  return compactEmbeddedPiSession({
    sessionId: entry.sessionId,
    sessionKey: params.sessionKey,
    allowGatewaySubagentBinding: true,
    groupId: entry.groupId,
    groupChannel: entry.groupChannel,
    groupSpace: entry.space,
    spawnedBy: entry.spawnedBy,
    sessionFile: params.sessionFile,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    agentDir: resolveAgentDir(cfg, agentId),
    config: cfg,
    skillsSnapshot: entry.skillsSnapshot,
    provider: model.provider,
    model: model.model,
    authProfileId: compactionAccount({ cfg, entry, provider: model.provider, agentDir: resolveAgentDir(cfg, agentId) }),
    thinkLevel: normalizeThinkLevel(entry.thinkingLevel),
    trigger: "manual",
    // The operator's own request, on a connection the method's scope admitted.
    senderIsOwner: true,
    operationId: params.episodeId,
    // The executor writes the episode's `requested` entry when it starts.
    requestSource: "user",
  });
}

export const chatCompactHandlers: GatewayRequestHandlers = {
  "chat.compact": async ({ params, respond }) => {
    const unexpected = Object.keys(params).find((field) => !PARAM_FIELDS.has(field));
    const requestedKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
    if (unexpected || !requestedKey) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          unexpected
            ? `invalid chat.compact params: unexpected field ${unexpected}`
            : "sessionKey must be a non-empty string",
        ),
      );
      return;
    }
    // An Engram session's transcript is the memory system's, and read-only here.
    if (rejectReservedEngramSessionMutation({ sessionKey: requestedKey, config: loadConfig(), respond })) {
      return;
    }
    const { cfg, storePath, entry, canonicalKey, legacyKey } = loadSessionEntry(requestedKey);
    const sessionId = entry?.sessionId;
    if (!entry || !sessionId) {
      // Nothing to compact, and no episode: a quiet answer, not a failure.
      respond(true, { ok: true, key: canonicalKey, status: "not_compacted", reason: "no_session", benign: true });
      return;
    }
    const agentId = resolveSessionStoreAgentId(cfg, canonicalKey);
    const sessionFile = resolveSessionFilePath(sessionId, entry, resolveSessionFilePathOptions({ agentId, storePath }));
    let answered = false;
    const answer = (payload: ChatCompactAnswer) => {
      if (!answered) {
        answered = true;
        respond(true, payload);
      }
    };
    const deps = liveSessionCompactionDeps({
      fallback: async (episodeId) => {
        const result = await compactWithSeparateCompactor({
          cfg,
          sessionKey: canonicalKey,
          agentId,
          entry: { ...entry, sessionId },
          sessionFile,
          episodeId,
        });
        return {
          ok: result.ok,
          compacted: result.ok && result.compacted,
          ...(result.result?.tokensAfter !== undefined ? { tokensAfter: result.result.tokensAfter } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
        };
      },
      // A compaction like any other: whatever counts them (context_search
      // tells a session how to read its results again after one) sees it.
      onCompacted: async () => {
        await updateSessionStoreEntry({
          storePath,
          sessionKey: legacyKey ?? canonicalKey,
          update: async (current) => ({ compactionCount: (current.compactionCount ?? 0) + 1, updatedAt: Date.now() }),
        });
      },
    });
    try {
      const outcome = await requestSessionCompaction(
        {
          sessionKey: canonicalKey,
          aliasKeys: [requestedKey, ...(legacyKey ? [legacyKey] : [])],
          sessionId,
          source: "user",
        },
        { ...deps, onStarted: (episodeId) => answer({ ok: true, key: canonicalKey, status: "started", episodeId }) },
      );
      answer({ ok: true, key: canonicalKey, ...answeredOutcome(outcome) });
    } catch (error) {
      log.warn(`evt=chat_compact_failed error=${error instanceof Error ? error.name : typeof error}`);
      if (!answered) {
        answered = true;
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The compaction could not be started."));
      }
    }
  },
};
