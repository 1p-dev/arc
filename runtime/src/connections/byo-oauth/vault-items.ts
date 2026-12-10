import { hasUserPromptCaptureSource } from "../../vault/provenance.js";
import type { VaultSearchResult, VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultItemMetadata, VaultStoredItem } from "../../vault/types.js";
import { BROKERED_PENDING_TAG } from "../brokered/bundle.js";
import { optionalText, uniqueStrings } from "../google-workspace-config.js";
import { isConnectionOwnerAgent } from "../owner-agent.js";
import type { ConnectionCallerContext, ConnectionItemView } from "../types.js";
import type { ByoOAuthProviderDescriptor } from "./types.js";

/**
 * How a bring-your-own-client connection sits in Vault: the captured client
 * secret becomes the connected `oauth-bundle` in place (same item, new
 * version), the adapter's integration principal holds a standing `use` grant on
 * it, and a disconnect turns it back into a reusable client.
 */

/** The parts of a descriptor these helpers read; the Microsoft 365 mailbox adapter passes only its id. */
type Principal = Pick<ByoOAuthProviderDescriptor, "id">;

export function setupConsumer(descriptor: Principal): string {
  return `${descriptor.id}-setup`;
}

export function callerSession(caller: ConnectionCallerContext): string {
  const sessionKey = optionalText(caller.sessionKey, 2_048);
  if (!sessionKey) {
    throw new Error("a current chat session is required to start OAuth");
  }
  return sessionKey;
}

export function callerVaultContext(caller: ConnectionCallerContext): VaultAuthorizationContext {
  const agentId = optionalText(caller.agentId, 200);
  if (!agentId) {
    throw new Error("a current agent is required to manage connections");
  }
  return {
    principalType: "agent",
    principalId: agentId,
    agentId,
    projectId: optionalText(caller.projectId, 200),
    sessionKey: callerSession(caller),
    consumer: "connections",
    purpose: "manage a tenant-owned external connection",
    mainAgent: isConnectionOwnerAgent(agentId),
    sandboxed: caller.sandboxed === true,
    // The passthrough agent never gets this far: the connections tool refuses it, as oc_vault does.
    passthrough: false,
  };
}

export function setupContext(descriptor: ByoOAuthProviderDescriptor, projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: setupConsumer(descriptor),
    projectId,
    consumer: setupConsumer(descriptor),
    purpose: `complete a tenant-owned ${descriptor.label} OAuth exchange`,
  };
}

export function runtimeContext(descriptor: ByoOAuthProviderDescriptor, projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "integration",
    principalId: descriptor.id,
    projectId,
    consumer: descriptor.id,
    purpose: `use a connected ${descriptor.accountNoun}`,
  };
}

export function connectionRef(descriptor: Principal, id: string) {
  return { source: "connection" as const, provider: "player-one" as const, adapter: descriptor.id, id };
}

function sourceType(descriptor: ByoOAuthProviderDescriptor): string {
  return `${descriptor.id}-oauth`;
}

function sourceId(descriptor: ByoOAuthProviderDescriptor, intentId: string): string {
  return `${sourceType(descriptor)}:${intentId}`;
}

export function metadataHasIntent(
  descriptor: ByoOAuthProviderDescriptor,
  metadata: VaultItemMetadata,
  intentId: string,
): boolean {
  const expected = sourceId(descriptor, intentId);
  return (
    metadata.provenance?.sourceId === expected ||
    metadata.provenance?.sources?.some((source) => source.sourceId === expected) === true
  );
}

export function connectedMetadata(
  descriptor: ByoOAuthProviderDescriptor,
  previous: VaultItemMetadata,
  intentId: string,
  accountEmail?: string,
): VaultItemMetadata {
  const provenance = previous.provenance;
  const primary =
    provenance?.sourceId && provenance.sourceType
      ? [{ sourceType: provenance.sourceType, sourceId: provenance.sourceId, sourceName: provenance.sourceName }]
      : [];
  const sources = [
    ...new Map(
      [
        ...primary,
        ...(provenance?.sources ?? []),
        {
          sourceType: sourceType(descriptor),
          sourceId: sourceId(descriptor, intentId),
          sourceName: `${descriptor.label} OAuth`,
        },
      ].map((source) => [source.sourceId, source]),
    ).values(),
  ];
  return {
    kind: "oauth-bundle",
    exposure: "secure-only",
    title: accountEmail ? `${descriptor.label} (${accountEmail})` : descriptor.accountNoun,
    description: `Tenant-owned ${descriptor.accountNoun} connected through the user's own ${descriptor.label} app.`,
    tags: uniqueStrings([...previous.tags, descriptor.id, "oauth", ...descriptor.connectedTags]),
    aliases: uniqueStrings([...previous.aliases, descriptor.label.toLowerCase(), accountEmail]),
    provenance: {
      ...provenance,
      sourceType: provenance?.sourceType ?? sourceType(descriptor),
      sourceId: provenance?.sourceId ?? sourceId(descriptor, intentId),
      sourceName: provenance?.sourceName ?? `${descriptor.label} OAuth`,
      sources,
      provider: descriptor.id,
      accountHint: accountEmail ?? provenance?.accountHint,
      consumers: uniqueStrings([...(provenance?.consumers ?? []), descriptor.id]),
    },
  };
}

export function disconnectedMetadata(
  descriptor: ByoOAuthProviderDescriptor,
  previous: VaultItemMetadata,
): VaultItemMetadata {
  const provenance = previous.provenance;
  const dropped = new Set(["oauth", ...descriptor.connectedTags]);
  return {
    ...previous,
    kind: "credential-bundle",
    title: `${descriptor.label} app client secret`,
    description: `Tenant-owned ${descriptor.label} app, currently disconnected.`,
    tags: uniqueStrings(previous.tags.filter((tag) => !dropped.has(tag))),
    aliases: uniqueStrings([...previous.aliases, descriptor.label.toLowerCase()]),
    provenance: provenance
      ? {
          ...provenance,
          provider: undefined,
          accountHint: undefined,
          consumers: provenance.consumers?.filter((consumer) => consumer !== descriptor.id),
        }
      : undefined,
  };
}

type ItemView = VaultStoredItem | VaultSearchResult | ConnectionItemView;

export function itemKind(item: ItemView) {
  return "metadata" in item ? item.metadata.kind : item.kind;
}

export function itemProvenance(item: ItemView) {
  return "metadata" in item ? item.metadata.provenance : item.provenance;
}

export function isConnectedItem(descriptor: ByoOAuthProviderDescriptor, item: ItemView): boolean {
  const tags = "metadata" in item ? (item.metadata.tags ?? []) : (item.tags ?? []);
  return (
    item.status === "active" &&
    itemKind(item) === "oauth-bundle" &&
    itemProvenance(item)?.provider === descriptor.id &&
    !tags.includes(BROKERED_PENDING_TAG)
  );
}

export type ClientSource = "captured-secret" | "connected-bundle";

/** What a `credentialRef` may point at: a captured client secret, or an existing connection for re-consent. */
export function assertClientSource(descriptor: ByoOAuthProviderDescriptor, item: VaultStoredItem): ClientSource {
  if (item.status !== "active") {
    throw new Error("credentialRef must reference an active Vault item");
  }
  if (item.expiresAt !== undefined) {
    throw new Error(`save the ${descriptor.label} client secret permanently before starting the connection`);
  }
  if (item.metadata.kind === "oauth-bundle") {
    if (item.metadata.provenance?.provider !== descriptor.id) {
      throw new Error(`credentialRef must reference an existing ${descriptor.label} connection`);
    }
    return "connected-bundle";
  }
  if (item.metadata.kind !== "credential-bundle" && item.metadata.kind !== "secret-text") {
    throw new Error(
      `credentialRef must reference a captured ${descriptor.label} client secret or an existing ${descriptor.label} connection`,
    );
  }
  // The capture's own provenance is the proof; tags are an agent's to choose (exec vaultImport once could set them).
  if (!hasUserPromptCaptureSource(item.metadata)) {
    throw new Error("credentialRef must come from Player One secure browser capture");
  }
  return "captured-secret";
}

export async function ensureRuntimeGrant(
  descriptor: Principal,
  service: VaultService,
  management: VaultAuthorizationContext,
  item: VaultStoredItem,
): Promise<void> {
  const grants = await service.listItemGrants(management, item.id);
  if (
    grants.some(
      (grant) =>
        grant.effect === "allow" &&
        grant.principalType === "integration" &&
        grant.principalId === descriptor.id &&
        grant.expiresAt === undefined &&
        grant.actions.includes("use"),
    )
  ) {
    return;
  }
  await service.grantItem(management, {
    itemId: item.id,
    principalType: "integration",
    principalId: descriptor.id,
    projectId: item.projectId,
    actions: ["use"],
  });
}

export async function revokeIntegrationGrants(
  descriptor: Principal,
  service: VaultService,
  management: VaultAuthorizationContext,
  itemId: string,
): Promise<void> {
  const principals = new Set([descriptor.id, setupConsumer(descriptor)]);
  const grants = await service.listItemGrants(management, itemId);
  await Promise.all(
    grants
      .filter((grant) => grant.principalType === "integration" && principals.has(grant.principalId ?? ""))
      .map((grant) => service.revokeGrant(management, grant.id).catch(() => undefined)),
  );
}
