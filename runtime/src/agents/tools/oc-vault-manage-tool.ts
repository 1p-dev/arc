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
  importPlayerOneConfigMigration,
  importProviderEnvironmentMigration,
  scanPlayerOneConfigMigration,
  scanProviderEnvironmentMigration,
} from "../../vault/migration/registry.js";
import { operatorOnlyMetadataChange } from "../../vault/provenance.js";
import { VaultReferenceCheckError } from "../../vault/references.js";
import {
  getVaultRuntimeStatus,
  getVaultService,
  isVaultMigrationComplete,
  reloadVaultKeyProviderFromEnvironment,
} from "../../vault/runtime.js";
import { VaultAccessDeniedError, VaultInvalidMaterialError, VaultItemInUseError } from "../../vault/service.js";
import {
  isVaultCapabilityId,
  VAULT_CAPABILITIES,
  VAULT_CAPABILITY_LABELS,
  VAULT_ITEM_KINDS,
  type VaultAccessMode,
  type VaultAction,
  type VaultCapabilityId,
  type VaultItemKind,
  type VaultPrincipalType,
} from "../../vault/types.js";
import {
  AUTOMATIC_USER_PROMPT_VAULT_MIGRATION_ID,
  importLegacyUserPromptCredentials,
  scanLegacyUserPromptCredentials,
} from "../../vault/user-prompt-credential-migration.js";
import {
  METADATA_SCHEMA,
  nonEmptyString,
  parseMetadata,
  parseRef,
  publicItem,
  stringArray,
  VAULT_ACTIONS,
  VAULT_MANAGE_ACTIONS,
  VAULT_PRINCIPAL_TYPES,
  VAULT_REF_SCHEMA,
} from "./oc-vault-manage-tool.params.js";
import { errorResult, invalidRequest, jsonResult } from "./oc-vault-manage-tool.results.js";
import { REGISTRY_PROBE_AGENT_ID } from "./registry/probe-context.js";
import { vaultEntryCloseReason } from "./vault-decision-reason.js";

type OcVaultManageDependencies = {
  broker?: Pick<VaultBrokerControlClient, "revoke">;
  resolveProjectId?: VaultProjectIdResolver;
};

function parseCapabilityId(value: unknown): VaultCapabilityId | undefined {
  const candidate = nonEmptyString(value);
  return candidate && isVaultCapabilityId(candidate) ? candidate : undefined;
}

/**
 * The operator-facing name of every capability, sent beside the rows.
 *
 * A capability grant has no item to take a title from, so the Vault UI would
 * otherwise have to keep its own copy of these names and drift from this list.
 */
function capabilityCatalogue(): Array<{ id: VaultCapabilityId; label: string }> {
  return VAULT_CAPABILITIES.map((id) => ({ id, label: VAULT_CAPABILITY_LABELS[id] }));
}

/** The metadata field an operator-only change is in, for the refusal. */
const OPERATOR_ONLY_FIELDS = {
  provider: "metadata.provenance.provider",
  source: "metadata.provenance.sourceType",
  tag: "metadata.tags",
  exposure: "metadata.exposure",
} as const;

export function createOcVaultManageTool(context: VaultToolContext, dependencies: OcVaultManageDependencies = {}) {
  // The plugin registry probes factories with this reserved identity to index
  // schemas. Execution still performs the real owner/default-agent check.
  const registryProbe = context.agentId === REGISTRY_PROBE_AGENT_ID;
  if (!registryProbe && !isVaultManagementSurfaceAllowed(context)) {
    return null;
  }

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
          enum: [...VAULT_MANAGE_ACTIONS],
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
        capabilityId: { type: "string", enum: [...VAULT_CAPABILITIES] },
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
          description: "Metadata search for item names, descriptions, tags, aliases and provenance.",
        },
        kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
        cursor: {
          type: "string",
          maxLength: 1000,
          description: "Opaque cursor returned by a previous items page.",
        },
        ids: {
          type: "array",
          maxItems: 100,
          items: { type: "string", maxLength: 200 },
          description: "On items: list only these item ids (at most 100), for the names of ids seen elsewhere.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        force: {
          type: "boolean",
          description: "Delete even when durable references remain. Requires force-delete:<item-id>.",
        },
        revokeBindings: {
          type: "boolean",
          description:
            "On delete: first revoke the item's idle use bindings, then delete. A binding held by a live use session is never revoked and the delete still refuses, naming it. Uses the ordinary delete:<item-id> confirmation.",
        },
        confirm: {
          type: "string",
          description:
            "Confirmation phrase for destructive or migration actions: import-legacy-credentials, rewrap-vault-data-keys, delete:<item-id>, or force-delete:<item-id>. Dry-run migration_status, references and reload_keys need none.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      if (!isVaultManagementSurfaceAllowed(context)) {
        return errorResult("access_denied");
      }
      const action = nonEmptyString(raw.action);
      if (!action) {
        return invalidRequest("action", `one of ${VAULT_MANAGE_ACTIONS.join(", ")}`);
      }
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
          if (raw.confirm !== "rewrap-vault-data-keys") {
            return invalidRequest("confirm", 'the exact phrase "rewrap-vault-data-keys"');
          }
          const rewrapped = await service.rewrapDataKeys(authorization);
          return jsonResult({ ok: true, rewrapped });
        }

        if (action === "items") {
          const query = nonEmptyString(raw.query);
          const kind = nonEmptyString(raw.kind);
          const cursor = nonEmptyString(raw.cursor);
          const ids = Array.isArray(raw.ids) ? raw.ids.filter((id): id is string => typeof id === "string") : undefined;
          if (raw.ids !== undefined && (!ids || ids.length !== (raw.ids as unknown[]).length || ids.length > 100)) {
            return invalidRequest("ids", "an array of at most 100 item ids");
          }
          if (kind && !VAULT_ITEM_KINDS.includes(kind as VaultItemKind)) {
            return invalidRequest("kind", `one of ${VAULT_ITEM_KINDS.join(", ")}`);
          }
          const page = await service.listItemsPage(authorization, {
            query,
            kind: kind as VaultItemKind | undefined,
            cursor,
            ids,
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
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
          const item = await service.getManagedItem(authorization, ref.id);
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "references") {
          const ref = parseRef(raw.ref);
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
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
          const playerOneConfig = await scanPlayerOneConfigMigration({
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
              playerOneConfig,
              userPrompt,
            },
          });
        }

        if (action === "migration_import") {
          if (raw.confirm !== "import-legacy-credentials" && raw.confirm !== "import-provider-environment") {
            return invalidRequest(
              "confirm",
              'the exact phrase "import-legacy-credentials" or "import-provider-environment"',
            );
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
          const playerOneConfig = await importPlayerOneConfigMigration({
            service,
            context: authorization,
            config: context.config as any,
            env: process.env,
          });
          return jsonResult({
            ok: true,
            migration: { providerEnvironment, playerOneConfig, userPrompt },
          });
        }

        if (action === "update") {
          const ref = parseRef(raw.ref);
          const metadata = parseMetadata(raw.metadata);
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
          if (!metadata) {
            return invalidRequest("metadata", "an object of item metadata fields");
          }
          // The service sees this tool as the operator, so it holds the operator-only rule itself: an agent never
          // relabels an item for a provider, says it was typed or linked on Accounts or into a capture form (by its
          // source or its capture tags), or changes its exposure (re-review of lane O, B).
          const current = await service.getManagedItem(authorization, ref.id);
          const operatorOnly = operatorOnlyMetadataChange(current.metadata, metadata);
          if (operatorOnly) {
            return errorResult("access_denied", {
              field: OPERATOR_ONLY_FIELDS[operatorOnly],
              message:
                "Where a Vault item came from, the provider it is for and whether a model may have read it are set when the operator enters or connects it on Accounts, never by this tool. Nothing was changed.",
            });
          }
          const item = await service.updateItemMetadata(authorization, ref.id, metadata);
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "enable" || action === "disable") {
          const ref = parseRef(raw.ref);
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
          const item = await service.setItemEnabled(authorization, ref.id, action === "enable");
          return jsonResult({ ok: true, item: publicItem(item) });
        }

        if (action === "delete") {
          const ref = parseRef(raw.ref);
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
          const force = raw.force === true;
          const confirmation = force ? `force-delete:${ref.id}` : `delete:${ref.id}`;
          if (raw.confirm !== confirmation) {
            // The whole of the 0.3.198 shakedown's N7: `confirm` is a PHRASE
            // carrying the item id, not a boolean, and the refusal said nothing.
            return invalidRequest("confirm", `the exact phrase "${confirmation}"`);
          }
          // Clearing the item's own idle use bindings is not a force: it stays
          // on the ordinary confirmation phrase and it still refuses on
          // everything else that holds the item, a binding with a live session
          // included. It exists because the 0.3.206 integration-3 probe had to
          // make two `binding_revoke` calls by hand to delete an item whose only
          // holders were the bindings its own two runs had just left
          // (abnormality 2), with `sessions` reading empty throughout.
          let bindings: { revoked: string[]; keptForLiveSessions: string[] } | undefined;
          if (raw.revokeBindings === true && !force) {
            const outcome = await service.revokeIdleUseBindings(authorization, ref.id);
            const broker = dependencies.broker ?? getVaultBrokerControl();
            for (const binding of outcome.revoked) {
              await broker.revoke("binding", binding.id).catch(() => undefined);
            }
            bindings = {
              revoked: outcome.revoked.map((binding) => binding.id),
              keptForLiveSessions: outcome.keptForLiveSessions.map((binding) => binding.id),
            };
          }
          try {
            await service.deleteItem(authorization, ref.id, { force });
          } catch (error) {
            if (bindings && error instanceof VaultItemInUseError) {
              // Say what was revoked as well as what still holds the item, or
              // the caller cannot tell a no-op from a partial clear.
              return errorResult("item_in_use", {
                references: error.references,
                message: error.message,
                bindings,
              });
            }
            throw error;
          }
          return jsonResult({ ok: true, deleted: ref, forced: force, ...(bindings ? { bindings } : {}) });
        }

        if (action === "grants") {
          const ref = parseRef(raw.ref);
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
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
            (["agent", "project", "integration", "harness"].includes(principalType) && !principalId) ||
            (principalType === "integration" && requestedActions.some((entry) => entry !== "use"))
          ) {
            return invalidRequest(
              "ref, principalType, principalId or actions",
              `a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}, principalType one of ${VAULT_PRINCIPAL_TYPES.join(", ")} ` +
                `(principalId required for agent, project, harness and integration), and actions from ` +
                `${VAULT_ACTIONS.join(", ")} (integration grants take "use" only)`,
            );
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
          if (!grantId) {
            return invalidRequest("grantId", "the id of a grant from the grants action");
          }
          await service.revokeGrant(authorization, grantId);
          return jsonResult({ ok: true, revoked: grantId });
        }

        if (action === "access_mode") {
          const ref = parseRef(raw.ref);
          const accessMode = nonEmptyString(raw.accessMode) as VaultAccessMode | undefined;
          if (!ref || (accessMode !== "owner-managed" && accessMode !== "operator-managed")) {
            return invalidRequest(
              "ref or accessMode",
              'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"} and accessMode "owner-managed" or "operator-managed"',
            );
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
          const decision = raw.decision === "approve" || raw.decision === "deny" ? raw.decision : undefined;
          if (!requestId || !decision) {
            return invalidRequest(
              "requestId or decision",
              'a request id from access_requests and decision "approve" or "deny"',
            );
          }
          if (decision === "approve") {
            const pending = (await service.listAccessRequests(authorization, { status: "pending" })).find(
              (request) => request.id === requestId,
            );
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
            reason: vaultEntryCloseReason("access", request.status),
          }).catch(() => undefined);
          return jsonResult({ ok: true, request });
        }

        if (action === "capability_grants") {
          const capabilityId = parseCapabilityId(raw.capabilityId);
          if (raw.capabilityId !== undefined && !capabilityId) {
            return invalidRequest("capabilityId", `one of ${VAULT_CAPABILITIES.join(", ")}`);
          }
          const grants = await service.listCapabilityGrants(authorization, capabilityId);
          return jsonResult({ ok: true, capabilities: capabilityCatalogue(), grants });
        }

        if (action === "capability_grant") {
          const capabilityId = parseCapabilityId(raw.capabilityId);
          const principalType = nonEmptyString(raw.principalType);
          const principalId = nonEmptyString(raw.principalId);
          const grantProjectId = nonEmptyString(raw.grantProjectId);
          if (!capabilityId || !principalType || !VAULT_PRINCIPAL_TYPES.includes(principalType as VaultPrincipalType)) {
            return invalidRequest(
              "capabilityId or principalType",
              `a capability from ${VAULT_CAPABILITIES.join(", ")} and a principal type`,
            );
          }
          const grant = await service.grantCapability(authorization, {
            capabilityId,
            principalType: principalType as VaultPrincipalType,
            principalId,
            // "all" is the explicit every-project scope, exactly as it is for
            // an item grant, and it stays operator-only for the same reason.
            projectId: grantProjectId === "all" ? undefined : (grantProjectId ?? authorization.projectId),
          });
          return jsonResult({ ok: true, grant });
        }

        if (action === "capability_grant_revoke") {
          const grantId = nonEmptyString(raw.grantId);
          if (!grantId) {
            return invalidRequest("grantId", "a grant id from capability_grants");
          }
          await service.revokeCapabilityGrant(authorization, grantId);
          return jsonResult({ ok: true, revoked: grantId });
        }

        if (action === "capability_requests") {
          const capabilityId = parseCapabilityId(raw.capabilityId);
          const status = nonEmptyString(raw.status) as
            | "pending"
            | "approved"
            | "denied"
            | "cancelled"
            | "expired"
            | undefined;
          const requests = await service.listCapabilityRequests(authorization, { capabilityId, status });
          return jsonResult({ ok: true, capabilities: capabilityCatalogue(), requests });
        }

        if (action === "capability_request_decide") {
          const requestId = nonEmptyString(raw.requestId);
          const decision = raw.decision === "approve" || raw.decision === "deny" ? raw.decision : undefined;
          if (!requestId || !decision) {
            return invalidRequest(
              "requestId or decision",
              'a request id from capability_requests and decision "approve" or "deny"',
            );
          }
          const request = await service.decideCapabilityRequest(authorization, {
            requestId,
            decision,
            reason: nonEmptyString(raw.reason),
          });
          // An approval that came too late returns no request, so its status is read. A failed read only leaves the
          // entry's closing reason unsaid: the decision has been made.
          const settled =
            request ??
            (await service.listCapabilityRequests(authorization).catch(() => [])).find(
              (entry) => entry.id === requestId,
            );
          // Settled, so the bell must stop asking, for the reason the item
          // decision gives above.
          await cancelOperatorRequestByDedupeKey({
            dedupeKey: `vault-capability:${requestId}`,
            reason: vaultEntryCloseReason("capability", settled?.status),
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
          if (!ref) {
            return invalidRequest("ref", 'a vault reference, {source:"vault", provider:"player-one", id:"<item-id>"}');
          }
          const bindings = await service.listItemUseBindings(authorization, ref.id);
          return jsonResult({ ok: true, ref, bindings });
        }

        if (action === "binding_revoke") {
          const bindingId = nonEmptyString(raw.bindingId);
          if (!bindingId) {
            return invalidRequest("bindingId", "the id of a binding from the bindings action");
          }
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
          if (!sessionId) {
            return invalidRequest("sessionId", "the id of a session from the sessions action");
          }
          const session = await service.revokeUseSession(authorization, sessionId);
          const brokerRevoked = await (dependencies.broker ?? getVaultBrokerControl())
            .revoke("session", sessionId)
            .then(() => true)
            .catch(() => false);
          return jsonResult({ ok: true, revoked: Boolean(session), session, brokerRevoked });
        }

        if (action === "audit") {
          const records = await service.listAudit(authorization, typeof raw.limit === "number" ? raw.limit : undefined);
          return jsonResult({ ok: true, records });
        }

        return invalidRequest("action", `one of ${VAULT_MANAGE_ACTIONS.join(", ")}`);
      } catch (error) {
        if (error instanceof VaultAccessDeniedError) {
          return errorResult("access_denied");
        }
        if (error instanceof Error && error.message.startsWith("vault_access_request_")) {
          return errorResult("invalid_request", {
            reason: error.message,
            message:
              "This access request is stale or has an invalid recipient. Deny it or ask the agent to create a new request.",
          });
        }
        if (error instanceof VaultInvalidMaterialError) {
          return errorResult("invalid_request", {
            reason: error.reason,
            message: error.message,
          });
        }
        if (error instanceof VaultItemInUseError) {
          return errorResult("item_in_use", {
            references: error.references,
            // The sentence names each binding's two clocks and the call that
            // clears it. Without it the caller sees reference ids and waits.
            message: error.message,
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
