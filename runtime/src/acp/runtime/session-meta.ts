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
  type HarnessChosenBy,
  mergeSessionEntry,
  type ModelInitiatedBy,
  type ModelRule,
  type SessionAcpMeta,
  type SessionEntry,
  type SessionTarget,
} from "../../config/sessions/types.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { chatRowHasStarted } from "../../sessions/chat-started.js";
import { applyModelOverrideToSessionEntry, splitExplicitModelRef } from "../../sessions/model-overrides.js";
import { resolveSessionTargetForRowUpdate } from "../../sessions/session-target-start.js";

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
      /** The rule the model is from, with `initiatedBy: "rule"`. */
      modelRule?: ModelRule;
      /** When true and `ref` is not `provider/model`, clear any existing pin rather than leaving it stale. */
      clearIfUnqualified?: boolean;
    }
  | {
      /** Clear `providerOverride`, `modelOverride`, and who chose them back to default. */
      clear: true;
    };

/** The account pool a person picked for a new chat, and whether the chats it starts take it over. */
export type PickedSessionPool = { poolId: string; coversChildren?: boolean };

export async function upsertAcpSessionMeta(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  mutate: (current: SessionAcpMeta | undefined, entry: SessionEntry | undefined) => SessionAcpMeta | null | undefined;
  /** Fail, writing nothing, if the chat has started by now (`sessions/chat-started.ts`): the caller starts it. */
  expectNoSession?: true;
  /** Explicit model pin (`provider/model` or clear) to apply beside `acp` in the same atomic row update. */
  modelPin?: AcpSessionModelPin;
  /** Runtime-authored target validated and committed in the same locked row update as `acp` on a fresh start. */
  sessionTarget?: SessionTarget;
  /** What chose the target's harness, recorded only where this write records the target. */
  harnessChosenBy?: HarnessChosenBy;
  /** The pool the start was checked on, recorded in the same row update, so the chat never has a session without it. */
  pickedPool?: PickedSessionPool;
  /** Expected generation id for a pre-existing row when committing `sessionTarget`. */
  expectedSessionId?: string;
}): Promise<SessionEntry | null> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return null;
  }
  const { storePath } = resolveSessionStorePathForAcp({
    sessionKey,
    cfg: params.cfg,
  });
  return await SessionStore.mutate(
    storePath,
    sessionKey,
    (currentEntry) => {
      if (params.expectNoSession && chatRowHasStarted(currentEntry)) {
        throw new Error("another message started this chat first, so it stays where that one runs. Send yours again.");
      }
      const nextMeta = params.mutate(currentEntry?.acp, currentEntry);
      if (nextMeta === undefined) {
        return undefined; // no change
      }
      if (nextMeta === null && !currentEntry) {
        return undefined; // nothing to drop
      }
      const nextEntry = mergeSessionEntry(currentEntry, {
        acp: nextMeta ?? undefined,
      });
      if (nextMeta) {
        delete nextEntry.startRefused;
      }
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
              ...(params.modelPin.modelRule ? { modelRule: params.modelPin.modelRule } : {}),
            });
          } else if (params.modelPin.clearIfUnqualified) {
            applyModelOverrideToSessionEntry({
              entry: nextEntry,
              selection: { isDefault: true },
            });
          }
        }
      }
      if (params.pickedPool && nextMeta !== null) {
        nextEntry.poolId = params.pickedPool.poolId;
        nextEntry.poolAssignedBy = "operator";
        delete nextEntry.poolInheritedFromOperator;
        delete nextEntry.poolInheritedAt;
        if (params.pickedPool.coversChildren !== undefined) {
          nextEntry.poolCoversChildren = params.pickedPool.coversChildren;
        }
      }
      if (params.sessionTarget && nextMeta !== null) {
        // Never backfill a legacy row that already had ACP metadata without a stored target.
        if (!(currentEntry?.acp && currentEntry.sessionTarget === undefined)) {
          const resolvedTarget = resolveSessionTargetForRowUpdate({
            sessionKey,
            candidateTarget: params.sessionTarget,
            currentEntry,
            nextEntry,
            expectedSessionId: params.expectedSessionId,
          });
          if (!resolvedTarget.ok) {
            throw new Error(
              `Could not record session target for ${sessionKey} (${resolvedTarget.code}): ${resolvedTarget.error}`,
            );
          }
          nextEntry.sessionTarget = resolvedTarget.target;
          if (params.harnessChosenBy && currentEntry?.sessionTarget === undefined) {
            nextEntry.harnessChosenBy = params.harnessChosenBy;
          }
        }
      }
      return nextEntry;
    },
    // Writing a brand-new `sessionTarget` or picked pool onto a pre-existing row (e.g. a pre-created spawn row)
    // operates directly on the live locked `currentEntry`, so allow the new live-row field through.
    params.sessionTarget || params.pickedPool ? { preserveLoadState: false } : undefined,
  );
}
