/** A `teammate` start on a coding harness that names an account pool (`start-harness.ts`). */

import { HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveEffectiveHarnessPool, resolveHarnessScopeForStart } from "../../gateway/harness-pool/effective-pool.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizePoolRuleRef } from "../routing/session-pool-rule.js";

/**
 * Why the start is refused, or undefined when it names no pool or names the one that pays. The spawn settles a harness
 * chat's pool from its starter, agent and project (`acp-spawn.ts`) and takes no other, so a start naming another pool
 * would be paid by one it did not ask for.
 */
export function harnessStartNamedPoolRefusal(params: {
  /** The start's `poolId`. */
  poolId: unknown;
  agentId: string;
  harness: HarnessId;
  /** The agent runs on Arc by itself, so its last resort is Default Pool and not the harness's own. */
  ordinaryAgent: boolean;
  starterKey: string;
  projectId?: string;
  cfg: PlayerOneConfig;
  store?: AuthProfileStore;
}): string | undefined {
  const named = typeof params.poolId === "string" ? normalizePoolRuleRef(params.poolId) : undefined;
  if (!named) {
    return undefined;
  }
  const { harness } = params;
  const app = HARNESSES[harness].displayName;
  const unread = `Which account pool would pay for this start on ${app} couldn't be read just now, so it can't be said to be "${named}". Nothing was started. Try again in a moment.`;
  let pays: { id: string; name: string } | undefined;
  try {
    const pool = resolveEffectiveHarnessPool({
      harness,
      ...(params.ordinaryAgent ? { poolHarness: "arc" } : {}),
      scope: resolveHarnessScopeForStart({
        starterSessionKey: params.starterKey,
        agentId: params.agentId,
        ...(params.projectId ? { projectId: params.projectId } : {}),
      }),
      ...(params.store ? { store: params.store } : {}),
      cfg: params.cfg,
    });
    if (pool.unreadable) {
      return unread;
    }
    pays = pool.source === "legacy" ? undefined : { id: pool.poolId, name: pool.pool.name };
  } catch {
    return unread;
  }
  if (pays?.id === named) {
    return undefined;
  }
  const other = pays ? `account pool "${pays.name}"` : "the accounts it is set up with";
  return `A start on ${app} takes its account pool from the chat that starts it, its agent or its project, not from poolId: this one would run on ${other}, not on "${named}". Set the pool there, or leave poolId out to run it on ${other}. Nothing was started.`;
}
