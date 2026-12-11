/**
 * `onboard.auth.remove`: delete a stored credential and every trace of it.
 *
 * Two stores to keep in step -- the auth-profile store and runtime config -- and
 * the handler FAILS CLOSED between them: if the store cannot be read or its lock
 * cannot be taken, config is left untouched rather than stripped of references
 * to a credential that is still on disk (#351).
 *
 * The config side is the last raw-writer in this chunk. Canonical goes through
 * `mutateConfigFile`; legacy copies go through `findLegacyConfigFiles`, which
 * excludes anything aliasing the canonical file. `removeProfileReferencesFromConfig`
 * carries the order-list collapse rules -- an emptied provider key is deleted
 * rather than left as `[]`, because to a reader treating the list as exhaustive
 * an empty array says "no account is acceptable here".
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  resolvePlayerOneCanonicalAuthDir as getCanonicalAuthDir,
  resolvePlayerOneConfigPath as getConfigPath,
} from "../../canon/paths.js";
import { readConfigFileSnapshot } from "../../config/io.js";
import { writeLegacyConfigCopySync } from "../../config/legacy-config-copy.js";
import { SKIP_WRITE, mutateConfigFile } from "../../config/mutate.js";
import {
  removeRouterMintedClientKeysOnDisconnect,
  type RouterClientKeyLeftover,
} from "../../gateway/router-panel/client-key.js";
import {
  isCliProxyProviderRecord,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
} from "../../gateway/router-panel/config.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { deleteProviderVaultCredentials } from "../../vault/provider-credentials.js";
import { normalizeProviderId } from "../provider-id.js";
import { forgetRouterKeyRotation } from "../providers/router-key-rotation.js";
import { getProvider, readProviders } from "../providers/store.js";
import { clearVanishedRouterCopyPoolsForConnection } from "../routing/pool-membership.js";
import { removeProfilesFromAccountPools } from "../routing/pools-store.js";
import { accountBackfillAttempts } from "./account-identity.js";
import type { Logger } from "./account-identity.js";
import {
  isVirtualOrRouterDerivedProfile,
  notifyAdapterOnDisconnect,
  resolveVirtualAccountAdapterForProvider,
  virtualAccountProfilesOf,
} from "./adapter-sync.js";
import { findLegacyConfigFiles, flushAuthCaches } from "./auth-config-patch.js";
import {
  findProviderConfigEntries,
  type ProviderConfigEntriesMatch,
  removeProfileReferencesFromConfig,
  removeProviderEntriesFromConfig,
  type StoredProfileOwnershipView,
} from "./config-profile-references.js";
import { listAgentDirs } from "./onboard-status.js";
import { deleteAuthProfile } from "./profiles.js";
import { loadAuthProfileStore, loadAuthProfileStoreForAgent, repairAuthProfileStoreReferences } from "./store.js";
import { isAuthSingleStore } from "./symlinks.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/** Why a router's derived account can't be removed on its own. */
export const ROUTER_DERIVED_REMOVE_REFUSED =
  "This account comes from the router: remove it in CLIProxyAPI (or take off its prefix there), or disconnect the router.";

/** What the operator confirms when the router connection's own account still has derived accounts. */
export function routerDerivedRemoveConfirmText(count: number): string {
  const accounts = count === 1 ? "1 account" : `${count} accounts`;
  return `This is the router's own account, and ${accounts} behind the router come from it. Remove it together with them? (Send the remove again with removeDerivedCount: ${count}.)`;
}

function resolveLiveConfigOwnershipContext(params: {
  providerIds: readonly string[];
  profileIds?: readonly string[];
  storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
}): {
  storedProfiles: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
  activeAdapterIds: Set<string>;
} {
  let storedProfiles: Readonly<Record<string, StoredProfileOwnershipView | undefined>> = params.storedProfiles ?? {};
  if (params.storedProfiles === undefined) {
    try {
      storedProfiles = loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles ?? {};
    } catch {
      storedProfiles = {};
    }
  }
  const targetProviderSet = new Set<string>();
  for (const raw of params.providerIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    targetProviderSet.add(trimmed.toLowerCase());
    targetProviderSet.add(normalizeProviderId(trimmed));
  }
  const removedProfiles = new Set((params.profileIds ?? []).map((id) => id.trim()).filter(Boolean));
  const activeAdapterIds = new Set<string>();

  try {
    for (const row of readProviders()) {
      const idLower = row.id.trim().toLowerCase();
      const idNorm = normalizeProviderId(row.id);
      if (targetProviderSet.has(idLower) || targetProviderSet.has(idNorm)) {
        continue;
      }
      if (idLower) {
        activeAdapterIds.add(idLower);
      }
      if (idNorm) {
        activeAdapterIds.add(idNorm);
      }
      const typeLower = row.type?.trim().toLowerCase();
      if (typeLower) {
        activeAdapterIds.add(typeLower);
      }
      const adapterId = resolveVirtualAccountAdapterForProvider(row.id, row)?.id?.trim().toLowerCase();
      if (adapterId) {
        activeAdapterIds.add(adapterId);
      }
    }
  } catch {
    // providers.db may be unavailable in isolated unit tests
  }

  for (const [profileId, cred] of Object.entries(storedProfiles)) {
    if (removedProfiles.has(profileId)) {
      continue;
    }
    if (isVirtualAccountCredential(cred as Parameters<typeof isVirtualAccountCredential>[0])) {
      const via = (cred as { via: { adapter: string; connectionProfileId: string } }).via;
      if (!removedProfiles.has(via.connectionProfileId.trim())) {
        const adapterLower = via.adapter.trim().toLowerCase();
        if (adapterLower) {
          activeAdapterIds.add(adapterLower);
        }
      }
    }
  }

  return { storedProfiles, activeAdapterIds };
}

/**
 * Inspect the RAW `1p.json` on disk (before `applyProvidersOverlay`) for any entries belonging to a
 * disconnecting provider or account (`models.providers.<id>`, `auth.profiles.*`, `auth.order.*`).
 * Returns empty lists when the config file is absent or unreadable.
 */
export async function readProviderConfigEntries(params: {
  providerIds: readonly string[];
  profileIds?: readonly string[];
  includeProviderWide: boolean;
  storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
}): Promise<ProviderConfigEntriesMatch> {
  try {
    const snapshot = await readConfigFileSnapshot();
    if (!snapshot.exists || !snapshot.parsed || typeof snapshot.parsed !== "object") {
      return { entries: [], modelsProviderKeys: [], authProfileKeys: [], authOrderKeys: [] };
    }
    const ownership = resolveLiveConfigOwnershipContext({
      providerIds: params.providerIds,
      profileIds: params.profileIds,
      storedProfiles: params.storedProfiles,
    });
    return findProviderConfigEntries(snapshot.parsed as Record<string, unknown>, {
      providerIds: params.providerIds,
      profileIds: params.profileIds,
      includeProviderWide: params.includeProviderWide,
      storedProfiles: ownership.storedProfiles,
      activeAdapterIds: ownership.activeAdapterIds,
    });
  } catch {
    return { entries: [], modelsProviderKeys: [], authProfileKeys: [], authOrderKeys: [] };
  }
}

/**
 * Remove a disconnecting provider's `1p.json` entries (`models.providers.<id>`, `auth.profiles.*`, `auth.order.*`)
 * through Player One's locked config transaction, plus any non-aliasing legacy config copies.
 * When `allowedEntries` is supplied, only entries in that confirmed set are removed; newly appeared entries
 * are left untouched and returned in `skippedEntries`.
 */
export async function removeProviderConfigEntries(params: {
  providerIds: readonly string[];
  profileIds?: readonly string[];
  removeProviderWide: boolean;
  allowedEntries?: readonly string[];
  storedProfiles?: Readonly<Record<string, StoredProfileOwnershipView | undefined>>;
  stateDir: string;
  log?: Pick<Logger, "info" | "warn">;
}): Promise<{ removedEntries: string[]; skippedEntries: string[]; removedModelsProvider: boolean; failed: boolean }> {
  const canonicalConfigPath = getConfigPath();
  const ownership = resolveLiveConfigOwnershipContext({
    providerIds: params.providerIds,
    profileIds: params.profileIds,
    storedProfiles: params.storedProfiles,
  });
  let removedEntries: string[] = [];
  let skippedEntries: string[] = [];
  let failed = false;
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        const res = removeProviderEntriesFromConfig(config, {
          providerIds: params.providerIds,
          profileIds: params.profileIds,
          removeProviderWide: params.removeProviderWide,
          allowedEntries: params.allowedEntries,
          storedProfiles: ownership.storedProfiles,
          activeAdapterIds: ownership.activeAdapterIds,
        });
        removedEntries = res.removedEntries;
        skippedEntries = res.skippedEntries;
        return removedEntries.length > 0 ? true : SKIP_WRITE;
      },
      { label: "provider-disconnect-config-cleanup" },
    );
    if (outcome !== SKIP_WRITE && removedEntries.length > 0) {
      params.log?.info(
        `Removed provider config entries (${removedEntries.join(", ")}) from ${path.basename(canonicalConfigPath)}`,
      );
    }
    if (skippedEntries.length > 0) {
      params.log?.warn(
        `Left unconfirmed provider config entries (${skippedEntries.join(", ")}) untouched in ${path.basename(canonicalConfigPath)}`,
      );
    }
  } catch (err) {
    params.log?.warn(`Failed to patch ${path.basename(canonicalConfigPath)}: ${textFromUnknown(err)}`);
    removedEntries = [];
    skippedEntries = [];
    failed = true;
  }

  for (const configPath of findLegacyConfigFiles(params.stateDir, canonicalConfigPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      const config = JSON.parse(raw);
      const legacy = removeProviderEntriesFromConfig(config, {
        providerIds: params.providerIds,
        profileIds: params.profileIds,
        removeProviderWide: params.removeProviderWide,
        allowedEntries: params.allowedEntries,
        storedProfiles: ownership.storedProfiles,
        activeAdapterIds: ownership.activeAdapterIds,
      });
      if (legacy.removedEntries.length > 0) {
        writeLegacyConfigCopySync(configPath, config);
        params.log?.info(
          `Removed provider config entries (${legacy.removedEntries.join(", ")}) from ${path.basename(configPath)}`,
        );
      }
    } catch (err) {
      params.log?.warn(`Failed to patch ${path.basename(configPath)}: ${textFromUnknown(err)}`);
    }
  }

  const removedModelsProvider = removedEntries.some((entry) => entry.startsWith("models.providers."));
  return { removedEntries, skippedEntries, removedModelsProvider, failed };
}

/**
 * Handle `onboard.auth.remove` RPC.
 *
 * Removes a profile from auth-profiles.json across all agents and from
 * runtime config files. Then restarts via SIGUSR1.
 */
export type RouterDerivedRemoveConfirm = { derivedCount: number; derivedProfiles: string[] };

export async function handleOnboardAuthRemove(params: {
  profileId?: unknown;
  /** The operator's confirm to remove this many router accounts derived from the account with it (router S3). */
  removeDerivedCount?: unknown;
  stateDir: string;
  log: Logger;
}): Promise<
  | { ok: true; routerClientKeyLeftovers?: RouterClientKeyLeftover[]; configCleanupFailed?: true }
  | { ok: false; error: string; confirm?: RouterDerivedRemoveConfirm }
> {
  const { stateDir, log } = params;

  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  if (!profileId) {
    return { ok: false, error: "Missing profileId" };
  }

  // Env-var credentials (id starts with "env:") -- remove from config.env.vars.
  if (profileId.startsWith("env:")) {
    const envVar = profileId.slice(4); // strip "env:" prefix
    // Canonical config under the lock with a snapshot refresh (#139): a raw
    // removal was invisible to the running runtime and its next own write
    // could resurrect the deleted credential on disk.
    const canonicalPath = getConfigPath();
    try {
      const outcome = await mutateConfigFile(
        (config) => {
          if (!config.env?.vars?.[envVar]) {
            return SKIP_WRITE;
          }
          delete config.env.vars[envVar];
          return true;
        },
        { label: "auth-remove-env-var" },
      );
      if (outcome !== SKIP_WRITE) {
        log.info(`Removed env var ${envVar} from ${path.basename(canonicalPath)}`);
      }
    } catch (err) {
      log.warn(`Failed to patch ${path.basename(canonicalPath)}: ${textFromUnknown(err)}`);
    }
    // Legacy copies stay on the best-effort raw path (not the live config).
    for (const configPath of findLegacyConfigFiles(stateDir, canonicalPath)) {
      try {
        const raw = fs.readFileSync(configPath, "utf-8");
        const config = JSON.parse(raw);
        if (config.env?.vars?.[envVar]) {
          delete config.env.vars[envVar];
          writeLegacyConfigCopySync(configPath, config);
          log.info(`Removed env var ${envVar} from ${path.basename(configPath)}`);
        }
      } catch (err) {
        log.warn(`Failed to patch ${path.basename(configPath)}: ${textFromUnknown(err)}`);
      }
    }

    log.info(`Removed env var credential ${envVar}`);

    // Flush caches so the removed credential drops out of the runtime snapshot.
    flushAuthCaches(log);

    return { ok: true };
  }

  // Profile-based credentials -- remove from auth-profiles.json. Under single-store
  // (the default) operate on the canonical ONLY; looping per-agent dirs would
  // resurrect divergent files for symlink-less agents. When opted out, remove
  // across all agent dirs.
  const agentDirs = isAuthSingleStore() ? [getCanonicalAuthDir()] : listAgentDirs(stateDir);
  // A synced virtual account (or legacy router-derived account) belongs to its adapter/router connection:
  // it goes when the adapter stops listing it, or with the parent connection, never on its own.
  if (
    agentDirs.some((agentDir) =>
      isVirtualOrRouterDerivedProfile(loadAuthProfileStoreForAgent(agentDir).profiles, profileId),
    )
  ) {
    return { ok: false, error: ROUTER_DERIVED_REMOVE_REFUSED };
  }
  // A router/adapter connection's own account takes its synced virtual accounts with it, on the operator's confirm
  // for them: left behind they would sit on a dead key.
  const derivedByDir = new Map(
    agentDirs.map((agentDir) => [
      agentDir,
      virtualAccountProfilesOf(loadAuthProfileStoreForAgent(agentDir), profileId),
    ]),
  );
  const derivedProfiles = [...new Set([...derivedByDir.values()].flat())];
  const removeDerivedCount = typeof params.removeDerivedCount === "number" ? params.removeDerivedCount : undefined;
  if (derivedProfiles.length > 0 && removeDerivedCount !== derivedProfiles.length) {
    return {
      ok: false,
      error: routerDerivedRemoveConfirmText(derivedProfiles.length),
      confirm: { derivedCount: derivedProfiles.length, derivedProfiles },
    };
  }
  let removed = 0;
  let removedProvider: string | undefined;
  for (const agentDir of agentDirs) {
    try {
      const result = await deleteAuthProfile({
        profileId,
        agentDir,
        ...(derivedProfiles.length > 0 ? { withDerivedCount: derivedByDir.get(agentDir)?.length ?? 0 } : {}),
      });
      if (result.status === "derived_unconfirmed") {
        // The router's accounts changed since the confirm was asked: ask again for the count there is now.
        return {
          ok: false,
          error: routerDerivedRemoveConfirmText(result.derivedProfiles.length),
          confirm: { derivedCount: result.derivedProfiles.length, derivedProfiles: result.derivedProfiles },
        };
      }
      if (result.status === "store_unavailable") {
        log.warn(`Failed to remove profile from ${agentDir}: auth profile storage unavailable`);
        return {
          ok: false,
          error: `Could not remove ${profileId}: auth profile storage is unavailable. Provider configuration was left unchanged.`,
        };
      }
      if (result.status === "deleted") {
        removed += 1;
        removedProvider ??= result.profile.provider;
      } else {
        // A prior buggy removal may have deleted the credential but left order,
        // last-good, usage or account metadata behind. Repair those references
        // even when there is no remaining profile to return.
        const repaired = await repairAuthProfileStoreReferences({ agentDir });
        if (repaired === null) {
          log.warn(`Failed to verify removed profile references in ${agentDir}`);
          return {
            ok: false,
            error: `Could not verify removal of ${profileId}: auth profile storage is unavailable. Provider configuration was left unchanged.`,
          };
        }
      }
    } catch (err) {
      log.warn(`Failed to remove profile from ${agentDir}: ${textFromUnknown(err)}`);
      return {
        ok: false,
        error: `Could not remove ${profileId}: auth profile storage is unavailable. Provider configuration was left unchanged.`,
      };
    }
  }
  let routerClientKeyLeftovers: RouterClientKeyLeftover[] = [];
  if (removed > 0 && removedProvider) {
    try {
      removeProfilesFromAccountPools([profileId, ...derivedProfiles]);
      clearVanishedRouterCopyPoolsForConnection(profileId);
    } catch (err) {
      log.warn(`Auth profile ${profileId} pool cleanup skipped: ${textFromUnknown(err)}`);
    }
    const separator = profileId.indexOf(":");
    const label = separator >= 0 ? profileId.slice(separator + 1) : "default";
    // Remove any Arc-minted client key from CLIProxyAPI and invoke adapter.onDisconnect before the Vault item is deleted.
    // Never blocks local removal: leftovers are returned and logged without any secret value.
    // Nothing the connection rotated is swapped any more, and its current key leaves this process's memory (T-1206).
    forgetRouterKeyRotation(profileId);
    try {
      const providerRecord = getProvider(removedProvider);
      await notifyAdapterOnDisconnect({
        provider: removedProvider,
        connectionProfileId: profileId,
        providerRecord,
      });
      if (providerRecord && isCliProxyProviderRecord(providerRecord)) {
        const managementKeyItemId = readRouterPanelMeta(providerRecord.meta)?.managementKeyVaultItemId;
        const routerRoot = normalizeRouterUpstreamRootUrl(providerRecord.baseUrl);
        if (managementKeyItemId && routerRoot) {
          routerClientKeyLeftovers = await removeRouterMintedClientKeysOnDisconnect({
            provider: removedProvider,
            labels: [label],
            routerRoot,
            managementKeyItemId,
          });
          if (routerClientKeyLeftovers.length > 0) {
            log.warn(
              `Auth profile ${profileId} removed locally; router client key could not be removed from CLIProxyAPI: ${routerClientKeyLeftovers.map((entry) => entry.message).join("; ")}`,
            );
          }
        }
      }
    } catch (err) {
      log.warn(`Auth profile ${profileId} router client key cleanup skipped: ${textFromUnknown(err)}`);
    }
    try {
      await deleteProviderVaultCredentials({
        provider: removedProvider,
        labels: [label],
        profileIds: [profileId],
      });
    } catch (err) {
      log.warn(`Auth profile removed; encrypted vault cleanup remains pending: ${textFromUnknown(err)}`);
    }
  }
  // Drop any in-memory backfill cooldown so a re-add re-collects immediately.
  accountBackfillAttempts().delete(profileId);

  // Remove auth profile entry from runtime config files. Model routing owns the
  // next model choice; provider removal must not write stale default model IDs.
  // Canonical config under the lock with a snapshot refresh (#139): a raw
  // removal was invisible to the running runtime and its next own write could
  // resurrect the deleted profile entry on disk.
  const profileIdsToRemoveFromConfig = [profileId, ...derivedProfiles];
  const canonicalConfigPath = getConfigPath();
  let configCleanupFailed = false;
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        let changed = false;
        for (const id of profileIdsToRemoveFromConfig) {
          changed = removeProfileReferencesFromConfig(config, id) || changed;
        }
        return changed ? true : SKIP_WRITE;
      },
      { label: "auth-profile-remove" },
    );
    if (outcome !== SKIP_WRITE) {
      log.info(`Removed profile ${profileIdsToRemoveFromConfig.join(", ")} from ${path.basename(canonicalConfigPath)}`);
    }
  } catch (err) {
    configCleanupFailed = true;
    log.warn(`Failed to patch ${path.basename(canonicalConfigPath)}: ${textFromUnknown(err)}`);
  }
  // Legacy copies stay on the best-effort raw path (not the live config).
  for (const configPath of findLegacyConfigFiles(stateDir, canonicalConfigPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      const config = JSON.parse(raw);
      let fileChanged = false;
      for (const id of profileIdsToRemoveFromConfig) {
        fileChanged = removeProfileReferencesFromConfig(config, id) || fileChanged;
      }

      if (fileChanged) {
        writeLegacyConfigCopySync(configPath, config);
        log.info(`Removed profile ${profileIdsToRemoveFromConfig.join(", ")} from ${path.basename(configPath)}`);
      }
    } catch (err) {
      log.warn(`Failed to patch ${path.basename(configPath)}: ${textFromUnknown(err)}`);
    }
  }

  log.info(`Removed auth profile ${profileId} from ${removed} agent dir(s)`);

  // Flush caches so the removed profile drops out of the runtime snapshot.
  flushAuthCaches(log);

  return {
    ok: true,
    ...(routerClientKeyLeftovers.length > 0 ? { routerClientKeyLeftovers } : {}),
    ...(configCleanupFailed ? { configCleanupFailed: true } : {}),
  };
}
