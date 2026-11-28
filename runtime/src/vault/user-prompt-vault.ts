import { resolveAgentLocalResourcePrincipal } from "../agents/policy/local-resource-principal.js";
import { assertNoReservedImportTags, USER_PROMPT_CAPTURE_TAGS } from "./provenance.js";
import { getVaultService } from "./runtime.js";
import type { VaultService } from "./service.js";
import {
  VAULT_ITEM_KINDS,
  type VaultActorRef,
  type VaultAuthorizationContext,
  type VaultGrant,
  type VaultItemKind,
  type VaultItemExposure,
  type VaultItemMetadata,
  type VaultRef,
  type VaultStoredItem,
} from "./types.js";
import { assertValidUserPromptCredentialName, InvalidCredentialNameError } from "./user-prompt-credentials.js";

const AGENT_IMPORT_TAG = "agent-import";
const PASSTHROUGH_AGENT_ID = "passthrough";

type VaultCredentialSource = "user-prompt" | "agent-import";

export interface SaveUserPromptVaultCredentialInput {
  name: string;
  value: string | Uint8Array;
  agentId?: string;
  projectId?: string;
  fieldId?: string;
  title?: string;
  description?: string;
  /** An explicit kind. On a rotation it must equal the item's kind; a change is refused. */
  kind?: string;
  /** The kind a NEW item takes when none is named; never applied to an existing item. */
  defaultKind?: VaultItemKind;
  tags?: string[];
  aliases?: string[];
  exposure?: VaultItemExposure;
  importedAt?: number;
  expiresAt?: number;
  source?: VaultCredentialSource;
}

export type SaveAgentImportedVaultCredentialInput = Omit<SaveUserPromptVaultCredentialInput, "source">;

export interface SavedUserPromptVaultCredential {
  name: string;
  ref: VaultRef;
  item: VaultStoredItem;
  grantedToAgent: boolean;
  /** True when an existing same-source item was rotated in place (id retained). */
  rotated: boolean;
}

/**
 * The name is already taken, and the capture does not prove it owns it.
 *
 * The first owner keeps the name: a capture rotates an existing item only when
 * its principal is the item's recorded creator. A different agent, an agent
 * that cannot hold vault items at all, or an operator capture against an
 * agent's item is refused here rather than silently winning. The message
 * names the owner (a principal, never material) so the UI and the agent can
 * act on it: choose another name, or have the owner rotate.
 */
export class VaultCredentialNameOwnedError extends Error {
  readonly credentialName: string;
  readonly owner?: VaultActorRef;

  constructor(name: string, owner: VaultActorRef | undefined, detail: string) {
    super(`Credential name "${name}" ${detail}`);
    this.name = "VaultCredentialNameOwnedError";
    this.credentialName = name;
    this.owner = owner;
  }
}

/**
 * A rotation asked for a different kind. The kind decides how consumers treat
 * an item (a secure-note is model-readable, a credential is use-only), so it is
 * fixed at first capture; a kind change is a delete and a create by the owner.
 */
export class VaultCredentialKindChangeError extends Error {
  readonly credentialName: string;
  readonly currentKind: VaultItemKind;
  readonly requestedKind: string;

  constructor(name: string, currentKind: VaultItemKind, requestedKind: string) {
    super(
      `Credential name "${name}" is a ${currentKind} and a rotation keeps its kind; ${requestedKind} was asked for. Delete it and save the new item under its own name, or rotate it as a ${currentKind}.`,
    );
    this.name = "VaultCredentialKindChangeError";
    this.credentialName = name;
    this.currentKind = currentKind;
    this.requestedKind = requestedKind;
  }
}

/** Who a capture speaks as, for ownership: the recorded creator it must match. */
type CaptureOwner =
  | { principalType: "agent"; principalId: string; projectId?: string }
  | { principalType: "operator" }
  /** An agent that cannot hold vault items: it can create under the operator but never prove ownership. */
  | { principalType: "none"; agentId: string };

function captureOwner(agentId: string | undefined, projectId: string | undefined): CaptureOwner {
  if (!agentId) {
    return { principalType: "operator" };
  }
  if (canGrantAgent(agentId)) {
    return { principalType: "agent", principalId: agentId, projectId };
  }
  return { principalType: "none", agentId };
}

function describeOwner(creator: VaultActorRef): string {
  if (creator.principalType === "agent" && creator.principalId) {
    return creator.projectId
      ? `agent ${creator.principalId} in project ${creator.projectId}`
      : `agent ${creator.principalId}`;
  }
  return "the operator";
}

function assertNameOwnership(
  existing: VaultStoredItem,
  owner: CaptureOwner,
  name: string,
  projectId: string | undefined,
): void {
  const creator = existing.creator;
  if (owner.principalType === "none") {
    throw new VaultCredentialNameOwnedError(
      name,
      creator,
      `is already taken, and agent ${owner.agentId} cannot own vault items; choose another name.`,
    );
  }
  const owned =
    owner.principalType === "agent"
      ? creator.principalType === "agent" &&
        creator.principalId === owner.principalId &&
        creator.projectId === owner.projectId &&
        existing.projectId === projectId
      : creator.principalType === "operator" && existing.projectId === projectId;
  if (!owned) {
    throw new VaultCredentialNameOwnedError(
      name,
      creator,
      `is owned by ${describeOwner(creator)}; choose another name or have the owner rotate it.`,
    );
  }
}

function normalizedOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized || undefined;
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.map(normalizedOptionalText).filter((value): value is string => Boolean(value)))];
}

function persistenceContext(
  projectId: string | undefined,
  source: VaultCredentialSource,
  agentId?: string,
): VaultAuthorizationContext {
  if (source === "agent-import" && agentId && projectId) {
    return {
      principalType: "agent",
      principalId: agentId,
      agentId,
      projectId,
      consumer: "vault-import",
      purpose: "persist command-generated secret material",
      operator: true,
      sandboxed: false,
      passthrough: false,
    };
  }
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
  // A grant is a credential handed to a local agent. Jailed and remote both
  // answer no, from one question.
  return Boolean(
    agentId && agentId !== PASSTHROUGH_AGENT_ID && resolveAgentLocalResourcePrincipal(agentId) === "local",
  );
}

function hasAgentGrant(grants: readonly VaultGrant[], agentId: string, projectId?: string): boolean {
  return grants.some(
    (grant) =>
      grant.effect === "allow" &&
      grant.principalType === "agent" &&
      grant.principalId === agentId &&
      grant.projectId === normalizedOptionalText(projectId) &&
      ["discover", "use", "manage", "share", "delete"].every((action) =>
        grant.actions.includes(action as VaultGrant["actions"][number]),
      ),
  );
}

export function userPromptVaultSourceId(name: string, projectId?: string): string {
  assertValidUserPromptCredentialName(name);
  const canonicalName = name.toLocaleLowerCase();
  const project = normalizedOptionalText(projectId);
  return project
    ? `user-prompt:project:${encodeURIComponent(project)}:${canonicalName}`
    : `user-prompt:${canonicalName}`;
}

export function agentImportedVaultSourceId(name: string, agentId: string, projectId: string): string {
  assertValidUserPromptCredentialName(name);
  const canonicalName = name.toLocaleLowerCase();
  return `agent-import:project:${encodeURIComponent(projectId)}:agent:${encodeURIComponent(agentId)}:${canonicalName}`;
}

export async function saveUserPromptVaultCredential(
  input: SaveUserPromptVaultCredentialInput,
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<SavedUserPromptVaultCredential> {
  assertValidUserPromptCredentialName(input.name);
  if ((typeof input.value !== "string" && !(input.value instanceof Uint8Array)) || input.value.length === 0) {
    throw new Error("Credential value must be a non-empty string.");
  }
  if (input.kind !== undefined && !VAULT_ITEM_KINDS.includes(input.kind as VaultItemKind)) {
    throw new Error("Unsupported vault item kind.");
  }

  const name = input.name.toLocaleLowerCase();
  const source = input.source ?? "user-prompt";
  const agentId = normalizedOptionalText(input.agentId);
  const projectId = normalizedOptionalText(input.projectId);
  if (source === "agent-import" && (!agentId || !projectId || !canGrantAgent(agentId))) {
    throw new Error("Agent vault import requires an eligible agent and current project.");
  }
  if (source === "agent-import") {
    assertNoReservedImportTags(input.tags);
  }
  const sourceId =
    source === "agent-import"
      ? agentImportedVaultSourceId(name, agentId!, projectId!)
      : userPromptVaultSourceId(name, projectId);
  const context = dependencies.context ?? persistenceContext(projectId, source, agentId);
  const service = dependencies.service ?? (await getVaultService());
  const existing = await service.findImportedItem(context, sourceId);
  if (existing) {
    // The first owner keeps the name, whichever route the capture came by.
    assertNameOwnership(existing, captureOwner(agentId, projectId), name, projectId);
  }
  const existingMetadata = existing?.metadata;
  if (existingMetadata && input.kind !== undefined && input.kind !== existingMetadata.kind) {
    throw new VaultCredentialKindChangeError(name, existingMetadata.kind, input.kind);
  }
  const metadata: VaultItemMetadata = {
    kind: existingMetadata?.kind ?? (input.kind as VaultItemKind | undefined) ?? input.defaultKind ?? "secret-text",
    exposure: input.exposure ?? existingMetadata?.exposure ?? "secure-only",
    title: normalizedOptionalText(input.title) ?? existingMetadata?.title ?? name,
    description: normalizedOptionalText(input.description) ?? existingMetadata?.description,
    tags: uniqueStrings([
      ...(existingMetadata?.tags ?? []),
      ...(source === "agent-import" ? [AGENT_IMPORT_TAG] : USER_PROMPT_CAPTURE_TAGS),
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
      sourceType: source,
      sourceId,
      sourceName: name,
      importedAt: input.importedAt ?? existingMetadata?.provenance?.importedAt,
      consumers: uniqueStrings([...(existingMetadata?.provenance?.consumers ?? []), agentId]),
    },
  };
  const material = typeof input.value === "string" ? Buffer.from(input.value, "utf8") : Buffer.from(input.value);
  try {
    const item = existing
      ? await service.replaceItem(context, existing.id, {
          metadata,
          material,
          expiresAt: input.expiresAt,
        })
      : await service.createItem(context, {
          metadata,
          material,
          expiresAt: input.expiresAt,
          creator: canGrantAgent(agentId) ? { principalType: "agent", principalId: agentId, projectId } : undefined,
          initialAccess: canGrantAgent(agentId) ? "creator" : undefined,
        });

    let grantedToAgent = false;
    if (canGrantAgent(agentId)) {
      const grants = await service.listItemGrants(context, item.id);
      if (!hasAgentGrant(grants, agentId, projectId)) {
        await service.grantItem(context, {
          itemId: item.id,
          principalType: "agent",
          principalId: agentId,
          projectId,
          // Never read: the user typed the value into a secret field so the
          // agent would not see it, whatever kind the prompt named.
          actions: ["discover", "use", "manage", "share", "delete"],
        });
      }
      grantedToAgent = true;
    }

    return {
      name,
      ref: { source: "vault", provider: "player-one", id: item.id },
      item,
      grantedToAgent,
      rotated: Boolean(existing),
    };
  } finally {
    material.fill(0);
  }
}

export async function saveAgentImportedVaultCredential(
  input: SaveAgentImportedVaultCredentialInput,
  dependencies: {
    service?: VaultService;
    context?: VaultAuthorizationContext;
  } = {},
): Promise<SavedUserPromptVaultCredential> {
  return await saveUserPromptVaultCredential({ ...input, source: "agent-import" }, dependencies);
}

export { InvalidCredentialNameError };
