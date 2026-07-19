import {
  VAULT_ITEM_KINDS,
  getVaultService,
  type VaultAuthorizationContext,
  type VaultGrant,
  type VaultItemKind,
  type VaultItemExposure,
  type VaultItemMetadata,
  type VaultRef,
  type VaultService,
  type VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import { isAgentSandboxed } from "./agent-sandbox.js";
import {
  assertValidUserPromptCredentialName,
  InvalidCredentialNameError,
} from "./user-prompt-credentials.js";

const USER_PROMPT_TAG = "user-prompt";
const USER_SUPPLIED_TAG = "user-supplied";
const PASSTHROUGH_AGENT_ID = "passthrough";

export interface SaveUserPromptVaultCredentialInput {
  name: string;
  value: string | Uint8Array;
  agentId?: string;
  projectId?: string;
  fieldId?: string;
  title?: string;
  description?: string;
  kind?: string;
  tags?: string[];
  aliases?: string[];
  exposure?: VaultItemExposure;
  importedAt?: number;
  expiresAt?: number;
}

export interface SavedUserPromptVaultCredential {
  name: string;
  ref: VaultRef;
  item: VaultStoredItem;
  grantedToAgent: boolean;
}

function normalizedOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.map(normalizedOptionalText).filter((value): value is string => Boolean(value)),
    ),
  ];
}

function operatorContext(projectId?: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "operator-ui",
    projectId,
    consumer: "user_prompt",
    purpose: "persist a user-supplied credential",
    operator: true,
  };
}

function canGrantAgent(agentId: string | undefined): agentId is string {
  return Boolean(agentId && agentId !== PASSTHROUGH_AGENT_ID && !isAgentSandboxed(agentId));
}

function hasAgentGrant(grants: readonly VaultGrant[], agentId: string): boolean {
  return grants.some(
    (grant) =>
      grant.principalType === "agent" &&
      grant.principalId === agentId &&
      grant.actions.includes("discover"),
  );
}

export function userPromptVaultSourceId(name: string): string {
  assertValidUserPromptCredentialName(name);
  return `user-prompt:${name.toLocaleLowerCase()}`;
}

export async function saveUserPromptVaultCredential(
  input: SaveUserPromptVaultCredentialInput,
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<SavedUserPromptVaultCredential> {
  assertValidUserPromptCredentialName(input.name);
  if (
    (typeof input.value !== "string" && !(input.value instanceof Uint8Array)) ||
    input.value.length === 0
  ) {
    throw new Error("Credential value must be a non-empty string.");
  }
  if (input.kind !== undefined && !VAULT_ITEM_KINDS.includes(input.kind as VaultItemKind)) {
    throw new Error("Unsupported vault item kind.");
  }

  const name = input.name.toLocaleLowerCase();
  const sourceId = userPromptVaultSourceId(name);
  const context = dependencies.context ?? operatorContext(normalizedOptionalText(input.projectId));
  const service = dependencies.service ?? (await getVaultService());
  const existing = await service.findImportedItem(context, sourceId);
  const existingMetadata = existing?.metadata;
  const agentId = normalizedOptionalText(input.agentId);
  const metadata: VaultItemMetadata = {
    kind: (input.kind as VaultItemKind | undefined) ?? existingMetadata?.kind ?? "secret-text",
    exposure: input.exposure ?? existingMetadata?.exposure ?? "secure-only",
    title: normalizedOptionalText(input.title) ?? existingMetadata?.title ?? name,
    description: normalizedOptionalText(input.description) ?? existingMetadata?.description,
    tags: uniqueStrings([
      ...(existingMetadata?.tags ?? []),
      USER_PROMPT_TAG,
      USER_SUPPLIED_TAG,
      ...(input.tags ?? []),
    ]),
    aliases: uniqueStrings([
      ...(existingMetadata?.aliases ?? []),
      name,
      input.name,
      input.fieldId,
      ...(input.aliases ?? []),
    ]),
    provenance: {
      ...existingMetadata?.provenance,
      sourceType: "user-prompt",
      sourceId,
      sourceName: name,
      importedAt: input.importedAt ?? existingMetadata?.provenance?.importedAt,
      consumers: uniqueStrings([...(existingMetadata?.provenance?.consumers ?? []), agentId]),
    },
  };
  const material =
    typeof input.value === "string" ? Buffer.from(input.value, "utf8") : Buffer.from(input.value);
  const item = existing
    ? await service.replaceItem(context, existing.id, {
        metadata,
        material,
        expiresAt: input.expiresAt,
      })
    : await service.createItem(context, { metadata, material, expiresAt: input.expiresAt });

  let grantedToAgent = false;
  if (canGrantAgent(agentId)) {
    const grants = await service.listItemGrants(context, item.id);
    if (!hasAgentGrant(grants, agentId)) {
      await service.grantItem(context, {
        itemId: item.id,
        principalType: "agent",
        principalId: agentId,
        actions: ["discover"],
      });
    }
    grantedToAgent = true;
  }

  return {
    name,
    ref: { source: "vault", provider: "easy", id: item.id },
    item,
    grantedToAgent,
  };
}

export { InvalidCredentialNameError };
