import { listQueuedTimerCallbacks } from "../../agents/session-input/queued-timer-callbacks.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { resolveSessionStoreKey } from "../session-utils.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `cron.callbacks`: the timer callbacks the scheduler has fired into one
 * chat's session-input queue that no turn has taken yet. A one-shot timer's
 * job is gone from `cron.list` once its callback is queued, so the timer tool
 * reads this beside it to keep the timer listed until the chat receives it
 * (`agents/session-input/queued-timer-callbacks.ts`, T-aadc9215833d).
 */

const log = createSubsystemLogger("gateway/cron-callbacks");

const PARAM_FIELDS = new Set(["sessionKey"]);

export function createCronCallbacksHandlers(
  deps: { db?: () => ReturnType<typeof getPlayerOneDb>; canonicalKey?: (sessionKey: string) => string } = {},
) {
  const db = deps.db ?? getPlayerOneDb;
  const canonicalKeyOf =
    deps.canonicalKey ?? ((sessionKey: string) => resolveSessionStoreKey({ cfg: loadConfig(), sessionKey }));
  const handlers: GatewayRequestHandlers = {
    "cron.callbacks": ({ params, respond }) => {
      const unexpected = Object.keys(params).find((field) => !PARAM_FIELDS.has(field));
      const sessionKey = typeof params.sessionKey === "string" ? params.sessionKey.trim() : "";
      if (unexpected || !sessionKey) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            unexpected
              ? `invalid cron.callbacks params: unexpected field ${unexpected}`
              : "sessionKey must be a non-empty string",
          ),
        );
        return;
      }
      try {
        // The key as the job recorded it, and the chat's canonical form.
        respond(true, { callbacks: listQueuedTimerCallbacks(db(), [sessionKey, canonicalKeyOf(sessionKey)]) });
      } catch (error) {
        log.warn(`evt=cron_callbacks_read_failed error=${error instanceof Error ? error.name : typeof error}`);
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "The queued timer callbacks could not be read."));
      }
    },
  };
  return handlers;
}

export const cronCallbacksHandlers = createCronCallbacksHandlers();
