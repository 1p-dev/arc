import { PLAYER_ONE_PLAN_SOURCE_TYPE, playerOnePlanIdOfProfile } from "../canon/player-one-plans.js";
import { PLATFORM_MANAGED_KEY_LINK_REFUSAL, isPlatformManagedVaultItem } from "./managed-items.js";
import { oauthVaultSourceId } from "./oauth-credentials.js";
import { ROUTER_MINTED_SOURCE_TYPE } from "./provenance.js";
import {
  type KeyLinkConfirmFacts,
  linkConfirmed,
  otherProviderKeyLink,
  ownImportKeyLink,
  type ProviderCredentialDestination,
  providerCredentialDestinationProblem,
  routerMintedEndpoint,
} from "./provider-credential-destination.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultRef, VaultStoredItem } from "./types.js";

const PROVIDER_CONNECT_SOURCE = "provider-connect";
const PROVIDER_TAG = "model-provider";
const NATIVE_VAULT_REF_KEYS = new Set(["source", "provider", "id"]);

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

export class ProviderVaultCredentialInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderVaultCredentialInputError";
  }
}

/**
 * The link goes ahead only after a confirm, and none was given for it: `facts` is what the confirm names (the item, the
 * provider it was stored for or the agent that put it there, and the host it would go to). An agent's `providers`
 * tool turns it into the confirm step; the gateway sends `facts` back as the error's details.
 */
export class ProviderKeyLinkConfirmNeededError extends ProviderVaultCredentialInputError {
  readonly facts: KeyLinkConfirmFacts;

  constructor(facts: KeyLinkConfirmFacts) {
    super(
      facts.reason === "other-provider"
        ? `credentialRef "${facts.itemTitle}" was stored for ${facts.originalProvider}; connecting it as ${facts.provider} sends it to ${facts.endpoint}, where ${facts.originalProvider} already sends it. It links after a confirm (the providers tool's connect asks for one)`
        : `credentialRef "${facts.itemTitle}" is a key ${facts.createdBy} put in the Vault itself; connecting it as ${facts.provider} sends it to ${facts.endpoint}. It links after a confirm (the providers tool's connect asks for one)`,
    );
    this.name = "ProviderKeyLinkConfirmNeededError";
    this.facts = facts;
  }
}

export function parseProviderVaultRef(value: unknown): VaultRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderVaultCredentialInputError(
      "credentialRef must be a native VaultRef object; raw credentials and legacy vault tokens are not accepted",
    );
  }
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !NATIVE_VAULT_REF_KEYS.has(key))) {
    throw new ProviderVaultCredentialInputError("credentialRef must contain only source, provider, and id");
  }
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id || id.length > 200) {
    throw new ProviderVaultCredentialInputError("credentialRef must be a native VaultRef object");
  }
  return { source: "vault", provider: "player-one", id };
}

function normalizeProvider(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  if (!normalized) {
    throw new ProviderVaultCredentialInputError("provider credential requires a provider");
  }
  return normalized;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase() || "default";
}

function operatorContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "providers.connect",
    projectId: projectId?.trim() || undefined,
    operator: true,
    consumer: "providers.connect",
    purpose: "link a provider credential",
  };
}

function providerIntegrationContext(provider: string, projectId?: string): VaultAuthorizationContext {
  const principalId = `provider:${provider}`;
  return {
    principalType: "integration",
    principalId,
    projectId,
    consumer: principalId,
    purpose: "provider credential use",
  };
}

export function providerVaultSourceId(provider: string, label: string): string {
  return `${PROVIDER_CONNECT_SOURCE}:${provider.trim().toLowerCase()}:${label.trim().toLowerCase()}`;
}

/** The stable source id of the router client key the gateway made for `<provider>:<label>` (`router-minted`). */
export function routerMintedVaultSourceId(provider: string, label: string): string {
  return `${ROUTER_MINTED_SOURCE_TYPE}:${provider.trim().toLowerCase()}:${label.trim().toLowerCase()}`;
}

export interface StoredProviderVaultCredential {
  sourceId: string;
  ref: VaultRef;
  item: VaultStoredItem;
}

type ProviderVaultCredentialInput = {
  provider: string;
  label: string;
  ref: unknown;
  credentialType?: "api_key" | "token";
  projectId?: string;
  /** Where the connection will send the key (provider-credential-destination.ts). */
  destination: ProviderCredentialDestination;
};

type ProviderVaultCredentialDependencies = {
  service?: VaultService;
  context?: VaultAuthorizationContext;
  now?: () => number;
};

async function inspectProviderVaultCredential(input: {
  provider: string;
  ref: unknown;
  projectId?: string;
  destination: ProviderCredentialDestination;
  service: VaultService;
  context: VaultAuthorizationContext;
  now: number;
}): Promise<{ ref: VaultRef; item: VaultStoredItem }> {
  const ref = parseProviderVaultRef(input.ref);
  const item = await input.service.getManagedItem(input.context, ref.id);
  if (item.status !== "active") {
    throw new ProviderVaultCredentialInputError("credentialRef must reference an active vault item");
  }
  if (item.expiresAt !== undefined) {
    throw new ProviderVaultCredentialInputError(
      "credentialRef must reference a permanent captured item, not a temporary secret entry",
    );
  }
  const expectedProjectId = input.projectId?.trim() || input.context.projectId?.trim();
  if (expectedProjectId && item.projectId && item.projectId !== expectedProjectId) {
    throw new ProviderVaultCredentialInputError("credentialRef belongs to a different project");
  }
  if (item.metadata.kind !== "api-key" && item.metadata.kind !== "secret-text") {
    throw new ProviderVaultCredentialInputError("credentialRef must reference an API key or captured secret item");
  }
  // A key the platform owns (a Player One AI plan's, Player One Voice's) is Player One's, not the operator's: no
  // account takes it, for any provider, confirmed or not. Its own sync writes its account directly, never through here.
  if (isPlatformManagedVaultItem(item.metadata)) {
    throw new ProviderVaultCredentialInputError(PLATFORM_MANAGED_KEY_LINK_REFUSAL);
  }
  const provenanceProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
  if (provenanceProvider && provenanceProvider !== input.provider) {
    // Stored for another provider: only to a host that provider already sends it to, after a confirm.
    const crossing = otherProviderKeyLink({
      provider: input.provider,
      originalProvider: provenanceProvider,
      item,
      destination: input.destination,
    });
    if ("problem" in crossing) {
      throw new ProviderVaultCredentialInputError(crossing.problem);
    }
    requireConfirmedLink(crossing.facts, input.destination);
    return { ref, item };
  }
  const destinationProblem = providerCredentialDestinationProblem({
    provider: input.provider,
    item,
    destination: input.destination,
    now: input.now,
  });
  if (destinationProblem) {
    // The asking agent's own key to a custom endpoint goes after a confirm; anything else stays refused.
    const own = ownImportKeyLink({ provider: input.provider, item, destination: input.destination });
    if (!own) {
      throw new ProviderVaultCredentialInputError(destinationProblem);
    }
    requireConfirmedLink(own.facts, input.destination);
  }
  return { ref, item };
}

function requireConfirmedLink(facts: KeyLinkConfirmFacts, destination: ProviderCredentialDestination): void {
  if (!linkConfirmed(facts, destination)) {
    throw new ProviderKeyLinkConfirmNeededError(facts);
  }
}

function providerCredentialMetadata(input: {
  provider: string;
  label: string;
  credentialType?: "api_key" | "token";
  previous?: VaultItemMetadata;
}): VaultItemMetadata {
  const { provider, label, previous } = input;
  const sourceId = providerVaultSourceId(provider, label);
  const integration = `provider:${provider}`;
  const credentialLabel = input.credentialType === "token" ? "token" : "API key";
  const title = `${provider} ${credentialLabel}${label === "default" ? "" : ` (${label})`}`;
  return {
    kind: "api-key",
    title: previous?.title ?? title,
    description:
      previous?.description ??
      `${credentialLabel === "token" ? "Bearer token" : "API credential"} for the ${provider} provider${label === "default" ? "" : ` account ${label}`}.`,
    tags: unique([
      ...(previous?.tags ?? []),
      PROVIDER_TAG,
      "provider",
      provider,
      input.credentialType === "token" ? "token" : undefined,
    ]),
    aliases: unique([
      ...(previous?.aliases ?? []),
      `${provider}:${label}`,
      `${provider} api key`,
      label === "default" ? undefined : label,
    ]),
    provenance: {
      ...previous?.provenance,
      sourceType: previous?.provenance?.sourceType ?? PROVIDER_CONNECT_SOURCE,
      sourceId: previous?.provenance?.sourceId ?? sourceId,
      sourceName: previous?.provenance?.sourceName ?? `${provider}:${label}`,
      // A key stored for another provider keeps naming it after a confirmed link to this one: that is what it was
      // entered for, and where the link rule looks for the host it already goes to.
      provider: previous?.provenance?.provider?.trim() ? previous.provenance.provider : provider,
      accountHint: previous?.provenance?.accountHint ?? label,
      consumers: unique([...(previous?.provenance?.consumers ?? []), integration]),
      importedAt: previous?.provenance?.importedAt ?? Date.now(),
    },
  };
}

async function ensureProviderIntegrationGrant(input: {
  service: VaultService;
  context: VaultAuthorizationContext;
  itemId: string;
  provider: string;
}): Promise<void> {
  const integration = `provider:${input.provider}`;
  const grants = await input.service.listItemGrants(input.context, input.itemId);
  if (
    grants.some(
      (grant) =>
        grant.principalType === "integration" && grant.principalId === integration && grant.actions.includes("use"),
    )
  ) {
    return;
  }
  await input.service.grantItem(input.context, {
    itemId: input.itemId,
    principalType: "integration",
    principalId: integration,
    actions: ["use"],
  });
}

/**
 * Adopt an existing vault item (an API key or a captured secret) for a provider
 * without receiving or copying its material. The existing item remains the
 * single credential owner; this only adds provider metadata and the minimum
 * server-side use grant. Where the connection may send it is checked first
 * (provider-credential-destination.ts).
 */
export async function linkProviderVaultCredential(
  input: ProviderVaultCredentialInput,
  dependencies: ProviderVaultCredentialDependencies = {},
): Promise<StoredProviderVaultCredential> {
  const provider = normalizeProvider(input.provider);
  const label = normalizeLabel(input.label);
  const context = dependencies.context ?? operatorContext(input.projectId);
  const service = dependencies.service ?? (await getVaultService());
  const { ref, item } = await inspectProviderVaultCredential({
    provider,
    ref: input.ref,
    projectId: input.projectId,
    destination: input.destination,
    service,
    context,
    now: dependencies.now?.() ?? Date.now(),
  });

  const metadata = providerCredentialMetadata({
    provider,
    label,
    credentialType: input.credentialType,
    previous: item.metadata,
  });
  const linkedItem =
    JSON.stringify(metadata) === JSON.stringify(item.metadata)
      ? item
      : await service.updateItemMetadata(context, item.id, metadata);
  await ensureProviderIntegrationGrant({
    service,
    context,
    itemId: linkedItem.id,
    provider,
  });
  return {
    sourceId: linkedItem.metadata.provenance?.sourceId ?? providerVaultSourceId(provider, label),
    ref,
    item: linkedItem,
  };
}

/**
 * Validate a captured credential before adopting it for a provider. A failed
 * validation leaves the item's metadata and grants unchanged; only a successful
 * callback proceeds to the normal provider link. The version check prevents a
 * concurrent rotation from linking material other than what was validated.
 */
export async function validateAndLinkProviderVaultCredential(
  input: ProviderVaultCredentialInput,
  validate: (credential: string) => Promise<void>,
  dependencies: ProviderVaultCredentialDependencies = {},
): Promise<StoredProviderVaultCredential> {
  const provider = normalizeProvider(input.provider);
  const label = normalizeLabel(input.label);
  const context = dependencies.context ?? operatorContext(input.projectId);
  const service = dependencies.service ?? (await getVaultService());
  const { ref, item } = await inspectProviderVaultCredential({
    provider,
    ref: input.ref,
    projectId: input.projectId,
    destination: input.destination,
    service,
    context,
    now: dependencies.now?.() ?? Date.now(),
  });

  const material = await service.readManagedMaterialForValidation(context, item.id);
  try {
    await validate(material.toString("utf8"));
  } finally {
    material.fill(0);
  }

  const metadata = providerCredentialMetadata({
    provider,
    label,
    credentialType: input.credentialType,
    previous: item.metadata,
  });
  let linkedItem: VaultStoredItem;
  try {
    linkedItem = await service.updateItemMetadataIfVersion(context, item.id, item.currentVersion, metadata);
  } catch (error) {
    if (error instanceof Error && error.message.includes("changed")) {
      throw new ProviderVaultCredentialInputError(
        "credentialRef changed while it was being validated; try connecting again",
      );
    }
    throw error;
  }
  await ensureProviderIntegrationGrant({
    service,
    context,
    itemId: linkedItem.id,
    provider,
  });
  return {
    sourceId: linkedItem.metadata.provenance?.sourceId ?? providerVaultSourceId(provider, label),
    ref,
    item: linkedItem,
  };
}

export async function withProviderVaultCredential<T>(
  input: ProviderVaultCredentialInput,
  use: (credential: string, linked: StoredProviderVaultCredential) => Promise<T>,
  dependencies: ProviderVaultCredentialDependencies = {},
): Promise<T> {
  const provider = normalizeProvider(input.provider);
  const context = dependencies.context ?? operatorContext(input.projectId);
  const service = dependencies.service ?? (await getVaultService());
  const linked = await linkProviderVaultCredential({ ...input, provider }, { ...dependencies, service, context });
  const material = await service.resolveForIntegration(
    providerIntegrationContext(provider, linked.item.projectId ?? context.projectId),
    linked.ref.id,
  );
  try {
    return await use(material.toString("utf8"), linked);
  } finally {
    material.fill(0);
  }
}

/**
 * Inspect a Vault reference with the same provenance and destination guards as
 * `linkProviderVaultCredential` and pass its material to `use` without mutating
 * item metadata or adding grants. Used by read-only discovery probes so
 * `providers.discover` enforces the exact same guards as `providers.connect`
 * while staying side-effect-free.
 */
export async function withValidatedProviderVaultCredential<T>(
  input: Omit<ProviderVaultCredentialInput, "label" | "credentialType">,
  use: (credential: string, inspected: { ref: VaultRef; item: VaultStoredItem }) => Promise<T>,
  dependencies: ProviderVaultCredentialDependencies = {},
): Promise<T> {
  const provider = normalizeProvider(input.provider);
  const context = dependencies.context ?? operatorContext(input.projectId);
  const service = dependencies.service ?? (await getVaultService());
  const inspected = await inspectProviderVaultCredential({
    provider,
    ref: input.ref,
    projectId: input.projectId,
    destination: input.destination,
    service,
    context,
    now: dependencies.now?.() ?? Date.now(),
  });
  const material = await service.readManagedMaterialForValidation(context, inspected.item.id);
  try {
    return await use(material.toString("utf8"), inspected);
  } finally {
    material.fill(0);
  }
}

export async function deleteProviderVaultCredentials(
  input: {
    provider: string;
    labels: readonly string[];
    profileIds?: readonly string[];
  },
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<string[]> {
  const provider = input.provider.trim().toLowerCase();
  if (!provider || (input.labels.length === 0 && !input.profileIds?.length)) {
    return [];
  }
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  const removed: string[] = [];
  const sourceIds = new Set<string>();
  const accountAliases = new Set<string>();
  for (const labelValue of input.labels) {
    const label = labelValue.trim().toLowerCase() || "default";
    sourceIds.add(providerVaultSourceId(provider, label));
    // A key the gateway made for this router account has no other use: it goes with the account.
    sourceIds.add(routerMintedVaultSourceId(provider, label));
    accountAliases.add(`${provider}:${label}`);
  }
  for (const profileId of input.profileIds ?? []) {
    if (profileId.trim()) {
      sourceIds.add(oauthVaultSourceId(profileId));
    }
  }
  // A Player One AI plan account's key is its plan's item (`player-one-plan:<planId>`): it goes with the account.
  for (const profileId of [...(input.profileIds ?? []), ...accountAliases]) {
    const planId = playerOnePlanIdOfProfile(profileId.trim());
    if (planId) {
      sourceIds.add(`${PLAYER_ONE_PLAN_SOURCE_TYPE}:${planId}`);
    }
  }
  for (const sourceId of sourceIds) {
    const item = await service.findImportedItem(context, sourceId);
    if (!item) {
      continue;
    }
    await service.deleteItem(context, item.id);
    removed.push(item.id);
  }

  // Captured items are operator-owned sources, not provider-owned copies. When
  // their last selected account binding is removed, revoke only this provider's
  // integration grant and retain the source item for the operator.
  const integration = `provider:${provider}`;
  for (const item of await service.listItems(context)) {
    if (item.status !== "active" || removed.includes(item.id)) {
      continue;
    }
    const providerAliases = item.metadata.aliases.filter((alias) => alias.startsWith(`${provider}:`));
    if (
      providerAliases.length === 0 ||
      !providerAliases.some((alias) => accountAliases.has(alias)) ||
      providerAliases.some((alias) => !accountAliases.has(alias))
    ) {
      continue;
    }
    const provenance = item.metadata.provenance;
    const consumers = provenance?.consumers ?? [];
    if (!provenance || !consumers.includes(integration)) {
      continue;
    }
    const grants = await service.listItemGrants(context, item.id);
    for (const grant of grants) {
      if (grant.principalType === "integration" && grant.principalId === integration) {
        await service.revokeGrant(context, grant.id);
      }
    }
    await service.updateItemMetadata(context, item.id, {
      ...item.metadata,
      provenance: {
        ...provenance,
        consumers: consumers.filter((consumer) => consumer !== integration),
      },
    });
  }
  return removed;
}

/**
 * Store server-supplied provider material in the vault, in the stable item for
 * `<provider>:<label>`. `created` is false when that item already existed and
 * its material was rotated.
 */
export async function storeProviderVaultCredential(
  input: {
    provider: string;
    label: string;
    value: string;
    credentialType?: "api_key" | "token";
  },
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<StoredProviderVaultCredential & { created: boolean }> {
  const provider = input.provider.trim().toLowerCase();
  const label = normalizeLabel(input.label);
  const value = input.value.trim();
  if (!provider || !value) {
    throw new Error("provider credential requires a provider and value");
  }
  const sourceId = providerVaultSourceId(provider, label);
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  const existing = await service.findImportedItem(context, sourceId);
  const metadata = providerCredentialMetadata({
    provider,
    label,
    credentialType: input.credentialType,
    previous: existing?.metadata,
  });
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = existing
      ? await service.replaceItem(context, existing.id, { metadata, material })
      : await service.createItem(context, { metadata, material });
  } finally {
    material.fill(0);
  }

  await ensureProviderIntegrationGrant({ service, context, itemId: item.id, provider });

  return {
    sourceId,
    ref: { source: "vault", provider: "player-one", id: item.id },
    item,
    created: !existing,
  };
}

/** Whether Arc already made a client key for `<provider>:<label>` (`router-minted`). */
export async function routerMintedClientKeyExists(
  provider: string,
  label: string,
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext } = {},
): Promise<boolean> {
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  return Boolean(await service.findImportedItem(context, routerMintedVaultSourceId(provider, normalizeLabel(label))));
}

/** The ref of the client key the gateway made for this router account, without reading its value; undefined if none. */
export async function findRouterMintedClientKeyRef(
  provider: string,
  label: string,
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext } = {},
): Promise<VaultRef | undefined> {
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  const item = await service.findImportedItem(context, routerMintedVaultSourceId(provider, normalizeLabel(label)));
  return item ? { source: "vault", provider: "player-one", id: item.id } : undefined;
}

/**
 * Store a router client key the gateway made itself (`providers` action=connect_router, T-ed83194ae649) as a new item
 * bound to one provider and one endpoint (`router-minted`, `boundEndpoint`). It is granted to the provider integration
 * alone: no agent and no project holds use of it, so nothing but that connection ever sends it, and the destination rule
 * sends it nowhere but `boundEndpoint` (`provider-credential-destination.ts`). The item belongs to `projectId`, the
 * project of the chat that asked. An item already made for this account is refused: one key per account.
 */
export async function storeRouterMintedClientKey(
  input: { provider: string; label: string; value: string; boundEndpoint: string; projectId?: string },
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext } = {},
): Promise<StoredProviderVaultCredential> {
  const provider = input.provider.trim().toLowerCase();
  const label = normalizeLabel(input.label);
  const value = input.value.trim();
  const boundEndpoint = input.boundEndpoint.trim();
  if (!provider || !value || !boundEndpoint) {
    throw new Error("a router client key needs a provider, a value and the endpoint it is bound to");
  }
  const sourceId = routerMintedVaultSourceId(provider, label);
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext(input.projectId);
  if (await service.findImportedItem(context, sourceId)) {
    throw new ProviderVaultCredentialInputError(
      `Arc already made a client key for ${provider}:${label}; disconnect that account first to make a new one`,
    );
  }
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = await service.createItem(context, {
      metadata: {
        kind: "api-key",
        title: `${provider} client key${label === "default" ? "" : ` (${label})`}, made by Arc`,
        description: `A client key Arc made for the ${provider} router at ${boundEndpoint} and added to it with the router's management key. It goes to that address alone.`,
        tags: [PROVIDER_TAG, "provider", provider, "router-minted"],
        aliases: [`${provider}:${label}`, `${provider} client key`],
        provenance: {
          sourceType: ROUTER_MINTED_SOURCE_TYPE,
          sourceId,
          sourceName: `${provider}:${label}`,
          provider,
          accountHint: label,
          boundEndpoint,
          consumers: [`provider:${provider}`],
          importedAt: Date.now(),
        },
      },
      material,
      // No project grant: only the provider integration below may use it.
      initialAccess: "none",
    });
  } finally {
    material.fill(0);
  }
  try {
    await ensureProviderIntegrationGrant({ service, context, itemId: item.id, provider });
  } catch (error) {
    // An item no connection can use would block this account's next key (one per account): take it back out.
    await service.deleteItem(context, item.id).catch(() => {});
    throw error;
  }
  return { sourceId, ref: { source: "vault", provider: "player-one", id: item.id }, item };
}

function normalizeEndpointForMatch(url: string): string {
  return url.trim().replace(/\/+$/u, "").toLowerCase();
}

export type RouterMintedClientKeyReadResult =
  | {
      ok: true;
      sourceId: string;
      ref: VaultRef;
      item: VaultStoredItem;
      boundEndpoint: string;
      value: string;
    }
  | { ok: false; reason: "not_found" | "endpoint_mismatch" | "unavailable"; message: string };

/**
 * Read an Arc-minted router client key server-side (for disconnect cleanup or in-place rotation, T-ca59d142d96f).
 * Wipes the decrypted buffer in `finally` and never logs the value. Returns `not_found` when no minted item exists
 * for `<provider>:<label>` (e.g. an operator-supplied key).
 */
export async function readRouterMintedClientKey(
  input: { provider: string; label: string; expectedEndpoint?: string },
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext } = {},
): Promise<RouterMintedClientKeyReadResult> {
  const provider = input.provider.trim().toLowerCase();
  const label = normalizeLabel(input.label);
  if (!provider) {
    return { ok: false, reason: "not_found", message: "missing provider id" };
  }
  const sourceId = routerMintedVaultSourceId(provider, label);
  try {
    const service = dependencies.service ?? (await getVaultService());
    const context = dependencies.context ?? operatorContext();
    const existing = await service.findImportedItem(context, sourceId);
    if (!existing) {
      return { ok: false, reason: "not_found", message: `Arc has no minted client key for ${provider}:${label}` };
    }
    const boundEndpoint = routerMintedEndpoint(existing);
    if (!boundEndpoint) {
      return {
        ok: false,
        reason: "unavailable",
        message: `the stored Vault item for ${provider}:${label} is not bound to a router endpoint`,
      };
    }
    if (
      input.expectedEndpoint?.trim() &&
      normalizeEndpointForMatch(boundEndpoint) !== normalizeEndpointForMatch(input.expectedEndpoint)
    ) {
      return {
        ok: false,
        reason: "endpoint_mismatch",
        message: `the client key Arc made for ${provider}:${label} is bound to ${boundEndpoint}, not ${input.expectedEndpoint.trim()}`,
      };
    }
    const material = await service.readManagedMaterialForValidation(context, existing.id);
    try {
      const value = material.toString("utf8").trim();
      if (!value) {
        return {
          ok: false,
          reason: "unavailable",
          message: `the stored client key for ${provider}:${label} was empty`,
        };
      }
      return {
        ok: true,
        sourceId,
        ref: { source: "vault", provider: "player-one", id: existing.id },
        item: existing,
        boundEndpoint,
        value,
      };
    } finally {
      material.fill(0);
    }
  } catch (error) {
    return {
      ok: false,
      reason: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Rotate an existing Arc-minted router client key in place on the SAME Vault item (`service.replaceItem`,
 * T-ca59d142d96f), keeping the auth-profile binding, `Used for` places, `accountOrder`, and `ownerBilling` intact.
 * Refuses to retarget a minted key to a different `boundEndpoint`.
 */
export async function replaceRouterMintedClientKey(
  input: { provider: string; label: string; value: string; boundEndpoint: string; projectId?: string },
  dependencies: { service?: VaultService; context?: VaultAuthorizationContext } = {},
): Promise<StoredProviderVaultCredential> {
  const provider = input.provider.trim().toLowerCase();
  const label = normalizeLabel(input.label);
  const value = input.value.trim();
  const boundEndpoint = input.boundEndpoint.trim();
  if (!provider || !value || !boundEndpoint) {
    throw new Error("rotating a router client key needs a provider, a value and the endpoint it is bound to");
  }
  const sourceId = routerMintedVaultSourceId(provider, label);
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext(input.projectId);
  const existing = await service.findImportedItem(context, sourceId);
  if (!existing || existing.metadata.provenance?.sourceType?.trim() !== ROUTER_MINTED_SOURCE_TYPE) {
    throw new ProviderVaultCredentialInputError(
      `Arc has no minted client key for ${provider}:${label} to rotate; run connect_router without rotate to make one`,
    );
  }
  const existingEndpoint = routerMintedEndpoint(existing);
  if (!existingEndpoint || normalizeEndpointForMatch(existingEndpoint) !== normalizeEndpointForMatch(boundEndpoint)) {
    throw new ProviderVaultCredentialInputError(
      `the client key Arc made for ${provider}:${label} is bound to ${existingEndpoint ?? "another endpoint"}, not ${boundEndpoint}`,
    );
  }
  const metadata: VaultItemMetadata = {
    ...existing.metadata,
    provenance: {
      ...existing.metadata.provenance,
      sourceType: ROUTER_MINTED_SOURCE_TYPE,
      sourceId,
      sourceName: `${provider}:${label}`,
      provider,
      accountHint: label,
      boundEndpoint: existing.metadata.provenance.boundEndpoint ?? boundEndpoint,
      consumers: unique([...(existing.metadata.provenance.consumers ?? []), `provider:${provider}`]),
      importedAt: existing.metadata.provenance.importedAt ?? Date.now(),
    },
  };
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = await service.replaceItem(context, existing.id, { metadata, material });
  } finally {
    material.fill(0);
  }
  await ensureProviderIntegrationGrant({ service, context, itemId: item.id, provider });
  return { sourceId, ref: { source: "vault", provider: "player-one", id: item.id }, item };
}

/**
 * Remove an item `storeProviderVaultCredential` created when the connect that
 * was to use it failed, so a failed connect leaves no stray copy behind. Never
 * forced: deletion is binding-aware, so an item an auth profile or the config
 * already references stays, and the call throws `VaultItemInUseError`.
 */
export async function discardProviderVaultCredential(
  ref: VaultRef,
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<void> {
  const service = dependencies.service ?? (await getVaultService());
  await service.deleteItem(dependencies.context ?? operatorContext(), parseProviderVaultRef(ref).id);
}

/**
 * Resolve the first matching migrated integration secret from Vault, wiping the
 * decrypted buffer before returning. Returns undefined when Vault is unavailable
 * or no matching source exists so callers can fall back cleanly.
 */
export async function resolveImportedIntegrationSecret(params: {
  consumer: string;
  purpose: string;
  sourceIds: readonly string[];
  parse?: (raw: string) => string | undefined;
}): Promise<string | undefined> {
  try {
    const service = await getVaultService();
    const context: VaultAuthorizationContext = {
      principalType: "integration",
      principalId: params.consumer,
      consumer: params.consumer,
      purpose: params.purpose,
    };
    for (const sourceId of params.sourceIds) {
      const material = await service.resolveImportedForIntegration(context, sourceId);
      if (!material) {
        continue;
      }
      try {
        const raw = material.toString("utf8");
        const parsed = params.parse ? params.parse(raw) : raw.trim() || undefined;
        if (parsed) {
          return parsed;
        }
      } finally {
        material.fill(0);
      }
    }
  } catch {
    // A locked or not-yet-migrated vault leaves the legacy fallback available.
  }
  return undefined;
}
