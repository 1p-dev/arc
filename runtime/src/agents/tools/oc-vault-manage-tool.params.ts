// Split out of `oc-vault-manage-tool.ts` by chunk 18 (the parameter schemas and coercers).
// Bodies are the original lines, unchanged.

import { PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE } from "../../vault/managed-items.js";
import {
  VAULT_ITEM_KINDS,
  type VaultItemKind,
  type VaultItemMetadata,
  type VaultItemProvenance,
  type VaultRef,
  type VaultStoredItem,
} from "../../vault/types.js";

/**
 * The verbs `oc_vault_manage` accepts, owned here so the schema enum and the
 * refusal that names them cannot drift. The 0.3.198 shakedown guessed `revoke`
 * and `remove` for a delete and got a bare `invalid_request` from both, with
 * nothing to guess from.
 */
export const VAULT_MANAGE_ACTIONS = [
  "status",
  "item",
  "items",
  "update",
  "enable",
  "disable",
  "delete",
  "references",
  "reload_keys",
  "rewrap_keys",
  "grants",
  "grant",
  "revoke",
  "access_mode",
  "access_requests",
  "access_request_decide",
  "access_history",
  "capability_grants",
  "capability_grant",
  "capability_grant_revoke",
  "capability_requests",
  "capability_request_decide",
  "bindings",
  "binding_revoke",
  "sessions",
  "session_revoke",
  "audit",
  "migration_status",
  "migration_import",
] as const;

export const VAULT_ACTIONS = ["discover", "use", "read", "manage", "share", "delete"] as const;
export const VAULT_PRINCIPAL_TYPES = [
  "operator",
  "main-agent",
  "agent",
  "project",
  "trusted-agents",
  "integration",
  "harness",
] as const;

export const VAULT_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "player-one" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

export const PROVENANCE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sourceType"],
  properties: {
    sourceType: { type: "string" },
    sourceId: { type: "string" },
    sourceName: { type: "string" },
    provider: { type: "string" },
    accountHint: { type: "string" },
    consumers: { type: "array", items: { type: "string" } },
    precedence: { type: "integer" },
    importedAt: { type: "integer" },
    conflictGroupId: { type: "string" },
    duplicateOf: { type: "string" },
  },
} as const;

export const METADATA_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "title"],
  properties: {
    kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
    exposure: { type: "string", enum: ["secure-only", "legacy-exposed"] },
    title: { type: "string", minLength: 1 },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" }, maxItems: 100 },
    aliases: { type: "array", items: { type: "string" }, maxItems: 100 },
    provenance: PROVENANCE_SCHEMA,
  },
} as const;

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized || undefined;
}

export function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return [...new Set(value.map((entry) => entry.trim()).filter(Boolean))];
}

export function parseRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  const id = nonEmptyString(candidate.id);
  if (candidate.source !== "vault" || candidate.provider !== "player-one" || !id) {
    return undefined;
  }
  return { source: "vault", provider: "player-one", id };
}

function parseProvenance(value: unknown): VaultItemProvenance | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const input = value as Record<string, unknown>;
  const sourceType = nonEmptyString(input.sourceType);
  if (!sourceType) {
    return undefined;
  }
  return {
    sourceType,
    sourceId: nonEmptyString(input.sourceId),
    sourceName: nonEmptyString(input.sourceName),
    provider: nonEmptyString(input.provider),
    accountHint: nonEmptyString(input.accountHint),
    consumers: stringArray(input.consumers),
    precedence: typeof input.precedence === "number" ? input.precedence : undefined,
    importedAt: typeof input.importedAt === "number" ? input.importedAt : undefined,
    conflictGroupId: nonEmptyString(input.conflictGroupId),
    duplicateOf: nonEmptyString(input.duplicateOf),
  };
}

export function parseMetadata(value: unknown): VaultItemMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const input = value as Record<string, unknown>;
  const kind = nonEmptyString(input.kind);
  const title = nonEmptyString(input.title);
  const tags = stringArray(input.tags);
  const aliases = stringArray(input.aliases);
  if (!kind || !VAULT_ITEM_KINDS.includes(kind as VaultItemKind) || !title || !tags || !aliases) {
    return undefined;
  }
  const provenance = parseProvenance(input.provenance);
  if (input.provenance !== undefined && !provenance) {
    return undefined;
  }
  return {
    kind: kind as VaultItemKind,
    exposure: input.exposure === "secure-only" || input.exposure === "legacy-exposed" ? input.exposure : undefined,
    title,
    description: nonEmptyString(input.description),
    tags,
    aliases,
    provenance,
  };
}

export function publicItem(item: VaultStoredItem) {
  const provenance = item.metadata.provenance;
  const metadata =
    provenance?.sourceType === PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE && provenance.sourceId
      ? {
          ...item.metadata,
          provenance: {
            ...provenance,
            sourceId: PLATFORM_SIGN_IN_SESSION_SOURCE_TYPE,
          },
        }
      : item.metadata;
  return {
    ref: { source: "vault" as const, provider: "player-one" as const, id: item.id },
    projectId: item.projectId,
    accessMode: item.accessMode,
    creator: item.creator,
    status: item.status,
    currentVersion: item.currentVersion,
    materialFingerprint: item.materialFingerprint,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt,
    metadata,
  };
}
