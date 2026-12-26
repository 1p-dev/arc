import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { formatPinnedMissingExtensionRefusal } from "../../agents/auth-profiles/extension-ready.js";
import { sessionPickedAccountId } from "../../agents/auth-profiles/session-picked-account.js";
import { resolveCompactionAccount } from "../../agents/compaction-account.js";
import {
  ACCOUNT_POOLS_UNREADABLE_REASON,
  liveSessionCompactionDeps,
  requestSessionCompaction,
} from "../../agents/compaction-request.js";
import { isNeedlessCompactionSkip } from "../../agents/compaction-status.js";
import { isPersonsOwnChatTurn } from "../../agents/harness-permissions/index.js";
import { formatCompactionFailureReason } from "../../agents/pi-embedded-helpers.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded.js";
import { resolveActivePoolForContext, sessionRowPoolInput } from "../../agents/routing/active-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { poolRefusalMessageForAudience } from "../../agents/routing/router.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveSessionFilePath, resolveSessionFilePathOptions } from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { handCommandToHarness } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";
import { commandFailureText } from "./failure-reply.js";
import { stripMentions, stripStructuralPrefixes } from "./mentions.js";
import { readMessageTurnOrigin } from "./message-turn-origin.js";
import { incrementCompactionCount } from "./session-updates.js";

/**
 * Compaction outcomes that are harmless no-ops rather than real failures: a
 * duplicate request blocked by the recency guard, an already-small session, or
 * nothing left to compact. These read as "skipped", not "failed", by the one
 * rule the chat and the settings modal read too (isNeedlessCompactionSkip).
 */
function isBenignCompactionSkip(reason: string): boolean {
  return reason.trim().length > 0 && isNeedlessCompactionSkip(reason);
}

function extractCompactInstructions(params: {
  rawBody?: string;
  ctx: import("../templating.js").MsgContext;
  cfg: PlayerOneConfig;
  agentId?: string;
  isGroup: boolean;
}): string | undefined {
  const raw = stripStructuralPrefixes(params.rawBody ?? "");
  const stripped = params.isGroup ? stripMentions(raw, params.ctx, params.cfg, params.agentId) : raw;
  const trimmed = stripped.trim();
  if (!trimmed) {
    return undefined;
  }
  const lowered = trimmed.toLowerCase();
  const prefix = lowered.startsWith("/compact") ? "/compact" : null;
  if (!prefix) {
    return undefined;
  }
  let rest = trimmed.slice(prefix.length).trimStart();
  if (rest.startsWith(":")) {
    rest = rest.slice(1).trimStart();
  }
  return rest.length ? rest : undefined;
}

export const handleCompactCommand: CommandHandler = async (params) => {
  const compactRequested =
    params.command.commandBodyNormalized === "/compact" || params.command.commandBodyNormalized.startsWith("/compact ");
  if (!compactRequested) {
    return null;
  }
  const handedOver = handCommandToHarness(params);
  if (handedOver) {
    return handedOver;
  }
  if (!params.command.isAuthorizedSender) {
    logVerbose(`Ignoring /compact from unauthorized sender: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false };
  }
  const failed = (shown: string, reason = shown) => ({
    shouldContinue: false,
    reply: { text: commandFailureText(params, { shown, reason, runId: params.opts?.runId }) },
  });
  if (!params.sessionEntry?.sessionId) {
    return failed("⚙️ Compaction unavailable (missing session id).");
  }
  if (params.missingExtensionPin) {
    return failed(
      `⚙️ Compaction unavailable: ${formatPinnedMissingExtensionRefusal(params.missingExtensionPin.credential)}`,
    );
  }
  const sessionId = params.sessionEntry.sessionId;
  const sessionEntry = params.sessionEntry;
  const customInstructions = extractCompactInstructions({
    rawBody: params.ctx.CommandBody ?? params.ctx.RawBody ?? params.ctx.Body,
    ctx: params.ctx,
    cfg: params.cfg,
    agentId: params.agentId,
    isGroup: params.isGroup,
  });
  const sessionFile = resolveSessionFilePath(
    sessionId,
    sessionEntry,
    resolveSessionFilePathOptions({
      agentId: params.agentId,
      storePath: params.storePath,
    }),
  );
  // The adapter's whole job: translate a typed command into ONE call on the
  // compaction service (agents/compaction-request.ts). With a turn running the
  // request joins it at its next seam, so the turn is no longer stopped; with
  // none, a run that only compacts makes the cache-reusing call. The separate
  // compactor is the fallback when that run makes no compaction, and the one
  // compactor that applies summary instructions.
  const outcome = await requestSessionCompaction(
    {
      sessionKey: params.sessionKey,
      sessionId,
      source: "user",
      ...(params.command.senderId ? { requestedBy: params.command.senderId } : {}),
      ...(customInstructions ? { instructions: customInstructions } : {}),
    },
    liveSessionCompactionDeps({
      cfg: params.cfg,
      fallback: async (episodeId, opts) => {
        const agentDir =
          params.agentDir ?? resolveAgentDir(params.cfg, params.agentId ?? resolveDefaultAgentId(params.cfg));
        const turnOrigin = readMessageTurnOrigin({
          sessionKey: params.sessionKey,
          ctx: params.ctx,
          sender: params.command,
        });
        const turnEntry = params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {};
        const personsOwnChat = isPersonsOwnChatTurn(turnOrigin, turnEntry);
        const activePoolId = payingPoolIdOf(
          resolveActivePoolForContext({
            ...sessionRowPoolInput(sessionEntry),
            agentId: params.agentId,
            projectId: readSessionProjectId(params.sessionKey),
          }),
        );
        const pickedAccountId = sessionPickedAccountId({
          entry: sessionEntry,
          sessionKey: params.sessionKey,
          ...(params.ctx.ParentSessionKey ? { parentSessionKey: params.ctx.ParentSessionKey } : {}),
          storePath: params.storePath,
          agentDir,
          turn: { cfg: params.cfg, modelId: params.model, poolId: activePoolId },
        });
        const account = resolveCompactionAccount({
          cfg: params.cfg,
          entry: sessionEntry,
          provider: params.provider,
          modelId: params.model,
          agentDir,
          personsOwnChat,
          ...(pickedAccountId ? { pickedAccountId } : {}),
          poolId: activePoolId,
          // What the turn asking is, for the accounts it may use (T-1206).
          turnContext: turnUseContext(turnOrigin, turnEntry),
        });
        if ("skip" in account) {
          logVerbose(`Skipping /compact separate compactor: reason=${account.skip} episode=${episodeId}`);
          return { ok: false, compacted: false, reason: account.skip };
        }
        const result = await compactEmbeddedPiSession({
          sessionId,
          sessionKey: params.sessionKey,
          allowGatewaySubagentBinding: true,
          messageChannel: params.command.channel,
          groupId: sessionEntry.groupId,
          groupChannel: sessionEntry.groupChannel,
          groupSpace: sessionEntry.space,
          spawnedBy: sessionEntry.spawnedBy,
          sessionFile,
          workspaceDir: params.workspaceDir,
          agentDir: params.agentDir,
          config: params.cfg,
          skillsSnapshot: sessionEntry.skillsSnapshot,
          provider: account.provider ?? params.provider,
          model: params.model,
          authProfileId: account.profileId,
          ...(account.allowedProfileIds ? { allowedProfileIds: account.allowedProfileIds } : {}),
          ...(account.operatorPickedModel ? { operatorPickedModel: true } : {}),
          ...(pickedAccountId ? { pickedAccountId } : {}),
          poolId: activePoolId,
          thinkLevel: params.resolvedThinkLevel ?? (await params.resolveDefaultThinkingLevel()),
          bashElevated: {
            enabled: false,
            allowed: false,
            defaultLevel: "off",
          },
          customInstructions,
          trigger: "manual",
          senderIsOwner: params.command.senderIsOwner,
          ownerNumbers: params.command.ownerList.length > 0 ? params.command.ownerList : undefined,
          operationId: episodeId,
          // The executor writes the episode's `requested` entry when it starts.
          requestSource: "user",
          ...(params.command.senderId ? { requestedBy: params.command.senderId } : {}),
          ...(opts?.confirmedPins?.length ? { confirmedPins: opts.confirmedPins } : {}),
        });
        return {
          ok: result.ok,
          compacted: result.ok && result.compacted,
          ...(result.result?.tokensAfter !== undefined ? { tokensAfter: result.result.tokensAfter } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
        };
      },
      onCompacted: async (tokensAfter) => {
        await incrementCompactionCount({
          sessionEntry,
          sessionStore: params.sessionStore,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
          // Update token counts after compaction
          tokensAfter,
        });
      },
    }),
  );

  if (outcome.status === "joined") {
    // A second /compact while one is running joins that episode rather than
    // stacking a rival compaction. The person is told which one they joined,
    // not that nothing happened.
    return {
      shouldContinue: false,
      reply: { text: "⚙️ Compaction already running." },
    };
  }
  // A compaction that ran, joined the running turn, or was skipped for a
  // benign reason (a duplicate request the recency guard rejected, a session
  // already small, nothing left to compact), answers nothing visible. The
  // durable lifecycle entries are the record: the episode in the thread shows
  // the outcome, and the completed entry carries the model's instruction to
  // continue. The "Compacted (a -> b) • Context ..." line this used to inject,
  // and the copy of it prefixed to the next prompt as a system event, were a
  // second notice nobody needed -- and its context limit came from a different
  // resolver than the run's, so it read 200k on a 1M-window session. Operator
  // ruling 2026-09-16. Only a real failure gets a sentence, because nothing
  // else tells the person it did not happen; the failure's raw provider error
  // (a 429 JSON blob, say) is humanised so the person sees prose rather than
  // leaked JSON.
  // A compactor that ran and declined (a base prompt past the window, say)
  // wrote its own skipped entry, which words it in the thread: no second notice.
  if (
    outcome.status !== "not_compacted" ||
    outcome.benign ||
    outcome.declined ||
    isBenignCompactionSkip(outcome.reason)
  ) {
    return { shouldContinue: false };
  }
  if (outcome.reason === ACCOUNT_POOLS_UNREADABLE_REASON) {
    const origin = readMessageTurnOrigin({ sessionKey: params.sessionKey, ctx: params.ctx, sender: params.command });
    const { outside } = turnUseContext(
      origin,
      params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {},
    );
    const refusal = poolRefusalMessageForAudience(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL, outside);
    return failed(`⚙️ Compaction failed: ${refusal}`, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
  }
  const rawReason = outcome.reason.trim();
  const reason = rawReason ? formatCompactionFailureReason(rawReason) : undefined;
  return failed(reason ? `⚙️ Compaction failed: ${reason}` : "⚙️ Compaction failed.");
};
