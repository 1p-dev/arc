/**
 * What a harness turn spent, read from the endpoint's call log. A harness session that goes through Arc's endpoint
 * calls its models under a key of its own (`seat-keys/harness-session-registry.ts`), and the endpoint records every
 * call it served under that key (`gateway/protocol-proxy-shared.ts`, source `proxy-call`) before it ends the call's
 * stream, so by the time the harness answers its turn, every call of the turn is in the log. The turn's usage is the
 * billed calls recorded under the session's key since the turn took the session.
 *
 * The harness's own report is not used: its adapters disagree on what it covers (claude-agent-acp's `usage` is the
 * turn's, codex-acp's is its last call's), and a session on its harness's own login has no endpoint calls at all, so
 * it has no usage here, which is what its reply shows.
 *
 * Calls the harness makes for its own side work (a title, a subagent) run under the same key and are part of the turn.
 */

import { CLAUDE_SIGN_IN_REFUSED, CLAUDE_SIGN_IN_REFUSED_MESSAGE } from "../gateway/claude-sign-in-refusal.js";
import { readProxyEndpointRefusal, type ProxyEndpointRefusal } from "../gateway/protocol-proxy-shared.js";
import {
  summarizeUsageEventOutcomes,
  sumUsageEvents,
  type UsageEventLastCall,
  type UsageEventOutcomeSummary,
} from "../gateway/usage-db/store.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { heldHarnessSessionKey } from "../seat-keys/harness-session-registry.js";
import type { HarnessTurnUsage } from "../sessions/harness-turn-usage.js";

const log = createSubsystemLogger("commands/acp-turn-endpoint-usage");

export type HarnessTurnUsageDeps = {
  /** The id of the endpoint key the session holds now (the log's subject), when it holds one. */
  keyIdOf: (sessionKey: string) => string | undefined;
  sum: typeof sumUsageEvents;
};

const DEFAULT_DEPS: HarnessTurnUsageDeps = {
  keyIdOf: (sessionKey) => heldHarnessSessionKey(sessionKey)?.keyId,
  sum: sumUsageEvents,
};

/**
 * The usage of the turn of `sessionKey` that began at `sinceMs`, or none: a session with no endpoint key (its harness
 * keeps its own login), a turn with no billed call, or a log that cannot be read. A metering fault never fails the
 * turn it measures.
 */
export function harnessTurnEndpointUsage(
  params: { sessionKey: string; sinceMs: number },
  deps: HarnessTurnUsageDeps = DEFAULT_DEPS,
): HarnessTurnUsage | undefined {
  const keyId = deps.keyIdOf(params.sessionKey);
  if (!keyId) {
    return undefined;
  }
  try {
    const sums = deps.sum({ source: "proxy-call", subjectId: keyId, outcome: "ok", startMs: params.sinceMs });
    if (sums.calls <= 0) {
      return undefined;
    }
    return {
      calls: sums.calls,
      input: sums.inputTokens,
      output: sums.outputTokens,
      cacheRead: sums.cacheReadTokens,
      cacheWrite: sums.cacheWriteTokens,
      costUsd: sums.costUsd,
    };
  } catch (error) {
    log.warn(
      `evt=harness-turn-usage-unread session=${params.sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return undefined;
  }
}

export type HarnessTurnEndpointCalls = UsageEventOutcomeSummary;
export type HarnessTurnLastProxyCall = UsageEventLastCall;

export type HarnessTurnCallsDeps = {
  /** The id of the endpoint key the session holds now (the log's subject), when it holds one. */
  keyIdOf: (sessionKey: string) => string | undefined;
  summarizeOutcomes: typeof summarizeUsageEventOutcomes;
};

const DEFAULT_CALLS_DEPS: HarnessTurnCallsDeps = {
  keyIdOf: (sessionKey) => heldHarnessSessionKey(sessionKey)?.keyId,
  summarizeOutcomes: summarizeUsageEventOutcomes,
};

/**
 * Outcome counts and tail failure details for `proxy-call` rows recorded under `sessionKey`'s endpoint key since
 * `sinceMs`, or undefined when the session has no endpoint key or the log cannot be read. A metering fault never
 * falsely fails a completed turn.
 */
export function harnessTurnEndpointCalls(
  params: { sessionKey: string; sinceMs: number },
  deps: HarnessTurnCallsDeps = DEFAULT_CALLS_DEPS,
): HarnessTurnEndpointCalls | undefined {
  const keyId = deps.keyIdOf(params.sessionKey);
  if (!keyId) {
    return undefined;
  }
  try {
    return deps.summarizeOutcomes({ source: "proxy-call", subjectId: keyId, startMs: params.sinceMs });
  } catch (error) {
    log.warn(
      `evt=harness-turn-calls-unread session=${params.sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return undefined;
  }
}

/**
 * Pure. What a turn says when Anthropic's refusal of a Claude sign-in left it unanswered: the refusal is its latest
 * failed call, with no call served and no output since. Undefined for a turn that went on after it.
 */
export function claudeSignInRefusalMessage(
  calls: HarnessTurnEndpointCalls | undefined,
  lastOutputAt: number | undefined,
): string | undefined {
  const refused = calls?.lastError;
  if (!calls || calls.lastCall?.outcome === "ok" || refused?.errorReason !== CLAUDE_SIGN_IN_REFUSED) {
    return undefined;
  }
  const unanswered = calls.ok === 0 || lastOutputAt === undefined || refused.ts >= lastOutputAt;
  return unanswered ? CLAUDE_SIGN_IN_REFUSED_MESSAGE : undefined;
}

function formatProxyFailureDetail(detail: { upstreamStatus?: number; errorReason?: string } | undefined): string {
  const parts: string[] = [];
  if (detail?.upstreamStatus !== undefined) {
    parts.push(`upstream HTTP ${detail.upstreamStatus}`);
  }
  if (detail?.errorReason) {
    parts.push(`reason: ${detail.errorReason}`);
  }
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/**
 * Pure. Decides whether a harness turn that would end `done` should be promoted to `ACP_TURN_FAILED` based on its
 * endpoint proxy calls: true when every proxy call in the turn failed (`ok === 0 && error > 0`), or when the turn's
 * last proxy call failed at or after its last output or tool step. Returns the error message carrying the last
 * upstream status and reason, or undefined when the turn should remain `done`.
 */
export function failedTurnProxyCallMessage(
  calls: HarnessTurnEndpointCalls | undefined,
  lastOutputAt: number | undefined,
): string | undefined {
  if (!calls || calls.error <= 0) {
    return undefined;
  }
  const allFailed = calls.ok === 0 && calls.error > 0;
  const lastFailedAfterOutput =
    calls.lastCall?.outcome === "error" && (lastOutputAt === undefined || calls.lastCall.ts >= lastOutputAt);
  if (!allFailed && !lastFailedAfterOutput) {
    return undefined;
  }
  const detail = calls.lastCall?.outcome === "error" ? calls.lastCall : calls.lastError;
  const forModel = detail?.model ? ` for ${detail.model}` : "";
  const suffix = formatProxyFailureDetail(detail);
  if (allFailed) {
    const lead = calls.error === 1 ? "Model proxy call failed" : `All ${calls.error} model proxy calls failed`;
    return `${lead}${forModel}${suffix}.`;
  }
  return `Last model proxy call failed${forModel} after the turn's last output${suffix}.`;
}

export function harnessTurnEndpointRefusal(
  params: { sessionKey: string; sinceMs: number },
  opts?: { clear?: true },
): ProxyEndpointRefusal | undefined {
  const keyId = DEFAULT_CALLS_DEPS.keyIdOf(params.sessionKey);
  return keyId ? readProxyEndpointRefusal(keyId, params.sinceMs, opts) : undefined;
}

const MAX_REFUSAL_MATCH_CHARS = 200;

/** Pure. Refusal sentence when a local endpoint refusal ended the turn without answer text or matched the redacted tail. */
export function endpointRefusalTurnMessage(
  calls: HarnessTurnEndpointCalls | undefined,
  refusal: ProxyEndpointRefusal | undefined,
  hasAnswerText: boolean,
  answerTextTail: string,
): string | undefined {
  const sentence = refusal?.message.trim();
  if (!sentence || !refusal || (calls?.lastCall && calls.lastCall.ts > refusal.ts)) {
    return undefined;
  }
  const matched =
    !hasAnswerText ||
    redactSensitiveText(answerTextTail, { mode: "tools" }).includes(sentence.slice(0, MAX_REFUSAL_MATCH_CHARS));
  return matched ? sentence : undefined;
}
