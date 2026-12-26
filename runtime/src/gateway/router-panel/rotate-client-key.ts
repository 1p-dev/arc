/**
 * Shared zero-401 in-place rotation for an Arc-minted CLIProxyAPI client key (T-1206 / T-1212).
 *
 * Used by BOTH the operator-only gateway RPC (`routers.panel.rotateClientKey`) and the agent tool
 * (`providers` action=connect_router `rotate: true`) so both execute the exact same 4-step sequence:
 * 1. Acquire per-profile lock (`beginRouterKeyRotation`), add new key beside old key on the router,
 *    and verify the router accepts the new key (`GET /v1/models`).
 * 2. Replace the Vault item in place (keeping auth-profile binding, places, order, and `ownerBilling`
 *    untouched), bind the new key to the endpoint, record `recordRouterKeyRotation`, and flush caches.
 * 3. Verify the full turn path end to end with the new key (rolling back cleanly on failure if the
 *    old key was still on the router).
 * 4. Remove the old key from the router only after every reader sends the new one.
 */

import { beginRouterKeyRotation, recordRouterKeyRotation } from "../../agents/providers/router-key-rotation.js";
import {
  type VerifyRouterTurnConnectionParams,
  verifyRouterConnectionThroughTurnPath,
} from "../../agents/tools/providers-connect-router.verify.js";
import { bindCredential } from "../../infra/net/bound-credential-guard.js";
import { generateVaultSecretValue } from "../../vault/generate.js";
import {
  readRouterMintedClientKey,
  replaceRouterMintedClientKey,
  type StoredProviderVaultCredential,
} from "../../vault/provider-credentials.js";
import { addRotatedRouterClientKey, removeRouterClientKey, verifyRouterClientKey } from "./client-key.js";
import type { RouterVaultReadResult } from "./vault-key.js";

export type RotateMintedClientKeyDeps = {
  readManagementKey?: (itemId: string) => Promise<RouterVaultReadResult>;
  makeKey?: () => string;
  readMintedKey?: typeof readRouterMintedClientKey;
  replaceStoredKey?: typeof replaceRouterMintedClientKey;
  addRotatedKey?: typeof addRotatedRouterClientKey;
  removeKey?: typeof removeRouterClientKey;
  verifyKey?: typeof verifyRouterClientKey;
  recordRotation?: typeof recordRouterKeyRotation;
  flushCaches: () => Promise<void>;
  verifyLive?: (params: VerifyRouterTurnConnectionParams) => Promise<{ ok: true } | { ok: false; message: string }>;
};

export type RotateMintedClientKeyParams = {
  provider: string;
  label: string;
  endpoint: string;
  routerRoot: string;
  managementKeyItemId: string;
  projectId?: string;
  /** Skip the turn-path live probe when the provider or account is intentionally kept off (step 1 already verified the router accepts the key). */
  skipLiveTurnCheck?: boolean;
  deps: RotateMintedClientKeyDeps;
};

export type RotateMintedClientKeyResult =
  | {
      ok: true;
      profileId: string;
      updated: StoredProviderVaultCredential;
      oldKeyLine: string;
    }
  | {
      ok: false;
      code:
        | "rotation_in_progress"
        | "vault_unavailable"
        | "refused"
        | "router_refused"
        | "client_key_not_live"
        | "vault_replace_failed";
      message: string;
    };

/**
 * One rotation per connection at a time, from minting the new key to removing the old one (T-1206): two at once would
 * each add a key, and the one recorded first would stay live on the router with nothing in Arc that knows it.
 */
export async function rotateRouterMintedClientKeyInPlace(
  params: RotateMintedClientKeyParams,
): Promise<RotateMintedClientKeyResult> {
  const profileId = `${params.provider}:${params.label}`;
  const release = beginRouterKeyRotation(profileId);
  if (!release) {
    return {
      ok: false,
      code: "rotation_in_progress",
      message: `Nothing was rotated: a rotation is already in progress for ${profileId}. Try again once it has finished.`,
    };
  }
  try {
    return await rotateHeldMintedClientKey(params, profileId);
  } finally {
    release();
  }
}

async function rotateHeldMintedClientKey(
  params: RotateMintedClientKeyParams,
  profileId: string,
): Promise<RotateMintedClientKeyResult> {
  const { provider, label, endpoint, routerRoot, managementKeyItemId, projectId, deps } = params;
  const existingMinted = await (deps.readMintedKey ?? readRouterMintedClientKey)({
    provider,
    label,
    expectedEndpoint: endpoint,
  });
  if (!existingMinted.ok) {
    return {
      ok: false,
      code: existingMinted.reason === "unavailable" ? "vault_unavailable" : "refused",
      message: `Nothing was rotated: ${existingMinted.message}.`,
    };
  }
  const newClientKey = (deps.makeKey ?? (() => generateVaultSecretValue({ length: 48, format: "hex" })))();
  if (!newClientKey.trim() || newClientKey.trim() === existingMinted.value.trim()) {
    return {
      ok: false,
      code: "refused",
      message: "Nothing was rotated: the newly generated client key matched the existing key.",
    };
  }
  const addRotatedKey = deps.addRotatedKey ?? addRotatedRouterClientKey;
  const removeRouterKey = deps.removeKey ?? removeRouterClientKey;
  const replaceStoredKey = deps.replaceStoredKey ?? replaceRouterMintedClientKey;
  const recordRotation = deps.recordRotation ?? recordRouterKeyRotation;
  const oldClientKey = existingMinted.value;
  const routerReplaceBase = {
    provider,
    routerRoot,
    managementKeyItemId,
    ...(deps.readManagementKey ? { readManagementKey: deps.readManagementKey } : {}),
  };

  // 1. Add the new key beside the old one, and wait for the router to take it.
  const added = await addRotatedKey({ ...routerReplaceBase, oldClientKey, newClientKey });
  if (!added.ok) {
    return {
      ok: false,
      code: "router_refused",
      message: `Nothing was rotated: ${added.message}.`,
    };
  }
  const oldKeyWasOnRouter = added.oldKeyPresent;
  const previousKeyState = oldKeyWasOnRouter
    ? "the previous key was never removed"
    : "the previous key was already gone from the router, and was not put back";
  const removeNewKey = async (): Promise<{ ok: boolean; line: string }> => {
    const removedNew = await removeRouterKey({ ...routerReplaceBase, clientKey: newClientKey });
    return removedNew.ok
      ? { ok: true, line: `The new key was taken off the router again; ${previousKeyState}.` }
      : {
          ok: false,
          line: `The new key could not be taken off the router again (${removedNew.message}); ${previousKeyState}`,
        };
  };
  const routerTook = await (deps.verifyKey ?? verifyRouterClientKey)({ routerRoot, clientKey: newClientKey });
  if (!routerTook.ok) {
    const removed = await removeNewKey();
    const removedLine = removed.ok
      ? removed.line
      : `${removed.line}: remove the extra client key in CLIProxyAPI's panel.`;
    return {
      ok: false,
      code: "client_key_not_live",
      message: `Nothing was rotated: the router did not take the new key (${routerTook.message}). ${removedLine}`,
    };
  }

  // 2. Switch Arc over: the Vault item, then every reader still holding the old key through the rotation map, then caches.
  let updated: StoredProviderVaultCredential;
  try {
    updated = await replaceStoredKey({
      provider,
      label,
      value: newClientKey,
      boundEndpoint: endpoint,
      ...(projectId !== undefined ? { projectId } : {}),
    });
  } catch (error) {
    const removed = await removeNewKey();
    const removedLine = removed.ok
      ? removed.line
      : `${removed.line}: remove the extra client key in CLIProxyAPI's panel.`;
    return {
      ok: false,
      code: "vault_replace_failed",
      message: `Rotation failed while updating the Vault item (${error instanceof Error ? error.message : String(error)}). ${removedLine}`,
    };
  }
  bindCredential({
    value: newClientKey,
    label: `Vault item ${updated.ref.id}`,
    source: "vault-binding",
    scope: `vault:${updated.ref.id}`,
    origins: () => [endpoint],
  });
  recordRotation({ connectionProfileId: profileId, retiredKey: oldClientKey, currentKey: newClientKey });
  await deps.flushCaches();

  // 3. Check the turn path end to end with the new key (skipped when the provider or account stays off, since step 1 already verified the router took the key).
  const verified = params.skipLiveTurnCheck
    ? { ok: true as const }
    : await (deps.verifyLive ?? verifyRouterConnectionThroughTurnPath)({
        provider,
        profileId,
        expectedRouterRoot: routerRoot,
      });
  if (!verified.ok) {
    if (!oldKeyWasOnRouter) {
      return {
        ok: false,
        code: "client_key_not_live",
        message: `Rotated, live check failed: ${verified.message}. The old key was already gone from the router, so the new key stays in both places instead of restoring the old one.`,
      };
    }
    let vaultRestoreProblem: string | undefined;
    try {
      await replaceStoredKey({
        provider,
        label,
        value: oldClientKey,
        boundEndpoint: endpoint,
        ...(projectId !== undefined ? { projectId } : {}),
      });
    } catch (error) {
      vaultRestoreProblem = error instanceof Error ? error.message : String(error);
    }
    if (vaultRestoreProblem) {
      return {
        ok: false,
        code: "client_key_not_live",
        message: `Rotated, live check failed: ${verified.message}. The Vault item could not be restored to the previous key (${vaultRestoreProblem}); its item is ${updated.ref.id}, so the new key stays in use and both keys stay on the router: rotate again to finish.`,
      };
    }
    recordRotation({ connectionProfileId: profileId, retiredKey: newClientKey, currentKey: oldClientKey });
    await deps.flushCaches();
    const removed = await removeNewKey();
    const removedLine = removed.ok
      ? removed.line
      : `${removed.line}: remove the extra client key in CLIProxyAPI's panel.`;
    return {
      ok: false,
      code: "client_key_not_live",
      message: `Rotation failed: ${verified.message}. The Vault item was restored to the previous key. ${removedLine}`,
    };
  }

  // 4. Only now take the old key off the router. Every reader sends the new key, so nothing is refused.
  let oldKeyLine = "the previous key was already gone from the router.";
  if (oldKeyWasOnRouter) {
    const removedOld = await removeRouterKey({ ...routerReplaceBase, clientKey: oldClientKey });
    oldKeyLine = removedOld.ok
      ? "then removed the previous key from the router."
      : `the previous key is still on the router (${removedOld.message}): remove it in CLIProxyAPI's panel, or rotate again.`;
  }

  return {
    ok: true,
    profileId,
    updated,
    oldKeyLine,
  };
}
