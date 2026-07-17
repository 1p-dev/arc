import { oauthVaultSourceId } from "./oauth-credentials.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import type {
  VaultAuthorizationContext,
  VaultItemMetadata,
  VaultRef,
  VaultStoredItem,
} from "./types.js";

const PROVIDER_CONNECT_SOURCE = "provider-connect";
const PROVIDER_TAG = "model-provider";

function unique(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)),
    ),
  ];
}

function operatorContext(): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "providers.connect",
    operator: true,
    consumer: "providers.connect",
    purpose: "store a provider credential",
  };
}

export function providerVaultSourceId(provider: string, label: string): string {
  return `${PROVIDER_CONNECT_SOURCE}:${provider.trim().toLowerCase()}:${label.trim().toLowerCase()}`;
}

export interface StoredProviderVaultCredential {
  sourceId: string;
  ref: VaultRef;
  item: VaultStoredItem;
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
  if (!provider || (input.labels.length === 0 && !input.profileIds?.length)) return [];
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  const removed: string[] = [];
  const sourceIds = new Set<string>();
  for (const labelValue of input.labels) {
    const label = labelValue.trim().toLowerCase() || "default";
    sourceIds.add(providerVaultSourceId(provider, label));
  }
  for (const profileId of input.profileIds ?? []) {
    if (profileId.trim()) sourceIds.add(oauthVaultSourceId(profileId));
  }
  for (const sourceId of sourceIds) {
    const item = await service.findImportedItem(context, sourceId);
    if (!item) continue;
    await service.deleteItem(context, item.id);
    removed.push(item.id);
  }
  return removed;
}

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
): Promise<StoredProviderVaultCredential> {
  const provider = input.provider.trim().toLowerCase();
  const label = input.label.trim().toLowerCase() || "default";
  const value = input.value.trim();
  if (!provider || !value) throw new Error("provider credential requires a provider and value");
  const sourceId = providerVaultSourceId(provider, label);
  const service = dependencies.service ?? (await getVaultService());
  const context = dependencies.context ?? operatorContext();
  const existing = await service.findImportedItem(context, sourceId);
  const previous = existing?.metadata;
  const integration = `provider:${provider}`;
  const credentialLabel = input.credentialType === "token" ? "token" : "API key";
  const title = `${provider} ${credentialLabel}${label === "default" ? "" : ` (${label})`}`;
  const metadata: VaultItemMetadata = {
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
      sourceType: PROVIDER_CONNECT_SOURCE,
      sourceId,
      sourceName: `${provider}:${label}`,
      provider,
      accountHint: label,
      consumers: unique([...(previous?.provenance?.consumers ?? []), integration]),
      importedAt: previous?.provenance?.importedAt ?? Date.now(),
    },
  };
  const material = Buffer.from(value, "utf8");
  let item: VaultStoredItem;
  try {
    item = existing
      ? await service.replaceItem(context, existing.id, { metadata, material })
      : await service.createItem(context, { metadata, material });
  } finally {
    material.fill(0);
  }

  const grants = await service.listItemGrants(context, item.id);
  if (
    !grants.some(
      (grant) =>
        grant.principalType === "integration" &&
        grant.principalId === integration &&
        grant.actions.includes("use"),
    )
  ) {
    await service.grantItem(context, {
      itemId: item.id,
      principalType: "integration",
      principalId: integration,
      actions: ["use"],
    });
  }

  return {
    sourceId,
    ref: { source: "vault", provider: "easy", id: item.id },
    item,
  };
}
