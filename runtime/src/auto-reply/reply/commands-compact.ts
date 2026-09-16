import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { recordCompactionRequest, releaseCompactionRequest } from "../../agents/compaction-service.js";
import { formatCompactionFailureReason } from "../../agents/pi-embedded-helpers.js";
import {
  abortEmbeddedPiRun,
  compactEmbeddedPiSession,
  isEmbeddedPiRunActive,
  waitForEmbeddedPiRunEnd,
} from "../../agents/pi-embedded.js";
import type { EasyConfig } from "../../config/config.js";
import {
  resolveFreshSessionTotalTokens,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
} from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { formatContextUsageShort, formatTokenCount } from "../status.js";
import type { CommandHandler } from "./commands-types.js";
import { stripMentions, stripStructuralPrefixes } from "./mentions.js";
import { incrementCompactionCount } from "./session-updates.js";

/**
 * Compaction outcomes that are harmless no-ops rather than real failures: a
 * duplicate request blocked by the recency guard, an already-small session, or
 * nothing left to compact. These should read as "skipped", not "failed".
 */
function isBenignCompactionSkip(reason?: string): boolean {
  const text = (reason ?? "").trim().toLowerCase();
  if (!text) {
    return false;
  }
  return text.includes("already compacted") || text.includes("nothing to compact") || text.includes("below threshold");
}

function extractCompactInstructions(params: {
  rawBody?: string;
  ctx: import("../templating.js").MsgContext;
  cfg: EasyConfig;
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
  if (!params.command.isAuthorizedSender) {
    logVerbose(`Ignoring /compact from unauthorized sender: ${params.command.senderId || "<unknown>"}`);
    return { shouldContinue: false };
  }
  if (!params.sessionEntry?.sessionId) {
    return {
      shouldContinue: false,
      reply: { text: "⚙️ Compaction unavailable (missing session id)." },
    };
  }
  const sessionId = params.sessionEntry.sessionId;
  if (isEmbeddedPiRunActive(sessionId)) {
    abortEmbeddedPiRun(sessionId);
    await waitForEmbeddedPiRunEnd(sessionId, 15_000);
  }
  const authProfileId = await resolveSessionAuthProfileOverride({
    cfg: params.cfg,
    provider: params.provider,
    agentDir: params.agentDir ?? resolveAgentDir(params.cfg, params.agentId ?? resolveDefaultAgentId(params.cfg)),
    sessionEntry: params.sessionEntry,
    sessionStore: params.sessionStore,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    isNewSession: false,
  });
  const customInstructions = extractCompactInstructions({
    rawBody: params.ctx.CommandBody ?? params.ctx.RawBody ?? params.ctx.Body,
    ctx: params.ctx,
    cfg: params.cfg,
    agentId: params.agentId,
    isGroup: params.isGroup,
  });
  const sessionFile = resolveSessionFilePath(
    sessionId,
    params.sessionEntry,
    resolveSessionFilePathOptions({
      agentId: params.agentId,
      storePath: params.storePath,
    }),
  );
  // The adapter's whole job: translate a typed command into ONE call on the
  // compaction service. It does not mint an id, does not decide idempotency and
  // does not write a lifecycle entry -- the service owns all three, so every
  // other request source gets the same sequence for free.
  const request = recordCompactionRequest({
    sessionKey: params.sessionKey,
    transcriptPath: sessionFile,
    source: "user",
    ...(params.command.senderId ? { requestedBy: params.command.senderId } : {}),
    trigger: "manual",
  });
  if (!request.started) {
    // A second /compact while one is running joins that episode rather than
    // stacking a rival compaction. The person is told which one they joined,
    // not that nothing happened.
    return {
      shouldContinue: false,
      reply: { text: "⚙️ Compaction already running." },
    };
  }
  let result: Awaited<ReturnType<typeof compactEmbeddedPiSession>>;
  try {
    result = await compactEmbeddedPiSession({
      sessionId,
      sessionKey: params.sessionKey,
      allowGatewaySubagentBinding: true,
      messageChannel: params.command.channel,
      groupId: params.sessionEntry.groupId,
      groupChannel: params.sessionEntry.groupChannel,
      groupSpace: params.sessionEntry.space,
      spawnedBy: params.sessionEntry.spawnedBy,
      sessionFile,
      workspaceDir: params.workspaceDir,
      agentDir: params.agentDir,
      config: params.cfg,
      skillsSnapshot: params.sessionEntry.skillsSnapshot,
      provider: params.provider,
      model: params.model,
      authProfileId,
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
      operationId: request.episodeId,
      requestRecorded: true,
    });
  } finally {
    // Always, on every exit. The executor clears the same latch on its own
    // terminal edge; a throw before it ever gets there is why this one exists.
    releaseCompactionRequest(params.sessionKey);
  }

  // A duplicate /compact (e.g. an impatient retry) lands while the session was
  // just compacted and the recency guard rejects it. That is a benign no-op,
  // not an error -- present it as "skipped" so it doesn't read as a scary
  // failure. Same for the other harmless guards (nothing to compact / below
  // threshold).
  const benignSkip = !result.ok && isBenignCompactionSkip(result.reason);
  const compactLabel = result.ok
    ? result.compacted
      ? result.result?.tokensBefore != null && result.result?.tokensAfter != null
        ? `Compacted (${formatTokenCount(result.result.tokensBefore)} → ${formatTokenCount(result.result.tokensAfter)})`
        : result.result?.tokensBefore
          ? `Compacted (${formatTokenCount(result.result.tokensBefore)} before)`
          : "Compacted"
      : "Compaction skipped"
    : benignSkip
      ? "Compaction skipped"
      : "Compaction failed";
  if (result.ok && result.compacted) {
    await incrementCompactionCount({
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      // Update token counts after compaction
      tokensAfter: result.result?.tokensAfter,
    });
  }
  // Use the post-compaction token count for context summary if available
  const tokensAfterCompaction = result.result?.tokensAfter;
  const totalTokens = tokensAfterCompaction ?? resolveFreshSessionTotalTokens(params.sessionEntry);
  const contextSummary = formatContextUsageShort(
    typeof totalTokens === "number" && totalTokens > 0 ? totalTokens : null,
    params.contextTokens ?? params.sessionEntry.contextTokens ?? null,
  );
  const rawReason = result.reason?.trim();
  // A genuine compaction failure nests the raw provider error (e.g. a 429
  // rate_limit_error JSON blob). Humanise it so the user sees a clean line
  // instead of leaked JSON. Benign skips ("below threshold", "nothing to
  // compact") are already clean prose, so pass those through untouched.
  const reason = rawReason && !result.ok && !benignSkip ? formatCompactionFailureReason(rawReason) : rawReason;
  const line = reason ? `${compactLabel}: ${reason} • ${contextSummary}` : `${compactLabel} • ${contextSummary}`;
  enqueueSystemEvent(line, { sessionKey: params.sessionKey });
  return { shouldContinue: false, reply: { text: `⚙️ ${line}` } };
};
