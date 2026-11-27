import { loadConfig } from "../config/config.js";
import { SessionStore, updateSessionStoreKeys } from "../config/sessions.js";
import { migrateAndPruneGatewaySessionStoreKey, resolveGatewaySessionStoreTarget } from "./session-utils.js";

function resolveParentTarget(parentKey: string) {
  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({ cfg, key: parentKey });
  return { cfg, target, storePath: target.storePath };
}

/**
 * Remove `childKeys` from `parentKey`'s `childSessionKeys` backlink list.
 * Returns true when no store spelling of `parentKey` retains any of `childKeys`.
 */
export async function removeChildBacklink(params: {
  parentKey: string | undefined;
  childKeys: string[];
}): Promise<boolean> {
  const parentKey = params.parentKey?.trim();
  if (!parentKey) {
    return true;
  }
  const childKeys = new Set(params.childKeys.map((key) => key.trim()).filter(Boolean));
  const { cfg, target, storePath } = resolveParentTarget(parentKey);
  // Bounded, not whole-map (#735). Multi-key: the migrate-and-prune moves the
  // survivor onto the canonical key and deletes the other spellings, so the
  // write stays multi-key and reads only the spellings it can touch.
  await updateSessionStoreKeys({
    storePath,
    caller: "gateway:sessions-rpc",
    sessionKeys: target.storeKeys,
    mutate: (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg,
        key: parentKey,
        store,
      });
      const parent = store[primaryKey];
      if (!parent || !Array.isArray(parent.childSessionKeys)) {
        return;
      }
      const childSessionKeys = parent.childSessionKeys.filter((key) => !childKeys.has(key));
      if (childSessionKeys.length === parent.childSessionKeys.length) {
        return;
      }
      store[primaryKey] = { ...parent, childSessionKeys, updatedAt: Date.now() };
    },
  });
  return target.storeKeys.every((storeKey) => {
    const entry = SessionStore.get(storePath, storeKey);
    return !entry?.childSessionKeys?.some((childKey) => childKeys.has(childKey));
  });
}

/**
 * Add `childKey` to `parentKey`'s `childSessionKeys` backlink list and verify
 * that it is present on the persisted parent entry.
 */
export async function addChildBacklink(params: { parentKey: string | undefined; childKey: string }): Promise<boolean> {
  const parentKey = params.parentKey?.trim();
  const childKey = params.childKey.trim();
  if (!parentKey) {
    return true;
  }
  if (!childKey) {
    return false;
  }
  const { cfg, target, storePath } = resolveParentTarget(parentKey);
  // Bounded, not whole-map (#735). Same multi-key migrate-and-prune shape.
  await updateSessionStoreKeys({
    storePath,
    caller: "gateway:sessions-rpc",
    sessionKeys: target.storeKeys,
    mutate: (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg,
        key: parentKey,
        store,
      });
      const parent = store[primaryKey];
      if (!parent) {
        return;
      }
      const childSessionKeys = Array.isArray(parent.childSessionKeys) ? parent.childSessionKeys : [];
      if (childSessionKeys.includes(childKey)) {
        return;
      }
      store[primaryKey] = {
        ...parent,
        childSessionKeys: [...childSessionKeys, childKey],
        updatedAt: Date.now(),
      };
    },
  });
  return target.storeKeys.some(
    (storeKey) => SessionStore.get(storePath, storeKey)?.childSessionKeys?.includes(childKey) === true,
  );
}
