import {
  AUTOMATIC_VAULT_BOOT_MIGRATION_ID,
  VAULT_ITEM_KINDS,
  VaultAccessDeniedError,
  cutoverOpenClawConfigMigration,
  cutoverProviderEnvironmentMigration,
  getVaultRuntimeStatus,
  getVaultService,
  importOpenClawConfigMigration,
  importProviderEnvironmentMigration,
  isVaultMigrationComplete,
  reloadVaultKeyProviderFromEnvironment,
  scanOpenClawConfigMigration,
  scanProviderEnvironmentMigration,
  type VaultAction,
  type VaultItemKind,
  type VaultItemMetadata,
  type VaultItemProvenance,
  type VaultPrincipalType,
  type VaultRef,
  type VaultStoredItem,
} from "openclaw/plugin-sdk/vault";
import { vaultResolve } from "../vault.js";
import {
  AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID,
  cutoverLegacyUserPromptCredentials,
  importLegacyUserPromptCredentials,
  scanLegacyUserPromptCredentials,
} from "../user-prompt-credential-migration.js";
import {
  createVaultAgentContext,
  isVaultManagementSurfaceAllowed,
  type VaultToolContext,
} from "../vault-access.js";

const VAULT_ACTIONS = ["discover", "use", "read", "manage", "share", "delete"] as const;
const VAULT_PRINCIPAL_TYPES = [
  "operator",
  "main-agent",
  "agent",
  "project",
  "trusted-agents",
  "integration",
] as const;

const VAULT_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["source", "provider", "id"],
  properties: {
    source: { type: "string", const: "vault" },
    provider: { type: "string", const: "easy" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const PROVENANCE_SCHEMA = {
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

const METADATA_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "title"],
  properties: {
    kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
    title: { type: "string", minLength: 1 },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" }, maxItems: 100 },
    aliases: { type: "array", items: { type: "string" }, maxItems: 100 },
    provenance: PROVENANCE_SCHEMA,
  },
} as const;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return [...new Set(value.map((entry) => entry.trim()).filter(Boolean))];
}

function parseRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const id = nonEmptyString(candidate.id);
  if (candidate.source !== "vault" || candidate.provider !== "easy" || !id) return undefined;
  return { source: "vault", provider: "easy", id };
}

function parseProvenance(value: unknown): VaultItemProvenance | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const sourceType = nonEmptyString(input.sourceType);
  if (!sourceType) return undefined;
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

function parseMetadata(value: unknown): VaultItemMetadata | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const kind = nonEmptyString(input.kind);
  const title = nonEmptyString(input.title);
  const tags = stringArray(input.tags);
  const aliases = stringArray(input.aliases);
  if (!kind || !VAULT_ITEM_KINDS.includes(kind as VaultItemKind) || !title || !tags || !aliases) {
    return undefined;
  }
  const provenance = parseProvenance(input.provenance);
  if (input.provenance !== undefined && !provenance) return undefined;
  return {
    kind: kind as VaultItemKind,
    title,
    description: nonEmptyString(input.description),
    tags,
    aliases,
    provenance,
  };
}

function publicItem(item: VaultStoredItem) {
  return {
    ref: { source: "vault" as const, provider: "easy" as const, id: item.id },
    projectId: item.projectId,
    status: item.status,
    currentVersion: item.currentVersion,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    expiresAt: item.expiresAt,
    metadata: item.metadata,
  };
}

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

type ManagementError =
  | "invalid_request"
  | "access_denied"
  | "material_unavailable"
  | "vault_unavailable";

function errorResult(error: ManagementError) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error }) }],
    isError: true,
  };
}

export function createOcVaultManageTool(context: VaultToolContext) {
  // The plugin registry probes factories with this reserved identity to index
  // schemas. Execution still performs the real owner/default-agent check.
  const registryProbe = context.agentId === "__registry_probe__";
  if (!registryProbe && !isVaultManagementSurfaceAllowed(context)) return null;

  return {
    name: "oc_vault_manage",
    label: "Manage Secure Vault",
    ownerOnly: true,
    description:
      "Operator vault administration for the default agent. Check lock status, create or rotate items from temporary user_prompt vault tokens, inspect and change grants, and read the redacted audit log. Material must arrive as a vault: token and is never returned by this tool. Trusted agents may discover metadata, but use and read access require an explicit agent, project, integration or trusted-agents grant.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "item",
            "items",
            "create",
            "replace",
            "update",
            "enable",
            "disable",
            "delete",
            "reload_keys",
            "rewrap_keys",
            "grants",
            "grant",
            "revoke",
            "audit",
            "migration_status",
            "migration_import",
            "migration_cutover",
          ],
        },
        ref: VAULT_REF_SCHEMA,
        metadata: METADATA_SCHEMA,
        materialToken: {
          type: "string",
          description: "Temporary vault: token returned by a secret user_prompt field.",
        },
        expiresAt: { type: "integer", description: "Optional Unix timestamp in milliseconds." },
        principalType: { type: "string", enum: [...VAULT_PRINCIPAL_TYPES] },
        principalId: {
          type: "string",
          description: "Required for agent, project and integration grants.",
        },
        actions: {
          type: "array",
          items: { type: "string", enum: [...VAULT_ACTIONS] },
          minItems: 1,
          uniqueItems: true,
        },
        grantId: { type: "string" },
        query: {
          type: "string",
          maxLength: 500,
          description: "Metadata search for item names, descriptions, tags, aliases and provenance.",
        },
        kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
        cursor: {
          type: "string",
          maxLength: 1000,
          description: "Opaque cursor returned by a previous items page.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        confirm: {
          type: "string",
          description:
            "Confirmation phrase for destructive or migration actions: import-legacy-credentials, cutover-legacy-credentials, rewrap-vault-data-keys, or delete:<item-id>. Dry-run migration_status and reload_keys need none.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      if (!isVaultManagementSurfaceAllowed(context)) return errorResult("access_denied");
      const action = nonEmptyString(raw.action);
      if (!action) return errorResult("invalid_request");
      try {
        if (action === "status") {
          return jsonResult({ ok: true, status: await getVaultRuntimeStatus() });
        }

        if (action === "reload_keys") {
          return jsonResult({ ok: true, status: await reloadVaultKeyProviderFromEnvironment() });
        }

        const authorization = createVaultAgentContext(context, {
          consumer: "oc_vault_manage",
          purpose: `vault ${action}`,
        });
        const service = await getVaultService();

        if (action === "rewrap_keys") {
          if (raw.confirm !== "rewrap-vault-data-keys") return errorResult("invalid_request");
          const rewrapped = await service.rewrapDataKeys(authorization);
          return jsonResult({ ok: true, rewrapped });
        }

        if (action === "items") {
          const query = nonEmptyString(raw.query);
          const kind = nonEmptyString(raw.kind);
          const cursor = nonEmptyString(raw.cursor);
          if (kind && !VAULT_ITEM_KINDS.includes(kind as VaultItemKind)) {
            return errorResult("invalid_request");
          }
          const page = await service.listItemsPage(authorization, {
            query,
            kind: kind as VaultItemKind | undefined,
            cursor,
            limit: typeof raw.limit === "number" ? raw.limit : undefined,
          });
          return jsonResult({
            ok: true,
            items: page.items.map(publicItem),
            total: page.total,
            nextCursor: page.nextCursor,
          });
        }

        if (action === "item") {
          const ref = parseRef(raw.ref);
          if (!ref) return errorResult("invalid_request");
          const item = await service.getManagedItem(authorization, ref.id);
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "migration_status") {
          const [coreComplete, userPromptComplete] = await Promise.all([
            isVaultMigrationComplete(AUTOMATIC_VAULT_BOOT_MIGRATION_ID),
            isVaultMigrationComplete(AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID),
          ]);
          const providerEnvironment = await scanProviderEnvironmentMigration({
            service,
            context: authorization,
            env: process.env,
            config: context.config as any,
          });
          const userPrompt = await scanLegacyUserPromptCredentials();
          const openClawConfig = await scanOpenClawConfigMigration({
            service,
            context: authorization,
            config: context.config as any,
            env: process.env,
          });
          return jsonResult({
            ok: true,
            migration: {
              automatic: { coreComplete, userPromptComplete },
              providerEnvironment,
              openClawConfig,
              userPrompt,
            },
          });
        }

        if (action === "migration_import") {
          if (
            raw.confirm !== "import-legacy-credentials" &&
            raw.confirm !== "import-provider-environment"
          ) {
            return errorResult("invalid_request");
          }
          const providerEnvironment = await importProviderEnvironmentMigration({
            service,
            context: authorization,
            env: process.env,
            config: context.config as any,
          });
          const userPrompt = await importLegacyUserPromptCredentials({
            service,
            context: authorization,
          });
          const openClawConfig = await importOpenClawConfigMigration({
            service,
            context: authorization,
            config: context.config as any,
            env: process.env,
          });
          return jsonResult({
            ok: true,
            migration: { providerEnvironment, openClawConfig, userPrompt },
          });
        }

        if (action === "migration_cutover") {
          if (
            raw.confirm !== "cutover-legacy-credentials" &&
            raw.confirm !== "cutover-provider-environment"
          ) {
            return errorResult("invalid_request");
          }
          const providerEnvironment = await cutoverProviderEnvironmentMigration({
            service,
            context: authorization,
            env: process.env,
            config: context.config as any,
          });
          const userPrompt = await cutoverLegacyUserPromptCredentials({
            service,
            context: authorization,
          });
          const openClawConfig = await cutoverOpenClawConfigMigration({
            service,
            context: authorization,
            config: context.config as any,
            env: process.env,
          });
          return jsonResult({
            ok: true,
            migration: { providerEnvironment, openClawConfig, userPrompt },
          });
        }

        if (action === "create" || action === "replace") {
          const metadata = parseMetadata(raw.metadata);
          const materialToken = nonEmptyString(raw.materialToken); // secret-scan-ok
          const ref = action === "replace" ? parseRef(raw.ref) : undefined;
          if (!metadata || !materialToken?.startsWith("vault:") || (action === "replace" && !ref)) {
            return errorResult("invalid_request");
          }
          const material = vaultResolve(materialToken);
          if (material === null) return errorResult("material_unavailable");
          const materialBytes = Buffer.from(material, "utf8");
          const input = {
            metadata,
            material: materialBytes,
            expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : undefined,
          };
          let item: VaultStoredItem;
          try {
            item =
              action === "create"
                ? await service.createItem(authorization, input)
                : await service.replaceItem(authorization, ref!.id, input);
          } finally {
            materialBytes.fill(0);
          }
          return jsonResult({
            ok: true,
            item: publicItem(item),
            temporaryTokenRetained: true,
            next: "Verify the saved credential, then invalidate the temporary token with vault_resolve action=invalidate.",
          });
        }

        if (action === "update") {
          const ref = parseRef(raw.ref);
          const metadata = parseMetadata(raw.metadata);
          if (!ref || !metadata) return errorResult("invalid_request");
          const item = await service.updateItemMetadata(authorization, ref.id, metadata);
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "enable" || action === "disable") {
          const ref = parseRef(raw.ref);
          if (!ref) return errorResult("invalid_request");
          const item = await service.setItemEnabled(authorization, ref.id, action === "enable");
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "delete") {
          const ref = parseRef(raw.ref);
          if (!ref || raw.confirm !== `delete:${ref.id}`) return errorResult("invalid_request");
          await service.deleteItem(authorization, ref.id);
          return jsonResult({ ok: true, deleted: ref });
        }

        if (action === "grants") {
          const ref = parseRef(raw.ref);
          if (!ref) return errorResult("invalid_request");
          const grants = await service.listItemGrants(authorization, ref.id);
          return jsonResult({ ok: true, ref, grants });
        }

        if (action === "grant") {
          const ref = parseRef(raw.ref);
          const principalType = nonEmptyString(raw.principalType);
          const principalId = nonEmptyString(raw.principalId);
          const actions = stringArray(raw.actions);
          if (
            !ref ||
            !principalType ||
            !VAULT_PRINCIPAL_TYPES.includes(principalType as VaultPrincipalType) ||
            !actions?.length ||
            actions.some((entry) => !VAULT_ACTIONS.includes(entry as VaultAction)) ||
            (["agent", "project", "integration"].includes(principalType) && !principalId) ||
            (principalType === "integration" && actions.some((entry) => entry !== "use"))
          ) {
            return errorResult("invalid_request");
          }
          const grant = await service.grantItem(authorization, {
            itemId: ref.id,
            principalType: principalType as VaultPrincipalType,
            principalId,
            actions: actions as VaultAction[],
            expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : undefined,
          });
          return jsonResult({ ok: true, grant });
        }

        if (action === "revoke") {
          const grantId = nonEmptyString(raw.grantId);
          if (!grantId) return errorResult("invalid_request");
          await service.revokeGrant(authorization, grantId);
          return jsonResult({ ok: true, revoked: grantId });
        }

        if (action === "audit") {
          const records = await service.listAudit(
            authorization,
            typeof raw.limit === "number" ? raw.limit : undefined,
          );
          return jsonResult({ ok: true, records });
        }

        return errorResult("invalid_request");
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) return errorResult("access_denied");
        return errorResult("vault_unavailable");
      }
    },
  };
}
