/**
 * One-time warning and structured log line when a coding harness runs unfenced
 * on the gateway host (where folder reach cannot be enforced).
 *
 * Applies both to ordinary trusted agents starting on Claude Code or Codex on
 * the gateway host and to existing harness agents configured with folder reach
 * on the gateway host.
 */

import type { HarnessId } from "../../canon/harnesses/index.js";
import { resolveStateDir } from "../../config/paths.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

const log = createSubsystemLogger("agent-harness");

export const GATEWAY_UNFENCED_HARNESS_WARNING =
  "Folder reach is not enforced on this machine: this harness runs with full access to this machine, not limited to one folder. Arc's delete and protected-path checks don't apply here.";

const warnedState = resolveGlobalSingleton<{ seen: Set<string> }>(
  Symbol.for("player-one.agent-harness.gateway-unfenced-warned"),
  () => ({ seen: new Set<string>() }),
);

export type GatewayUnfencedWarningClaim = { warnedNow: true; warning: string } | { warnedNow: false };

/**
 * Emit the structured log line for an unfenced gateway harness start and claim
 * the one-time warning for `(agentId, harness)` in the current state dir.
 */
export function claimGatewayUnfencedWarning(params: {
  agentId: string;
  harness: HarnessId;
  agentKind: "ordinary" | "harness-folder";
  sessionKey?: string;
}): GatewayUnfencedWarningClaim {
  const agentId = normalizeAgentId(params.agentId);
  const key = `${resolveStateDir()}|${agentId}|${params.harness}`;
  const first = !warnedState.seen.has(key);
  if (first) {
    warnedState.seen.add(key);
  }
  log.warn(
    `evt=harness_gateway_unfenced_start agent=${agentId} harness=${params.harness} kind=${params.agentKind} first=${first}${params.sessionKey ? ` session=${params.sessionKey}` : ""}`,
  );
  return first ? { warnedNow: true, warning: GATEWAY_UNFENCED_HARNESS_WARNING } : { warnedNow: false };
}

/** Test helper: clear the one-time warning cache. */
export function __resetGatewayUnfencedWarningsForTest(): void {
  warnedState.seen.clear();
}
