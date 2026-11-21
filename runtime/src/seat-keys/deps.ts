/**
 * The seat keys' effects, in one deps object so a test hands in fakes: the clock, the session row, the session's
 * project, and the vault remover. The defaults are the runtime's own.
 *
 * The vault remover is for an older build's machine seat keys, whose secret was kept in a vault item owned by the
 * agent: once such a key ends (`retired`, at the first sweep after the upgrade), its item still holds a revoked key,
 * and the drain removes it (`end.ts`). A harness session's key never has one.
 */

import { getSessionEntryStrict } from "../config/sessions/store.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { getSessionProjectId } from "../projects/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError } from "../vault/service.js";
import { sessionStillExists } from "./holder.js";
import type { SeatKeyRow } from "./types.js";

export type SeatKeyDeps = {
  now: () => number;
  /**
   * The session by its canonical key, whether its row exists, a halt standing on it, the harness its row runs
   * (`acp.agent`) and its division.
   */
  session: (sessionKey: string) => {
    canonicalKey: string;
    exists: boolean;
    haltedAt?: number;
    acpAgent?: string;
    arcTeam?: string;
  };
  projectOf: (sessionKey: string) => string | undefined;
  /** Remove an ended key's vault item: only an older build's machine seat key has one. */
  removeSecret: (seat: SeatKeyRow) => Promise<void>;
};

const defaults: SeatKeyDeps = {
  now: () => Date.now(),
  session: (sessionKey) => {
    const { canonicalKey, entry, storePath } = loadSessionEntry(sessionKey);
    const key = canonicalKey || sessionKey;
    const haltedAt = entry?.haltedAt;
    const acpAgent = entry?.acp?.agent;
    return {
      canonicalKey: key,
      // Throws when the store cannot say: the caller refuses and ends nothing (`holder.ts`).
      exists: sessionStillExists(entry, () => getSessionEntryStrict(storePath, key)),
      ...(typeof haltedAt === "number" ? { haltedAt } : {}),
      ...(typeof acpAgent === "string" ? { acpAgent } : {}),
      ...(entry?.arcTeam ? { arcTeam: entry.arcTeam } : {}),
    };
  },
  projectOf: (sessionKey) => getSessionProjectId(sessionKey) || undefined,
  removeSecret: async (seat) => {
    const service = await getVaultService();
    try {
      // The key behind the item is already revoked, so nothing can use what it
      // holds: a binding left by a command still running is no reason to keep it.
      await service.deleteItem(
        {
          principalType: "operator",
          principalId: "seat-keys",
          agentId: seat.agentId,
          projectId: seat.projectId,
          consumer: "seat-keys",
          purpose: "remove an ended seat key's secret",
          operator: true,
        },
        seat.vaultItemId,
        { force: true },
      );
    } catch (error) {
      // Already gone (the operator deleted it on the Vault page): nothing left to remove.
      if (!(error instanceof VaultAccessDeniedError && error.reason === "not_visible")) {
        throw error;
      }
    }
  },
};

const slot = resolveGlobalSingleton<{ deps: SeatKeyDeps }>(Symbol.for("player-one.seat-keys.deps"), () => ({
  deps: defaults,
}));

export function seatKeyDeps(): SeatKeyDeps {
  return slot.deps;
}

/** Test seam: replace some effects. Null restores the defaults. */
export function setSeatKeyDepsForTests(deps: Partial<SeatKeyDeps> | null): void {
  slot.deps = deps ? { ...defaults, ...deps } : defaults;
}
