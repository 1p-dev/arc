/**
 * The session's record that it is waiting for an account to come back.
 *
 * It is the shared one, `acp.waiting` on the harness's session row (`acp/harness-wait.ts`): written here through the
 * session manager when the endpoint answers the session a limit, and read by the heartbeat, which sends the session on
 * once `until` has passed. A harness that is answered a short wait retries inside its turn, so the record is ended
 * here too, when the session's key is next served: nothing is left for the heartbeat to resume. Only a harness session
 * has the record: a seat held by an agent that runs its harness elsewhere has no `acp` block, and nothing here creates
 * one.
 *
 * Bookkeeping only: a write that fails is logged and the answer goes out as it was.
 */

import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PoolLimit } from "./answer.js";

const log = createSubsystemLogger("gateway/harness-pool");

export async function recordSessionWaiting(params: {
  sessionKey: string;
  limit: PoolLimit;
  now: number;
  cfg?: PlayerOneConfig;
}): Promise<void> {
  const { sessionKey, limit, now } = params;
  try {
    const recorded = await getAcpSessionManager().recordWait({
      cfg: params.cfg ?? loadConfig(),
      sessionKey,
      until: limit.until,
      now,
    });
    if (recorded) {
      log.info(
        `evt=harness-pool-waiting session=${sessionKey} until=${new Date(limit.until).toISOString()} provider=${limit.provider} reason=${limit.reason ?? "-"}`,
      );
    }
  } catch (error) {
    log.warn(`evt=harness-pool-waiting-failed session=${sessionKey} error=${String(error)}`);
  }
}

/** End the wait the request found on the session's row (`until`); a newer one written since is left alone. */
export async function clearSessionWaiting(params: {
  sessionKey: string;
  until: number;
  cfg?: PlayerOneConfig;
}): Promise<void> {
  const { sessionKey, until } = params;
  try {
    await getAcpSessionManager().clearWait({ cfg: params.cfg ?? loadConfig(), sessionKey, until });
    log.info(`evt=harness-pool-served-again session=${sessionKey}`);
  } catch (error) {
    log.warn(`evt=harness-pool-waiting-clear-failed session=${sessionKey} error=${String(error)}`);
  }
}
