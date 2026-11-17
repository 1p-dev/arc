/**
 * What the gateway's delivery service asks before it runs a row of a session a
 * manager is halting or has halted (`service.ts` `preHalt`).
 *
 * A halt means the session runs nothing that was queued before it. The halt's
 * own sweep drops what waits at that moment (`store.ts`); this covers a row a
 * turn the stop cut was holding, which the sweep skips because it is leased and
 * which comes back a moment later (`agents/halt-fence.ts` says why that moment
 * matters). Held while a stop has the session fenced; dropped when
 * the session is halted and the row was queued before `haltedAt`, and what a
 * person or a teammate wrote goes on the halted row (`haltedInputs`) for the
 * position's next holder, as the sweep's own drops do.
 *
 * Only a halted session changes. A session no manager halted (the operator's own
 * Stop, an ordinary chat, anything that merely ran out) has no `haltedAt` and is
 * never fenced, and a row written after the halt is delivered as before: what a
 * halted session does with a message is the Arc plan's (a halt stands until its
 * manager or the operator resumes it, `liftsHalt`), unchanged here.
 */
import { SessionStore } from "../../config/sessions/session-store.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { fencedSessions } from "../halt-fence.js";
import { haltedInputOf, keptHaltedInputs } from "../halted-inputs.js";
import type { SessionInputPreHaltGuard } from "./service.js";

export function createGatewayPreHaltGuard(): SessionInputPreHaltGuard {
  return {
    heldSessions: () => fencedSessions(),
    shouldDrop: (item) => {
      const haltedAt = loadSessionEntry(item.sessionKey).entry?.haltedAt;
      return typeof haltedAt === "number" && item.createdAt < haltedAt;
    },
    keep: async (item) => {
      const kept = haltedInputOf({
        idempotencyKey: item.idempotencyKey,
        createdAt: item.createdAt,
        payload: item.payload,
      });
      if (!kept) {
        return;
      }
      const loaded = loadSessionEntry(item.sessionKey);
      if (!loaded.entry) {
        return;
      }
      await SessionStore.update(loaded.storePath, loaded.canonicalKey, async (current) => {
        // A halt lifted since the row was judged leaves nothing to keep it for.
        if (typeof current.haltedAt === "number") {
          current.haltedInputs = keptHaltedInputs(current.haltedInputs ?? [], [kept]);
        }
        return current;
      });
    },
  };
}
