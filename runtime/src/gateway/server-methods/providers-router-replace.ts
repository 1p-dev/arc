/**
 * Single-connection guard and replacement confirmation facts for CLIProxyAPI (`cliproxy`)
 * (T-1212, Mai's ruling from Frank's 1 Dec 2026 design).
 *
 * An install keeps one CLIProxyAPI connection (`cliproxy:default`). Connecting CLIProxyAPI
 * again while one exists must not silently overwrite it: `providers.connect` stops before
 * linking the new Vault item unless the caller sends `acknowledgeReplace` matching the
 * existing connection's fingerprint. Vault items are read by metadata only — secret material
 * is never decrypted or returned here.
 */

import { createHash } from "node:crypto";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { ensureAuthProfileStore, listProfilesForProvider } from "../../agents/auth-profiles.js";
import { authProfileDisplayName } from "../../agents/auth-profiles/accounts.js";
import { virtualAccountProfilesOf } from "../../agents/auth-profiles/adapter-sync.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { readProviders, type ProviderRecord } from "../../agents/providers/store.js";
import { poolsContainingProfiles } from "../../agents/routing/pool-membership.js";
import { ROUTER_MINTED_SOURCE_TYPE } from "../../vault/provenance.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultAuthorizationContext, VaultStoredItem } from "../../vault/types.js";
import {
  isCliProxyProviderRecord,
  isSameCliProxyRouterAddress,
  normalizeRouterUpstreamRootUrl,
  readRouterPanelMeta,
} from "../router-panel/config.js";
import { chatsSetToAccounts } from "./chats-on-accounts.js";
import { type RouterReplaceChats, routerReplaceChatsLine } from "./router-replace-chats.js";

export type CliProxyClientKeyKind = "minted" | "pasted" | "inline";

export type RouterReplaceConfirmFacts = {
  provider: string;
  existingProfileId: string;
  existingBaseUrl?: string;
  /** Non-secret key label: "Arc-managed key", the Vault item's title, or the profile label. */
  keyLabel: string;
  /** Last 4 characters (`…xxxx`) ONLY for legacy inline API keys; never set for Vault keys. */
  keyLastChars?: string;
  /** Non-secret kind of stored client key (never decrypts Vault material). */
  clientKeyKind?: CliProxyClientKeyKind;
  isMintedKey: boolean;
  managementKeyLinked: boolean;
  syncedAccountCount: number;
  poolNames: string[];
  sameRouter?: boolean;
  /** The chats set to the router's accounts; only on an answer that asks (`withChatsOnRouter`). */
  chats?: RouterReplaceChats;
  fingerprint: string;
};

export type CliProxyReplaceCheckResult =
  | { status: "allow"; mode: "connect" | "rotate" | "replace"; facts?: RouterReplaceConfirmFacts }
  | { status: "second_label_refused"; message: string }
  | { status: "confirm_required"; message: string; facts: RouterReplaceConfirmFacts };

function profileLabelOf(profileId: string): string {
  const separator = profileId.indexOf(":");
  return separator >= 0 ? profileId.slice(separator + 1) || "default" : "default";
}

function legacyInlineKeyLastChars(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length < 12) {
    return undefined;
  }
  return `…${trimmed.slice(-4)}`;
}

function routerMetadataContext(): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "providers.connect",
    operator: true,
    consumer: "providers.connect",
    purpose: "inspect existing router credential metadata for replace confirmation",
  };
}

async function readVaultItemMetadata(itemId: string): Promise<VaultStoredItem | undefined> {
  try {
    const service = await getVaultService();
    return await service.getManagedItem(routerMetadataContext(), itemId);
  } catch {
    return undefined;
  }
}

function existingOwnProfiles(providerId: string): {
  authStore: ReturnType<typeof ensureAuthProfileStore>;
  ownProfiles: string[];
} {
  const authStore = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), {
    allowKeychainPrompt: false,
  });
  const ownProfiles = listProfilesForProvider(authStore, providerId).filter(
    (id) => !isVirtualAccountCredential(authStore.profiles[id]),
  );
  return { authStore, ownProfiles };
}

/**
 * Safe display address for a CLIProxyAPI router (origin + path without `/v1`, no credentials/query/fragment).
 */
export function safeRouterDisplayAddress(baseUrl: string | undefined): string | undefined {
  return normalizeRouterUpstreamRootUrl(baseUrl);
}

/**
 * Describe an existing CLIProxyAPI connection for a one-time replacement confirmation.
 * Returns `undefined` when no CLIProxyAPI connection exists yet.
 */
export async function buildCliProxyReplaceConfirmFacts(params: {
  providerId: string;
  existing: ProviderRecord | undefined;
  nextBaseUrl?: string;
}): Promise<RouterReplaceConfirmFacts | undefined> {
  const { providerId, existing } = params;
  const { authStore, ownProfiles } = existingOwnProfiles(providerId);
  // Only an existing stored connection credential constitutes a connection to replace:
  // a bare seeded provider row with no auth profile yet is connecting its first key.
  if (ownProfiles.length === 0) {
    return undefined;
  }

  const defaultProfileId = `${providerId}:default`;
  const existingProfileId = ownProfiles.includes(defaultProfileId)
    ? defaultProfileId
    : (ownProfiles[0] ?? defaultProfileId);
  const label = profileLabelOf(existingProfileId);
  const cred = authStore.profiles[existingProfileId];
  const customName = cred ? authProfileDisplayName(cred) : undefined;

  let keyLabel = customName || label;
  let keyLastChars: string | undefined;
  let clientKeyKind: CliProxyClientKeyKind | undefined;
  let isMintedKey = false;
  let keyFingerprintPart = "none";

  if (cred?.type === "api_key" && cred.keyRef?.source === "vault") {
    const item = await readVaultItemMetadata(cred.keyRef.id);
    isMintedKey = item?.metadata.provenance?.sourceType?.trim() === ROUTER_MINTED_SOURCE_TYPE;
    clientKeyKind = isMintedKey ? "minted" : "pasted";
    if (isMintedKey) {
      keyLabel = "Arc-managed key";
    } else if (item?.metadata.title?.trim()) {
      keyLabel = item.metadata.title.trim();
    } else if (customName) {
      keyLabel = customName;
    } else {
      keyLabel = label;
    }
    keyFingerprintPart = `vault:${cred.keyRef.id}:${item?.currentVersion ?? 0}`;
  } else if (cred?.type === "api_key" && typeof cred.key === "string" && cred.key.trim()) {
    keyLastChars = legacyInlineKeyLastChars(cred.key);
    clientKeyKind = "inline";
    keyLabel = customName || label;
    keyFingerprintPart = `inline:${createHash("sha256").update(cred.key.trim(), "utf8").digest("hex").slice(0, 16)}`;
  }

  const derivedProfiles = ownProfiles.flatMap((id) => virtualAccountProfilesOf(authStore, id));
  const syncedAccountCount = derivedProfiles.length;
  let poolNames: string[] = [];
  try {
    poolNames = poolsContainingProfiles([...ownProfiles, ...derivedProfiles]).map((pool) => pool.name);
  } catch {
    // routing.db may be unavailable in isolated unit tests
    poolNames = [];
  }

  const existingBaseUrl = safeRouterDisplayAddress(existing?.baseUrl);
  const sameRouter =
    params.nextBaseUrl !== undefined ? isSameCliProxyRouterAddress(existing?.baseUrl, params.nextBaseUrl) : undefined;
  const managementKeyLinked = Boolean(readRouterPanelMeta(existing?.meta)?.managementKeyVaultItemId);

  const fingerprint = createHash("sha256")
    .update(
      [
        providerId,
        existingProfileId,
        existingBaseUrl ?? "",
        keyFingerprintPart,
        String(syncedAccountCount),
        poolNames.join(","),
        String(managementKeyLinked),
        String(isMintedKey),
      ].join("\u0000"),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);

  return {
    provider: providerId,
    existingProfileId,
    ...(existingBaseUrl ? { existingBaseUrl } : {}),
    keyLabel,
    ...(keyLastChars ? { keyLastChars } : {}),
    ...(clientKeyKind ? { clientKeyKind } : {}),
    isMintedKey,
    managementKeyLinked,
    syncedAccountCount,
    poolNames,
    ...(sameRouter !== undefined ? { sameRouter } : {}),
    fingerprint,
  };
}

/**
 * Read the non-secret client key kind (`minted`, `pasted`, or `inline`) for a CLIProxyAPI provider
 * row without decrypting any Vault material. Used by `routers.panel.status` so Router Settings
 * knows whether to offer one-click minted rotation or pasted Change key.
 */
export async function readCliProxyClientKeyKind(
  providerId: string,
  existing: ProviderRecord | undefined,
): Promise<CliProxyClientKeyKind | undefined> {
  const facts = await buildCliProxyReplaceConfirmFacts({ providerId, existing });
  return facts?.clientKeyKind;
}

/**
 * The facts with the chats set to the router's accounts, for an answer that asks. Kept out of
 * `buildCliProxyReplaceConfirmFacts`, which status reads call too, because it reads every chat; and out of the
 * fingerprint, so a chat picked meanwhile doesn't turn a given confirm down.
 */
export function withChatsOnRouter(facts: RouterReplaceConfirmFacts): RouterReplaceConfirmFacts {
  const { authStore, ownProfiles } = existingOwnProfiles(facts.provider);
  const accounts = ownProfiles.flatMap((id) => [id, ...virtualAccountProfilesOf(authStore, id)]);
  return { ...facts, chats: chatsSetToAccounts(accounts) };
}

export function formatRouterReplaceConfirmMessage(facts: RouterReplaceConfirmFacts): string {
  const addressPart = facts.existingBaseUrl ? ` at ${facts.existingBaseUrl}` : "";
  const keyPart = facts.keyLastChars ? `${facts.keyLabel} (${facts.keyLastChars})` : facts.keyLabel;
  const parts: string[] = [`This install already has a CLIProxyAPI connection${addressPart} (${keyPart}).`];
  if (facts.syncedAccountCount > 0 || facts.poolNames.length > 0) {
    const accountText =
      facts.syncedAccountCount === 1
        ? "1 synced account"
        : facts.syncedAccountCount > 1
          ? `${facts.syncedAccountCount} synced accounts`
          : undefined;
    const poolText = facts.poolNames.length > 0 ? `in ${facts.poolNames.join(", ")}` : undefined;
    if (accountText && poolText) {
      parts.push(`It currently has ${accountText} ${poolText}.`);
    } else if (accountText) {
      parts.push(`It currently has ${accountText}.`);
    } else if (poolText) {
      parts.push(`It is currently ${poolText}.`);
    }
  }
  parts.push(
    "Replacing this connection loses its places and billing settings. Chats set to this router's accounts will run on the new router's accounts with the same names, so a different account may pay.",
  );
  const chatsLine = routerReplaceChatsLine(facts.chats);
  if (chatsLine) {
    parts.push(chatsLine);
  }
  if (facts.managementKeyLinked && facts.sameRouter === false) {
    parts.push("Moving to another router address also unlinks its management key.");
  }
  parts.push(
    facts.isMintedKey
      ? "To rotate the client key on the same router without losing places, order, or billing, keep the same router address, use Rotate client key in Router Settings, or run providers connect_router with rotate: true."
      : "To rotate the client key on the same router without losing places, order, or billing, save the new key with the same router address or use Change key in Router Settings.",
  );
  parts.push("Confirm replacing the existing CLIProxyAPI connection to continue.");
  return parts.join(" ");
}

/**
 * Enforce single-connection rules for `cliproxy` on `providers.connect` before any Vault link or write.
 * Saving a new key on the SAME normalized router address is an in-place rotation (no replace confirm);
 * saving on a DIFFERENT address (or when the existing address is missing/invalid) requires `acknowledgeReplace`.
 */
export async function checkCliProxyReplace(params: {
  providerId: string;
  profileId: string;
  existing: ProviderRecord | undefined;
  nextBaseUrl?: string;
  acknowledgeReplace?: string;
}): Promise<CliProxyReplaceCheckResult> {
  const { providerId, profileId, existing, nextBaseUrl, acknowledgeReplace } = params;
  // Also refuse a second CLIProxyAPI connection added under a different provider id (e.g. custom id with type=cliproxy).
  let otherCliProxyProfile: string | undefined;
  try {
    const cliProxyIds = new Set<string>(["cliproxy"]);
    for (const rec of readProviders()) {
      if (rec.type?.trim().toLowerCase() === "cliproxy") {
        cliProxyIds.add(rec.id.trim().toLowerCase());
      }
    }
    const targetId = providerId.trim().toLowerCase();
    for (const id of cliProxyIds) {
      if (id === targetId) {
        continue;
      }
      const { ownProfiles: otherProfiles } = existingOwnProfiles(id);
      if (otherProfiles.length > 0) {
        otherCliProxyProfile = otherProfiles.includes(`${id}:default`) ? `${id}:default` : otherProfiles[0];
        break;
      }
    }
  } catch {
    // Providers store may be unavailable in isolated tests.
  }
  if (otherCliProxyProfile) {
    return {
      status: "second_label_refused",
      message: `This install keeps one CLIProxyAPI connection (${otherCliProxyProfile}). Replace ${otherCliProxyProfile} instead of adding another CLIProxyAPI connection (${profileId}).`,
    };
  }

  const { ownProfiles } = existingOwnProfiles(providerId);

  if (ownProfiles.length > 0 && !ownProfiles.includes(profileId)) {
    const existingProfileId = ownProfiles.includes(`${providerId}:default`) ? `${providerId}:default` : ownProfiles[0];
    return {
      status: "second_label_refused",
      message: `This install keeps one CLIProxyAPI connection (${existingProfileId}). Replace ${existingProfileId} instead of adding a second label (${profileId}).`,
    };
  }

  const facts = await buildCliProxyReplaceConfirmFacts({
    providerId,
    existing,
    nextBaseUrl,
  });
  if (!facts) {
    return { status: "allow", mode: "connect" };
  }

  // Same router address + same connection profile = in-place key rotation (T-1212 PR 2): no replace confirm.
  if (
    existing &&
    isCliProxyProviderRecord(existing) &&
    profileId === facts.existingProfileId &&
    isSameCliProxyRouterAddress(existing.baseUrl, nextBaseUrl)
  ) {
    return { status: "allow", mode: "rotate", facts };
  }

  if (acknowledgeReplace && acknowledgeReplace.trim() === facts.fingerprint) {
    return { status: "allow", mode: "replace", facts };
  }

  const asked = withChatsOnRouter(facts);
  return {
    status: "confirm_required",
    message: formatRouterReplaceConfirmMessage(asked),
    facts: asked,
  };
}
