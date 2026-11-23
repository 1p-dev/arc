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

import { sumUsageEvents } from "../gateway/usage-db/store.js";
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
