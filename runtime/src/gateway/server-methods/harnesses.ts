import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import { listAcpSessionEntries } from "../../acp/runtime/session-meta.js";
import { loadConfig } from "../../config/config.js";
import { listLiveSeatKeys } from "../../seat-keys/store.js";
import { isChatGenerationTrashed } from "../../trash/store.js";
import { defaultHarnessPoolViewDeps, readHarnessPoolView } from "../harness-pool/view.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The Admin Harnesses page's read of one harness's pool (`harness-pool/view.ts`): its routing rule, the accounts it may
 * use and where each stands, and its live sessions with the account each is on. READ-scoped: it carries no credential,
 * and changes nothing. The page writes the rule through `routing.set`.
 */

/** A harness's name as the `harness:<name>` scope spells it (`claude`, `codex`, `gemini`, ...). */
const HARNESS_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isTrashed(sessionKey: string, sessionId: string): boolean {
  try {
    return isChatGenerationTrashed(sessionKey, sessionId);
  } catch {
    return false;
  }
}

export const harnessesHandlers: GatewayRequestHandlers = {
  "harnesses.pool.get": async ({ params, respond }) => {
    const harness = typeof params.harness === "string" ? params.harness.trim().toLowerCase() : "";
    if (!HARNESS_NAME.test(harness)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "harnesses.pool.get needs a harness name, such as claude or codex"),
      );
      return;
    }
    try {
      const cfg = loadConfig();
      const view = await readHarnessPoolView(
        harness,
        defaultHarnessPoolViewDeps(cfg, {
          // The harness's own rows only, before the trash check, which is a read per row.
          sessions: async () =>
            (await listAcpSessionEntries({ cfg })).flatMap(({ sessionKey, entry, acp }) =>
              entry && acp?.agent?.trim().toLowerCase() === harness && !isTrashed(sessionKey, entry.sessionId)
                ? [{ sessionKey, entry, acp }]
                : [],
            ),
          seatKeysOf: (sessionKey) => listLiveSeatKeys({ sessionKey }).map((seat) => seat.keyId),
          hasLiveTurn: (sessionKey) => getAcpSessionManager().hasLiveTurn(sessionKey),
        }),
      );
      respond(true, view, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
