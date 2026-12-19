import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import {
  listSessionEntriesWithAcp,
  normalizeStoreSessionKey,
  resolveAllAgentSessionStoreTargets,
  resolveStorePath,
  SessionStore,
} from "../../config/sessions.js";
import { sessionsDbReady } from "../../config/sessions/sessions-db.js";
import {
  mergeSessionEntry,
  type ModelInitiatedBy,
  type SessionAcpMeta,
  type SessionEntry,
  type SessionTarget,
} from "../../config/sessions/types.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { applyModelOverrideToSessionEntry, splitExplicitModelRef } from "../../sessions/model-overrides.js";
import { writeSessionTarget } from "../../sessions/session-target-store.js";

export type AcpSessionStoreEntry = {
  cfg: PlayerOneConfig;
  storePath: string;
  sessionKey: string;
  storeSessionKey: string;
  entry?: SessionEntry;
  acp?: SessionAcpMeta;
  storeReadFailed?: boolean;
};

/**
 * Whether a session is a coding harness's: an ACP key, or a row with ACP meta, whatever its key, as the ACP session
 * manager drives it (`acp/control-plane/manager.core.ts`, `resolveSession`). The one test of it. A caller that must
 * fail closed when the row cannot be read (`agents/harness-permissions/drive.ts`, `isHarnessSession`) reads the row
 * itself and asks this; one that already holds the row (`gateway/session-end-notices.ts`) asks this directly.
 */
export function isHarnessSessionRow(sessionKey: string, row: { acp?: unknown } | null | undefined): boolean {
  return isAcpSessionKey(sessionKey) || Boolean(row?.acp);
}

export function resolveSessionStorePathForAcp(params: { sessionKey: string; cfg?: PlayerOneConfig }): {
  cfg: PlayerOneConfig;
  storePath: string;
} {
  const cfg = params.cfg ?? loadConfig();
  const parsed = parseAgentSessionKey(params.sessionKey);
  const storePath = resolveStorePath(cfg.session?.store, {
    agentId: parsed?.agentId,
  });
  return { cfg, storePath };
}

export function readAcpSessionEntry(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
}): AcpSessionStoreEntry | null {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return null;
  }
  const { cfg, storePath } = resolveSessionStorePathForAcp({
    sessionKey,
    cfg: params.cfg,
  });
  const entry = SessionStore.get(storePath, sessionKey);
  // In the degraded file-fallback mode (SQLite unavailable) a missing entry may
  // be an uncertain read rather than a real absence; flag it so transient-read
  // consumers (e.g. ACP auto-unbind) never act on it.
  const storeReadFailed = !sessionsDbReady() && !entry;
  return {
    cfg,
    storePath,
    sessionKey,
    storeSessionKey: normalizeStoreSessionKey(sessionKey),
    entry,
    acp: entry?.acp,
    storeReadFailed,
  };
}

export async function listAcpSessionEntries(params: {
  cfg?: PlayerOneConfig;
  env?: NodeJS.ProcessEnv;
}): Promise<AcpSessionStoreEntry[]> {
  const cfg = params.cfg ?? loadConfig();
  const storeTargets = await resolveAllAgentSessionStoreTargets(cfg, params.env ? { env: params.env } : undefined);
  const entries: AcpSessionStoreEntry[] = [];

  // Through the partial index, not a page walk: this runs at every boot for
  // every agent directory, and on a tenant it read the whole store (8,127
  // rows, 30 MB, 19 s on a cold volume at 0.3.249) to find 22 rows.
  for (const target of storeTargets) {
    const storePath = target.storePath;
    for (const { sessionKey, entry } of listSessionEntriesWithAcp(storePath)) {
      if (!entry.acp) {
        continue;
      }
      entries.push({
        cfg,
        storePath,
        sessionKey,
        storeSessionKey: sessionKey,
        entry,
        acp: entry.acp,
      });
    }
  }

  return entries;
}

export type AcpSessionModelPin =
  | {
      ref: string;
      initiatedBy?: ModelInitiatedBy;
      /** When true and `ref` is not `provider/model`, clear any existing pin rather than leaving it stale. */
      clearIfUnqualified?: boolean;
    }
  | {
      /** Clear `providerOverride`, `modelOverride`, and `modelInitiatedBy` back to default. */
      clear: true;
    };

export async function upsertAcpSessionMeta(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  mutate: (current: SessionAcpMeta | undefined, entry: SessionEntry | undefined) => SessionAcpMeta | null | undefined;
  /** Explicit model pin (`provider/model` or clear) to apply beside `acp` in the same atomic row update. */
  modelPin?: AcpSessionModelPin;
  /** Runtime-authored target recorded once via `writeSessionTarget` on a fresh harness start. */
  sessionTarget?: SessionTarget;
}): Promise<SessionEntry | null> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return null;
  }
  const { storePath } = resolveSessionStorePathForAcp({
    sessionKey,
    cfg: params.cfg,
  });
  let hadEntryBefore = false;
  let previousEntry: SessionEntry | undefined;
  let wroteNonNullMeta = false;
  const entry = await SessionStore.mutate(storePath, sessionKey, (currentEntry) => {
    const nextMeta = params.mutate(currentEntry?.acp, currentEntry);
    if (nextMeta === undefined) {
      return undefined; // no change
    }
    if (nextMeta === null && !currentEntry) {
      return undefined; // nothing to drop
    }
    hadEntryBefore = currentEntry !== undefined;
    previousEntry = currentEntry ? { ...currentEntry } : undefined;
    wroteNonNullMeta = nextMeta !== null;
    const nextEntry = mergeSessionEntry(currentEntry, {
      acp: nextMeta ?? undefined,
    });
    if (nextMeta === null) {
      // Point write persists the entry as-is -- no whole-store preserve pass to
      // re-add the dropped acp block (that machinery only guarded whole-map saves).
      delete nextEntry.acp;
    } else if (params.modelPin) {
      if ("clear" in params.modelPin) {
        applyModelOverrideToSessionEntry({
          entry: nextEntry,
          selection: { isDefault: true },
        });
      } else {
        const selection = splitExplicitModelRef(params.modelPin.ref);
        if (selection) {
          applyModelOverrideToSessionEntry({
            entry: nextEntry,
            selection,
            ...(params.modelPin.initiatedBy ? { initiatedBy: params.modelPin.initiatedBy } : {}),
          });
        } else if (params.modelPin.clearIfUnqualified) {
          applyModelOverrideToSessionEntry({
            entry: nextEntry,
            selection: { isDefault: true },
          });
        }
      }
    }
    return nextEntry;
  });
  if (!entry || !wroteNonNullMeta || !params.sessionTarget) {
    return entry;
  }
  const writeResult = await writeSessionTarget({
    sessionKey,
    expectedSessionId: entry.sessionId,
    target: params.sessionTarget,
    cfg: params.cfg,
    storePath,
  });
  if (!writeResult.ok) {
    // Roll back the row change so a failed target commit never leaves an unbound ACP row behind.
    if (!hadEntryBefore) {
      await SessionStore.deleteIfSessionId(storePath, sessionKey, entry.sessionId).catch(() => undefined);
    } else if (previousEntry) {
      const restore = previousEntry;
      await SessionStore.mutate(
        storePath,
        sessionKey,
        (current) => (current && current.sessionId === entry.sessionId ? restore : undefined),
        { preserveLoadState: false },
      ).catch(() => undefined);
    }
    throw new Error(`Could not record session target for ${sessionKey} (${writeResult.code}): ${writeResult.error}`);
  }
  return { ...entry, sessionTarget: writeResult.target };
}
