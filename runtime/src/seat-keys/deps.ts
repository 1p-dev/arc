/**
 * The seat keys' effects, in one deps object so a test hands in fakes: the
 * clock, the config, the session row, the agent's principal, the session's
 * project, the claims on a resource, the vault, and the public address. The
 * defaults are the runtime's own. The vault is reached through the supported
 * path for runtime code that stores a secret an agent may use but never read:
 * `saveAgentImportedVaultCredential` (`vault/user-prompt-vault.ts`), which
 * `exec`'s `vaultImport` and the telephony lines use too. It makes the item
 * owned by the agent in the session's project, granted every action but
 * `read`.
 */

import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { loadConfig } from "../config/config.js";
import { getSessionEntryStrict } from "../config/sessions/store.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { getPublicBaseUrl } from "../flowdown/runtime/capabilities.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { listActiveLockRows } from "../locks/store.js";
import type { LockRow } from "../locks/types.js";
import { getSessionProjectId } from "../projects/store.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getVaultService } from "../vault/runtime.js";
import { VaultAccessDeniedError } from "../vault/service.js";
import { saveAgentImportedVaultCredential } from "../vault/user-prompt-vault.js";
import type { SeatAgentStatus } from "./decide.js";
import { seatAgentStatus, sessionStillExists } from "./holder.js";
import { SEAT_KEY_LIMITS, type SeatKeyRow } from "./types.js";

export type SeatKeySecret = {
  name: string;
  value: string;
  agentId: string;
  projectId: string;
  title: string;
  description: string;
  tags: string[];
  expiresAt: number;
};

export type SeatKeyDeps = {
  now: () => number;
  loadConfig: () => PlayerOneConfig;
  /**
   * The session as the pool names it (its canonical key), whether its row exists, a halt standing on it, and, for a
   * harness session's own seat, the harness its row runs (`acp.agent`) and its division.
   */
  session: (sessionKey: string) => {
    canonicalKey: string;
    exists: boolean;
    haltedAt?: number;
    acpAgent?: string;
    arcTeam?: string;
  };
  /** What the agent is here: its principal, or `unregistered` when no registration names it. */
  agentStatus: (agentId: string) => SeatAgentStatus;
  projectOf: (sessionKey: string) => string | undefined;
  /** The held and waiting claims on one resource. */
  claimsOn: (resource: string) => LockRow[];
  /** Store the secret; returns the new item's id only. */
  saveSecret: (secret: SeatKeySecret) => Promise<{ itemId: string }>;
  /** Remove an ended key's item. */
  removeSecret: (seat: SeatKeyRow) => Promise<void>;
  /** The deadline on `saveSecret` (`SEAT_KEY_LIMITS.vaultWriteMs`). */
  vaultWriteMs: number;
  publicBaseUrl: () => string | null;
};

const defaults: SeatKeyDeps = {
  now: () => Date.now(),
  loadConfig: () => loadConfig(),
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
  agentStatus: (agentId) => seatAgentStatus(loadConfig(), agentId, resolveAgentLocalResourcePrincipal),
  projectOf: (sessionKey) => getSessionProjectId(sessionKey) || undefined,
  claimsOn: (resource) => listActiveLockRows(resource),
  saveSecret: async (secret) => {
    const saved = await saveAgentImportedVaultCredential({
      name: secret.name,
      value: secret.value,
      agentId: secret.agentId,
      projectId: secret.projectId,
      kind: "api-key",
      title: secret.title,
      description: secret.description,
      tags: secret.tags,
      importedAt: Date.now(),
      expiresAt: secret.expiresAt,
    });
    return { itemId: saved.ref.id };
  },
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
  publicBaseUrl: () => getPublicBaseUrl(),
  vaultWriteMs: SEAT_KEY_LIMITS.vaultWriteMs,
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
