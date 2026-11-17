/**
 * The session's own record that it is waiting for an account to come back.
 *
 * Written on the harness's session row (`acp.limitWait`) when the endpoint answers it a limit, so the heartbeat that
 * resumes sessions knows this one is not an orphan and when to resume it: at or after `until`. Cleared when the
 * session's key is next served, since it is running again. Only a harness session has the record: a seat held by an
 * agent that runs its harness elsewhere has no `acp` block, and nothing here creates one.
 */

import { upsertAcpSessionMeta } from "../../acp/runtime/session-meta.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PoolLimit } from "./answer.js";

const log = createSubsystemLogger("gateway/harness-pool");

export async function recordSessionWaiting(sessionKey: string, limit: PoolLimit, now: number): Promise<void> {
  try {
    await upsertAcpSessionMeta({
      sessionKey,
      mutate: (current) => {
        // The endpoint answers every retry the harness makes: only a change of reset writes.
        if (!current || current.limitWait?.until === limit.until) {
          return undefined;
        }
        return {
          ...current,
          limitWait: {
            until: limit.until,
            since: current.limitWait?.since ?? now,
            provider: limit.provider,
            ...(limit.reason ? { reason: limit.reason } : {}),
          },
        };
      },
    });
    log.info(
      `evt=harness-pool-waiting session=${sessionKey} until=${new Date(limit.until).toISOString()} provider=${limit.provider}`,
    );
  } catch (error) {
    log.warn(`evt=harness-pool-waiting-failed session=${sessionKey} error=${String(error)}`);
  }
}

export async function clearSessionWaiting(sessionKey: string): Promise<void> {
  try {
    await upsertAcpSessionMeta({
      sessionKey,
      mutate: (current) => {
        if (!current?.limitWait) {
          return undefined;
        }
        const { limitWait: _served, ...rest } = current;
        return rest;
      },
    });
    log.info(`evt=harness-pool-served-again session=${sessionKey}`);
  } catch (error) {
    log.warn(`evt=harness-pool-waiting-clear-failed session=${sessionKey} error=${String(error)}`);
  }
}
