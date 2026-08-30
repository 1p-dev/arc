import { cancelOperatorRequestByDedupeKey } from "../../channels/operator/registry.js";
import {
  createVaultOperatorContext,
  isVaultManagementSurfaceAllowed,
  validateVaultAccessRequestIdentities,
  type VaultProjectIdResolver,
  type VaultToolContext,
} from "../../vault/access.js";
import { getVaultBrokerControl, type VaultBrokerControlClient } from "../../vault/broker-control.js";
import { getVaultInstallationProfile } from "../../vault/installation-profile.js";
import { AUTOMATIC_VAULT_BOOT_MIGRATION_ID } from "../../vault/migration/ids.js";
// By NAME, never by import: naming `vault/migration/{config,import}.js` here
// would put `secrets/apply.ts` and the bundled extensions into the import graph
// of every seam that reaches this tool. See vault/migration/registry.ts.
import {
  importOpenClawConfigMigration,
  importProviderEnvironmentMigration,
  scanOpenClawConfigMigration,
  scanProviderEnvironmentMigration,
} from "../../vault/migration/registry.js";
import { VaultReferenceCheckError, type VaultItemReference } from "../../vault/references.js";
import {
  getVaultRuntimeStatus,
  getVaultService,
  isVaultMigrationComplete,
  reloadVaultKeyProviderFromEnvironment,
} from "../../vault/runtime.js";
import { VaultAccessDeniedError, VaultItemInUseError } from "../../vault/service.js";
import {
  VAULT_ITEM_KINDS,
  type VaultAccessMode,
  type VaultAction,
  type VaultItemKind,
  type VaultItemMetadata,
  type VaultItemProvenance,
  type VaultPrincipalType,
  type VaultRef,
  type VaultStoredItem,
} from "../../vault/types.js";
import {
  AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID,
  importLegacyUserPromptCredentials,
  scanLegacyUserPromptCredentials,
} from "../../vault/user-prompt-credential-migration.js";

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
    exposure: { type: "string", enum: ["secure-only", "legacy-exposed"] },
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
    exposure:
      input.exposure === "secure-only" || input.exposure === "legacy-exposed"
        ? input.exposure
        : undefined,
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
    accessMode: item.accessMode,
    creator: item.creator,
    status: item.status,
    currentVersion: item.currentVersion,
    materialFingerprint: item.materialFingerprint,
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
  | "item_in_use"
  | "reference_check_failed"
  | "vault_unavailable";

function errorResult(error: ManagementError, details: Record<string, unknown> = {}) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error, ...details }) }],
    isError: true,
  };
}

type OcVaultManageDependencies = {
  broker?: Pick<VaultBrokerControlClient, "revoke">;
  resolveProjectId?: VaultProjectIdResolver;
};

export function createOcVaultManageTool(
  context: VaultToolContext,
  dependencies: OcVaultManageDependencies = {},
) {
  // The plugin registry probes factories with this reserved identity to index
  // schemas. Execution still performs the real owner/default-agent check.
  const registryProbe = context.agentId === "__registry_probe__";
  if (!registryProbe && !isVaultManagementSurfaceAllowed(context)) return null;

  return {
    name: "oc_vault_manage",
    label: "Manage Secure Vault",
    ownerOnly: true,
    description:
      "Operator vault administration for the default agent. Check lock status, inspect metadata and instance-scoped equality fingerprints, manage durable access and automatic bindings, revoke sessions, and read the redacted audit log. New or replacement material must use the direct browser capture surface and never enters an agent tool call.",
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
            "bindings",
            "binding_revoke",
            "sessions",
            "session_revoke",
            "audit",
            "migration_status",
            "migration_import",
          ],
        },
        ref: VAULT_REF_SCHEMA,
        metadata: METADATA_SCHEMA,
        principalType: { type: "string", enum: [...VAULT_PRINCIPAL_TYPES] },
        principalId: {
          type: "string",
          description: "Required for agent, project and integration grants.",
        },
        grantProjectId: {
          type: "string",
          description:
            'Project scope for an agent or project grant. Omit for the item\'s home project; pass "all" for every project including future ones (operator only).',
        },
        effect: { type: "string", enum: ["allow", "deny"] },
        accessMode: { type: "string", enum: ["owner-managed", "operator-managed"] },
        allProjects: {
          type: "boolean",
          description: "List requests across every project. The Vault UI uses this by default.",
        },
        actions: {
          type: "array",
          items: { type: "string", enum: [...VAULT_ACTIONS] },
          minItems: 1,
          uniqueItems: true,
        },
        grantId: { type: "string" },
        bindingId: { type: "string" },
        sessionId: { type: "string" },
        requestId: { type: "string" },
        decision: { type: "string", enum: ["approve", "deny"] },
        reason: { type: "string", maxLength: 1000 },
        status: {
          type: "string",
          enum: ["pending", "approved", "denied", "cancelled", "expired"],
        },
        query: {
          type: "string",
          maxLength: 500,
          description:
            "Metadata search for item names, descriptions, tags, aliases and provenance.",
        },
        kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
        cursor: {
          type: "string",
          maxLength: 1000,
          description: "Opaque cursor returned by a previous items page.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        force: {
          type: "boolean",
          description:
            "Delete even when durable references remain. Requires force-delete:<item-id>.",
        },
        confirm: {
          type: "string",
          description:
            "Confirmation phrase for destructive or migration actions: import-legacy-credentials, rewrap-vault-data-keys, delete:<item-id>, or force-delete:<item-id>. Dry-run migration_status, references and reload_keys need none.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      if (!isVaultManagementSurfaceAllowed(context)) return errorResult("access_denied");
      const action = nonEmptyString(raw.action);
      if (!action) return errorResult("invalid_request");
      try {
        if (action === "status") {
          return jsonResult({
            ok: true,
            status: await getVaultRuntimeStatus(),
            installation: getVaultInstallationProfile(),
          });
        }

        if (action === "reload_keys") {
          return jsonResult({ ok: true, status: await reloadVaultKeyProviderFromEnvironment() });
        }

        const authorization = createVaultOperatorContext(context, {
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

        if (action === "references") {
          const ref = parseRef(raw.ref);
          if (!ref) return errorResult("invalid_request");
          const references = await service.listItemReferences(authorization, ref.id);
          return jsonResult({ ok: true, ref, references });
        }

        if (action === "migration_status") {
          const installation = getVaultInstallationProfile();
          if (installation.profile === "vault-native") {
            return jsonResult({
              ok: true,
              migration: {
                installation,
                automatic: { core: "not-applicable", userPrompt: "not-applicable" },
              },
            });
          }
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
              installation,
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
          if (!ref) return errorResult("invalid_request");
          const force = raw.force === true;
          const confirmation = force ? `force-delete:${ref.id}` : `delete:${ref.id}`;
          if (raw.confirm !== confirmation) return errorResult("invalid_request");
          await service.deleteItem(authorization, ref.id, { force });
          return jsonResult({ ok: true, deleted: ref, forced: force });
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
          const grantProjectId = nonEmptyString(raw.grantProjectId);
          const requestedActions = stringArray(raw.actions);
          if (
            !ref ||
            !principalType ||
            !VAULT_PRINCIPAL_TYPES.includes(principalType as VaultPrincipalType) ||
            !requestedActions?.length ||
            requestedActions.some((entry) => !VAULT_ACTIONS.includes(entry as VaultAction)) ||
            (["agent", "project", "integration"].includes(principalType) && !principalId) ||
            (principalType === "integration" && requestedActions.some((entry) => entry !== "use"))
          ) {
            return errorResult("invalid_request");
          }
          // Older Vault pages called a metadata-only grant "Share". Keep
          // those clients useful under the durable-access model: an operator
          // share to an agent audience now includes command use.
          const actions = [...requestedActions] as VaultAction[];
          if (
            raw.effect !== "deny" &&
            principalType !== "integration" &&
            actions.includes("discover") &&
            !actions.includes("use")
          ) {
            actions.push("use");
          }
          const grant = await service.grantItem(authorization, {
            itemId: ref.id,
            principalType: principalType as VaultPrincipalType,
            principalId,
            projectId: grantProjectId === "all" ? null : grantProjectId,
            effect: raw.effect === "deny" ? "deny" : "allow",
            actions,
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

        if (action === "access_mode") {
          const ref = parseRef(raw.ref);
          const accessMode = nonEmptyString(raw.accessMode) as VaultAccessMode | undefined;
          if (!ref || (accessMode !== "owner-managed" && accessMode !== "operator-managed")) {
            return errorResult("invalid_request");
          }
          const item = await service.setItemAccessMode(authorization, ref.id, accessMode);
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "access_requests") {
          const ref = parseRef(raw.ref);
          const status = nonEmptyString(raw.status) as
            | "pending"
            | "approved"
            | "denied"
            | "cancelled"
            | "expired"
            | undefined;
          const requests = await service.listAccessRequests(authorization, {
            itemId: ref?.id,
            projectId: raw.allProjects === true ? undefined : authorization.projectId,
            status,
          });
          return jsonResult({ ok: true, requests });
        }

        if (action === "access_request_decide") {
          const requestId = nonEmptyString(raw.requestId);
          const decision =
            raw.decision === "approve" || raw.decision === "deny" ? raw.decision : undefined;
          if (!requestId || !decision) return errorResult("invalid_request");
          if (decision === "approve") {
            const pending = (
              await service.listAccessRequests(authorization, { status: "pending" })
            ).find((request) => request.id === requestId);
            if (pending) {
              const validation = validateVaultAccessRequestIdentities(
                context.config,
                pending,
                dependencies.resolveProjectId,
              );
              if (!validation.ok) {
                return errorResult("invalid_request", {
                  reason: validation.reason,
                  message:
                    "This access request is stale or has an invalid recipient. Deny it or ask the agent to create a new request.",
                });
              }
            }
          }
          const request = await service.decideAccessRequest(authorization, requestId, {
            decision,
            reason: nonEmptyString(raw.reason),
          });
          // The request is settled, so its notification must leave the bell:
          // otherwise the dropdown keeps asking the operator to decide
          // something they just decided. Both surfaces route through here --
          // the Vault page and the chat card -- so this covers both. Failure
          // is not fatal: the decision is already durable, and a stale row is
          // better than an unwound approval.
          await cancelOperatorRequestByDedupeKey({
            dedupeKey: `vault-access:${requestId}`,
            reason: `access_request_${decision}`,
          }).catch(() => undefined);
          return jsonResult({ ok: true, request });
        }

        if (action === "access_history") {
          const ref = parseRef(raw.ref);
          const events = await service.listAccessEvents(authorization, {
            itemId: ref?.id,
            limit: typeof raw.limit === "number" ? raw.limit : undefined,
          });
          return jsonResult({ ok: true, events });
        }

        if (action === "bindings") {
          const ref = parseRef(raw.ref);
          if (!ref) return errorResult("invalid_request");
          const bindings = await service.listItemUseBindings(authorization, ref.id);
          return jsonResult({ ok: true, ref, bindings });
        }

        if (action === "binding_revoke") {
          const bindingId = nonEmptyString(raw.bindingId);
          if (!bindingId) return errorResult("invalid_request");
          const binding = await service.revokeUseBinding(authorization, bindingId);
          const brokerRevoked = await (dependencies.broker ?? getVaultBrokerControl())
            .revoke("binding", bindingId)
            .then(() => true)
            .catch(() => false);
          return jsonResult({ ok: true, binding, brokerRevoked });
        }

        if (action === "sessions") {
          const sessions = await service.listUseSessions(authorization);
          return jsonResult({ ok: true, sessions });
        }

        if (action === "session_revoke") {
          const sessionId = nonEmptyString(raw.sessionId);
          if (!sessionId) return errorResult("invalid_request");
          const session = await service.revokeUseSession(authorization, sessionId);
          const brokerRevoked = await (dependencies.broker ?? getVaultBrokerControl())
            .revoke("session", sessionId)
            .then(() => true)
            .catch(() => false);
          return jsonResult({ ok: true, revoked: Boolean(session), session, brokerRevoked });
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
        if (error instanceof Error && error.message.startsWith("vault_access_request_")) {
          return errorResult("invalid_request", {
            reason: error.message,
            message:
              "This access request is stale or has an invalid recipient. Deny it or ask the agent to create a new request.",
          });
        }
        if (error instanceof VaultItemInUseError) {
          return errorResult("item_in_use", {
            references: error.references as VaultItemReference[],
          });
        }
        if (error instanceof VaultReferenceCheckError) {
          return errorResult("reference_check_failed");
        }
        return errorResult("vault_unavailable");
      }
    },
  };
}
