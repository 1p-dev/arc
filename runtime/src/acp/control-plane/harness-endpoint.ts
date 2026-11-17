/**
 * Whether a harness session the manager runs on this machine calls its models through Arc's endpoint, with an
 * endpoint key of its own, or through its own login (Frank, 2026-11-17: "every harness calls its models through Arc's
 * endpoints"; task `arc-harness-models-routed-through-arc-fall-over-at-a-limit`).
 *
 * The rule, one line for the operator: **a harness goes through Arc when Arc holds a plan account for it** (an account
 * in its pool that cannot bill, `gateway/harness-pool/plan-account.ts`), and its backend can write that harness's
 * endpoint settings (`AcpRuntime.routesThroughEndpoint`). Those are the accounts Arc used to log the harness in with,
 * so nothing changes who pays; what the route adds is the pool (one account per session until a limit, then the next,
 * or a wait), the limit answer and the heartbeat. With no plan account, the harness keeps its own login exactly as
 * before, so one that works today goes on working.
 *
 * Asked before every start of the session's runtime and every turn, so a sign-in connected or removed applies at the
 * next one. A session whose route turns off has its key ended. Never throws, and never turns a turn away: a decision
 * that cannot be read keeps the session as it is.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { heldHarnessSessionKey } from "../../seat-keys/harness-session-registry.js";
import type { SeatKeyEndReason } from "../../seat-keys/types.js";
import type { AcpRuntime } from "../runtime/types.js";

const log = createSubsystemLogger("acp/harness-endpoint");

export type HarnessEndpointDeps = {
  hasPlanAccount: (params: { harness: string; cfg: PlayerOneConfig }) => Promise<boolean>;
  /** The session's endpoint key, made when it has none; false when none can be made. */
  ensureKey: (params: { sessionKey: string; harness: string }) => Promise<boolean>;
  endKey: (sessionKey: string, reason: SeatKeyEndReason) => Promise<void>;
};

const loadRuntime = async () => await import("./harness-endpoint.runtime.js");

export const DEFAULT_HARNESS_ENDPOINT_DEPS: HarnessEndpointDeps = {
  hasPlanAccount: async ({ harness, cfg }) => (await loadRuntime()).harnessPoolHasPlanAccount({ harness, cfg }),
  ensureKey: async (params) => (await (await loadRuntime()).ensureHarnessSessionKey(params)) !== undefined,
  endKey: async (sessionKey, reason) => {
    // Most sessions never held one: the registry says so without loading the key store.
    if (heldHarnessSessionKey(sessionKey)) {
      await (await loadRuntime()).endHarnessSessionKey(sessionKey, reason);
    }
  },
};

/** Route the session through the endpoint when it should be, and make sure it holds no key when it should not. */
export async function routeHarnessSession(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  agent: string;
  runtime: AcpRuntime;
  deps: HarnessEndpointDeps;
}): Promise<boolean> {
  const { sessionKey, deps } = params;
  const harness = params.agent.trim().toLowerCase();
  if (params.runtime.routesThroughEndpoint?.({ agent: harness }) !== true) {
    await deps.endKey(sessionKey, "released");
    return false;
  }
  let routes: boolean;
  try {
    routes = await deps.hasPlanAccount({ harness, cfg: params.cfg });
  } catch (error) {
    // Unreadable now: a session that holds a key keeps it, one that does not keeps its own login.
    log.warn(`evt=harness-endpoint-route-unread session=${sessionKey} harness=${harness} error=${String(error)}`);
    return heldHarnessSessionKey(sessionKey)?.access !== undefined;
  }
  if (!routes) {
    await deps.endKey(sessionKey, "released");
    return false;
  }
  return await deps.ensureKey({ sessionKey, harness });
}
