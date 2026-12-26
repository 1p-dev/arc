import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { sessionPickedAccountId } from "../../agents/auth-profiles/session-picked-account.js";
import { resolveCompactionAccount } from "../../agents/compaction-account.js";
import {
  type CompactorFallbackResult,
  liveSessionCompactionDeps,
  requestSessionCompaction,
  type SessionCompactionOutcome,
} from "../../agents/compaction-request.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "../../agents/routing/active-pool.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { connectionCarriesOwnerAuthority } from "../../agents/session-owner-authority.js";
import { appSenderFields } from "../../apps/permissions/index.js";
import { normalizeThinkLevel } from "../../auto-reply/thinking.shared.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import {
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  updateSessionStoreEntry,
} from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../../sessions/turn-use-context.js";
import { damagedChatOf, damagedChatRefusal } from "../damaged-chat-refusal.js";
import { platformCallerSenderFields } from "../platform-caller.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { loadSessionEntry, resolveSessionModelRef } from "../session-utils.js";
import { resolveSessionStoreAgentId } from "../session-utils.lookup.js";
import { rejectReservedEngramSessionMutation } from "./reserved-engram-session.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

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

/** The operator's own "Compact now", on a connection carrying owner authority (`isOperatorCompactClient`). */
const OPERATORS_OWN_COMPACT: TurnUseContext = Object.freeze({ unattended: false, outside: false });

export type ChatCompactAnswer =
  | ({ ok: true; key: string } & AnsweredOutcome)
  | { ok: true; key: string; status: "started"; episodeId: string };

/**
 * Whether this `chat.compact` request came from the operator's own connection (an `operator.admin` session such as
 * the dashboard UI, or an owner app via `appActsAsOwner`), rather than an internal `operator.write` re-entry, a
 * non-owner app, or a harness API key. Only the operator's own request may use a sign-in account whose "Let my agents
 * use it" switch is off (`agents/compaction-account.ts`).
 */
function isOperatorCompactClient(client: GatewayRequestHandlerOptions["client"]): boolean {
  if (!client || client.internal?.apiKeyCaller) {
    return false;
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  return connectionCarriesOwnerAuthority({
    scopes,
    ...appSenderFields(client).ownerConnection,
    ...platformCallerSenderFields(client).ownerConnection,
  });
}

/** The separate compactor for this session, as `/compact` calls it, from the session's own record. */
async function compactWithSeparateCompactor(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agentId: string;
  entry: SessionEntry & { sessionId: string };
  sessionFile: string;
  storePath: string;
  episodeId: string;
  personsOwnChat: boolean;
  confirmedPins?: readonly string[];
}): Promise<CompactorFallbackResult> {
  const { cfg, entry, agentId } = params;
  const model = resolveSessionModelRef(cfg, entry, agentId);
  const agentDir = resolveAgentDir(cfg, agentId);
  const activePoolId = payingPoolIdOf(
    resolveActivePoolForContext({
      ...sessionRowPoolInput(entry),
      agentId,
      projectId: readSessionProjectId(params.sessionKey),
    }),
  );
  const pickedAccountId = sessionPickedAccountId({
    entry,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    agentDir,
    turn: { cfg, modelId: model.model, poolId: activePoolId },
  });
  const account = resolveCompactionAccount({
    cfg,
    entry,
    provider: model.provider,
    modelId: model.model,
    agentDir,
    personsOwnChat: params.personsOwnChat,
    ...(pickedAccountId ? { pickedAccountId } : {}),
    poolId: activePoolId,
    // The operator's own ask is attended and inside; any other caller names no turn, so it is judged as an unknown one
    // (from outside, fail closed; T-1206).
    ...(params.personsOwnChat ? {} : { turnContext: UNKNOWN_TURN_USE_CONTEXT }),
  });
  if ("skip" in account) {
    log.info(`evt=chat_compact_skipped reason=${account.skip} episode=${params.episodeId}`);
    return { ok: false, compacted: false, reason: account.skip };
  }
  const result = await compactEmbeddedPiSession({
    sessionId: entry.sessionId,
    sessionKey: params.sessionKey,
    allowGatewaySubagentBinding: true,
    groupId: entry.groupId,
    groupChannel: entry.groupChannel,
    groupSpace: entry.space,
    spawnedBy: entry.spawnedBy,
    sessionFile: params.sessionFile,
    workspaceDir: resolveAgentWorkspaceDir(cfg, agentId),
    agentDir,
    config: cfg,
    skillsSnapshot: entry.skillsSnapshot,
    provider: account.provider ?? model.provider,
    model: model.model,
    authProfileId: account.profileId,
    ...(account.allowedProfileIds ? { allowedProfileIds: account.allowedProfileIds } : {}),
    ...(account.operatorPickedModel ? { operatorPickedModel: true } : {}),
    ...(pickedAccountId ? { pickedAccountId } : {}),
    poolId: activePoolId,
    thinkLevel: normalizeThinkLevel(entry.thinkingLevel),
    trigger: "manual",
    // The turn its keys are judged by (T-1207), as its account pick above is: the operator's own ask on their verified
    // connection is inside and attended; any other caller is an unknown turn (outside, fail closed).
    turnContext: params.personsOwnChat ? OPERATORS_OWN_COMPACT : UNKNOWN_TURN_USE_CONTEXT,
    // Owner authority follows the calling connection (software and non-owner callers stay non-owner).
    senderIsOwner: params.personsOwnChat,
    operationId: params.episodeId,
    // The executor writes the episode's `requested` entry when it starts.
    requestSource: "user",
    ...(params.confirmedPins?.length ? { confirmedPins: params.confirmedPins } : {}),
  });
  return {
    ok: result.ok,
    compacted: result.ok && result.compacted,
    ...(result.result?.tokensAfter !== undefined ? { tokensAfter: result.result.tokensAfter } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  };
}

export const chatCompactHandlers: GatewayRequestHandlers = {
  "chat.compact": async ({ params, respond, client }) => {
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
    const loaded = loadSessionEntry(requestedKey);
    const damagedChat = damagedChatOf(loaded);
    if (damagedChat) {
      respond(false, undefined, damagedChatRefusal(damagedChat));
      return;
    }
    const { cfg, storePath, entry, canonicalKey, legacyKey } = loaded;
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
    const personsOwnChat = isOperatorCompactClient(client);
    const deps = liveSessionCompactionDeps({
      cfg,
      fallback: (episodeId, opts) =>
        compactWithSeparateCompactor({
          cfg,
          sessionKey: canonicalKey,
          agentId,
          entry: { ...entry, sessionId },
          sessionFile,
          storePath,
          episodeId,
          personsOwnChat,
          confirmedPins: opts?.confirmedPins,
        }),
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
