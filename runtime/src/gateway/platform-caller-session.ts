/**
 * Session-store helpers for software platform callers (D-1126, T-b491e53fd0ad).
 *
 * Kept separate from `gateway/platform-caller.ts` so the auth/policy leaf imported by
 * `gateway/auth.ts` (and therefore `browser/control-auth.ts`) never statically pulls
 * `gateway/session-utils.ts` and the agent/tool graph into the browser bundle.
 */

import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../config/config.js";
import { mergeSessionEntry, updateSessionStoreKeys, type SessionEntry } from "../config/sessions.js";
import { MANAGE_IS_A_PERSONS_MESSAGE, platformCallerSessionStarter } from "./platform-caller.js";
import { migrateAndPruneGatewaySessionStoreKey, resolveGatewaySessionStoreTarget } from "./session-utils.js";

/**
 * Persist a newly created software-started session entry with `messageOrigin: "api"` and
 * `startedBy: "software:<actor>"`. Never overwrites an existing entry; if a non-matching entry
 * raced in concurrently, returns `{ ok: false }` without modifying the store.
 */
export async function ensurePlatformCallerNewSessionEntry(params: {
  cfg: PlayerOneConfig;
  storePath: string | undefined;
  rawSessionKey: string;
  actor: string | undefined;
}): Promise<{ ok: true; entry?: SessionEntry } | { ok: false; message: string }> {
  const starter = platformCallerSessionStarter(params.actor);
  if (!starter) {
    return { ok: false, message: MANAGE_IS_A_PERSONS_MESSAGE };
  }
  if (!params.storePath) {
    return { ok: true };
  }
  const target = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.rawSessionKey,
  });
  let refusedMessage: string | undefined;
  const persisted = await updateSessionStoreKeys({
    storePath: params.storePath,
    caller: "gateway:platform-caller-session",
    sessionKeys: target.storeKeys,
    mutate: (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg: params.cfg,
        key: params.rawSessionKey,
        store,
      });
      const existing = store[primaryKey];
      if (existing) {
        if (existing.ownerAuthority === true || existing.messageOrigin !== "api" || existing.startedBy !== starter) {
          refusedMessage = "Software callers may only target sessions they started.";
        }
        return existing;
      }
      const created = mergeSessionEntry(undefined, {
        sessionId: randomUUID(),
        updatedAt: Date.now(),
        messageOrigin: "api",
        startedBy: starter,
      });
      store[primaryKey] = created;
      return created;
    },
  });
  if (refusedMessage) {
    return { ok: false, message: refusedMessage };
  }
  return { ok: true, entry: persisted };
}
