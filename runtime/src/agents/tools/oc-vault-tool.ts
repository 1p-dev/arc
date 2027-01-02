import { askOperator } from "../../channels/operator/registry.js";
import { closeVaultInboxEntry } from "../../channels/operator/vault-request-sync.js";
import { resolveGatewayRuntimeIdentity } from "../../infra/exec-runtime.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  createVaultAgentContext,
  isVaultAgentSurfaceAllowed,
  resolveConfiguredVaultAgentId,
  resolveVaultHarnessId,
  resolveVaultProjectId,
  type VaultProjectIdResolver,
  type VaultToolContext,
} from "../../vault/access.js";
import { VAULT_REQUEST_PENDING_TEXT } from "../../vault/approval-entries.js";
import { getVaultBrokerControl, type VaultBrokerControlClient } from "../../vault/broker-control.js";
import { parseFlowConnectionPrincipalId } from "../../vault/flow-connection-grant.js";
import {
  InvalidVaultGenerateSpecError,
  VAULT_GENERATE_FORMATS,
  VAULT_GENERATE_MAX_LENGTH,
  VAULT_GENERATE_MIN_LENGTH,
  generateVaultSecretValue,
  parseVaultGenerateSpec,
  type VaultGenerateSpec,
} from "../../vault/generate.js";
import { VaultReservedTagError } from "../../vault/provenance.js";
import { getVaultService } from "../../vault/runtime.js";
import { VAULT_SEARCH_PATTERN_MAX_LENGTH } from "../../vault/search-pattern.js";
import {
  VAULT_SEARCH_MATCH_MODES,
  VAULT_SEARCH_QUERY_MAX_LENGTH,
  type VaultSearchMatchMode,
} from "../../vault/search-ranking.js";
import { VaultAccessDeniedError, type VaultSearchPage } from "../../vault/service.js";
import {
  VAULT_HTTP_INJECTION_TYPES,
  VAULT_ITEM_KINDS,
  VAULT_USE_PROTOCOLS,
  type VaultAccessRequestStatus,
  type VaultGrant,
  type VaultItemKind,
  type VaultPrincipalType,
} from "../../vault/types.js";
import { InvalidCredentialNameError } from "../../vault/user-prompt-credentials.js";
import {
  saveAgentImportedVaultCredential,
  type SavedUserPromptVaultCredential,
  VaultCredentialKindChangeError,
} from "../../vault/user-prompt-vault.js";
import { createSensitiveToolResultDetails } from "../sensitive-tool-result.js";
import { deleteVaultItem, type VaultDeleteDependencies, type VaultDeleteTurnFacts } from "./oc-vault-tool.delete.js";
import { type FlowWebhookWorkspaceLookup, resolveFlowWebhookRecipient } from "./oc-vault-tool.flow-webhook.js";
import { answerHarnessVaultAction, harnessVaultDescription, harnessVaultParameters } from "./oc-vault-tool.harness.js";
import {
  parseRef,
  parseUsePolicy,
  publicItem,
  requestedAccess,
  stringArray,
  text,
  VAULT_REF_SCHEMA,
  vaultRef,
  boolean,
} from "./oc-vault-tool.params.js";
import {
  accessRequestQuestion,
  harnessFileRequestText,
  harnessFileShareText,
  useRequestQuestion,
  VAULT_AGENT_BINDING_SCOPE,
  VAULT_READ_HELD_MESSAGE,
  VAULT_USE_HELD_MESSAGE,
  VAULT_USE_HELP,
  vaultReviewPath,
} from "./oc-vault-tool.prompts.js";
import { describeThrownVaultError, errorResult, jsonResult } from "./oc-vault-tool.results.js";

type OcVaultDependencies = {
  notifyOperator?: (input: Parameters<typeof askOperator>[0]) => Promise<{ requestId: string; deduplicated: boolean }>;
  /** Compatibility injection name retained for older focused tests. */
  notifyMain?: (input: Parameters<typeof askOperator>[0]) => Promise<{ requestId: string; deduplicated: boolean }>;
  /** Test seam for the gateway's own runtime identity. */
  resolveRuntimeIdentity?: typeof resolveGatewayRuntimeIdentity;
  broker?: Pick<VaultBrokerControlClient, "revoke">;
  resolveProjectId?: VaultProjectIdResolver;
  /** Test seam for the asker's workspace and the project its webhooks ask in. */
  lookupFlowWebhookWorkspace?: FlowWebhookWorkspaceLookup;
  /** Test seams for the delete action's turn checks (`oc-vault-tool.delete.ts`). */
  delete?: VaultDeleteDependencies;
};

const log = createSubsystemLogger("vault");

export function createOcVaultTool(
  context: VaultToolContext & VaultDeleteTurnFacts,
  dependencies: OcVaultDependencies = {},
) {
  if (!isVaultAgentSurfaceAllowed(context)) {
    return null;
  }

  const tool = {
    name: "oc_vault",
    label: "Secure Vault",
    description:
      "Fuzzy-search encrypted-vault metadata (any query word by default, match=all for every word; pattern is a glob over item names such as *eleven*), page through candidates, generate a new random secret as an owned item, share items inside an owned project, request operator approval for boundary changes, inspect request state, prepare compatibility bindings, read an explicitly shared secure note, or delete an item you made (or one the operator names in their own chat). Main can search metadata across projects but cannot share across them without the operator. Omit query to browse; load vault-router for help. Ordinary exec uses stable refs and owns session cleanup. Stored values and broker capabilities are never returned; generate returns its newly created value once only when reveal is requested.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "search",
            "generate",
            "request",
            "access_request",
            "access_request_status",
            "access_request_cancel",
            "share",
            "grant_revoke",
            "release",
            "read",
            "delete",
          ],
        },
        name: {
          type: "string",
          maxLength: 128,
          description:
            "generate: item name (letters, digits, dot, dash, underscore). Repeating a name rotates that item in place and keeps its ref.",
        },
        length: {
          type: "integer",
          minimum: VAULT_GENERATE_MIN_LENGTH,
          maximum: VAULT_GENERATE_MAX_LENGTH,
          description: "generate: value length in characters. Default 32.",
        },
        format: {
          type: "string",
          enum: [...VAULT_GENERATE_FORMATS],
          description: "generate: character set. Default hex.",
        },
        reveal: {
          type: "boolean",
          description:
            "generate: also return the new value once so it can be handed to the user or an external service. It enters the transcript; omit when only vault-mediated use is needed.",
        },
        title: { type: "string", maxLength: 200, description: "generate: display title." },
        description: {
          type: "string",
          maxLength: 1000,
          description: "generate: searchable item description.",
        },
        query: {
          type: "string",
          maxLength: VAULT_SEARCH_QUERY_MAX_LENGTH,
          description:
            "Approximate words from title, description, tags, aliases or provenance, matched in any case and as part of a word. Matching is fuzzy, and items matching more words come first. Omit query and pattern to browse all discoverable items.",
        },
        match: {
          type: "string",
          enum: [...VAULT_SEARCH_MATCH_MODES],
          description:
            "search: any (default) lists items matching at least one query word; all needs every word on one item.",
        },
        pattern: {
          type: "string",
          maxLength: VAULT_SEARCH_PATTERN_MAX_LENGTH,
          description:
            "search: a glob over item names (title, aliases, tags, provenance provider), whole name, any case: * is any run, ? one character, e.g. *eleven* or xai_*. Never matches stored values. Combines with query.",
        },
        kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
        tags: { type: "array", items: { type: "string" }, maxItems: 20 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: {
          type: "string",
          maxLength: 2000,
          description: "Opaque nextCursor from a previous search. Keep the same query, kind and tags.",
        },
        ref: VAULT_REF_SCHEMA,
        sessionId: {
          type: "string",
          maxLength: 200,
          description: "Compatibility recovery only. Ordinary exec closes its internal broker session automatically.",
        },
        consumer: {
          type: "string",
          maxLength: 200,
          description: "Broker consumer, for example player-one-use, flow:<id> or mcp:<server>.",
        },
        purpose: {
          type: "string",
          maxLength: 500,
          description: "Short task-specific reason for the requested use.",
        },
        policy: {
          type: "object",
          description:
            "Broker policy. Use command for player-one-vault argv replacement; HTTP requests name host, methods, pathPrefixes and injection; SSH signing names hosts and users.",
          properties: {
            protocol: { type: "string", enum: [...VAULT_USE_PROTOCOLS] },
            transport: { type: "string", enum: ["structured", "proxy"] },
            scheme: { type: "string", enum: ["http", "https"] },
            host: { type: "string" },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            methods: { type: "array", items: { type: "string" } },
            pathPrefixes: { type: "array", items: { type: "string" } },
            // Named members, not a bare object: the agent that reported #731 had
            // nothing here to read and guessed the shape, and the gateway used
            // to answer its guess with a raw TypeError.
            injection: {
              type: "object",
              required: ["type"],
              description:
                "HTTP only. How the broker attaches the credential. bearer takes an optional header; header and query take name; path takes marker; json-pointer takes pointer; basic takes an optional username.",
              properties: {
                type: { type: "string", enum: [...VAULT_HTTP_INJECTION_TYPES] },
                name: { type: "string", description: "header and query: the header or parameter name." },
                header: {
                  type: "string",
                  description: "bearer: the header to carry the token. Default Authorization.",
                },
                username: { type: "string", description: "basic: the username paired with the stored secret." },
                marker: { type: "string", description: "path: the literal the broker replaces in the request path." },
                pointer: { type: "string", description: "json-pointer: where in the JSON body the secret is written." },
              },
            },
            envAliases: { type: "array", items: { type: "string" } },
            allowPrivateNetwork: { type: "boolean" },
            allowSameOriginRedirects: { type: "boolean" },
            maxRequestBytes: { type: "integer", minimum: 1 },
            maxResponseBytes: { type: "integer", minimum: 1 },
            responseMode: { type: "string", enum: ["full", "metadata", "none"] },
            hosts: { type: "array", items: { type: "string" } },
            users: { type: "array", items: { type: "string" } },
            hostKeyFingerprints: { type: "array", items: { type: "string" } },
          },
          required: ["protocol"],
        },
        status: {
          type: "string",
          enum: ["pending", "approved", "denied", "cancelled", "expired"],
        },
        access: {
          type: "string",
          enum: ["use", "read", "owner", "block", "file"],
          description:
            "use permits player-one-vault commands, read exposes secure-note text, owner permits local sharing, block explicitly denies all item access, and file (with principalType harness only) lets a harness agent read the key from a file that stays for as long as its session lasts; the asker never gets the key.",
        },
        principalType: {
          type: "string",
          enum: ["agent", "project", "harness", "integration"],
          description:
            "Recipient. Omit for the requesting agent itself. harness is a harness agent, one whose chats run on a coding harness (claude, codex or one of the operator's own): name its agent id in principalId and give it access file; it reads the key as a file and gets nothing else. integration is a signed flow webhook in your own workspace, access_request with access use only: the operator's approval grants it.",
        },
        principalId: {
          type: "string",
          maxLength: 300,
          description:
            "The recipient agent; for a harness the harness agent's id, such as claude or codex; for an integration the flow webhook's vaultPrincipalId as flow_triggers_list shows it (flow-webhook:<workspaceId>:<flowName>:<trigger>).",
        },
        projectId: {
          type: "string",
          maxLength: 200,
          description: "Recipient project. Omit for the current project.",
        },
        grantId: { type: "string", maxLength: 200 },
        requestId: {
          type: "string",
          maxLength: 200,
          description:
            "access_request_cancel: id of a pending access request from access_request or access_request_status.",
        },
        confirm: { type: "string", maxLength: 200 },
        reason: {
          type: "string",
          maxLength: 1000,
          description:
            "access_request: why this access is needed, in a few words; the operator reads it in the approval notification. share and grant_revoke: recorded with the change.",
        },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      if (!isVaultAgentSurfaceAllowed(context)) {
        return errorResult("access_denied");
      }
      try {
        if (raw.action === "search") {
          const tags = stringArray(raw.tags);
          if (raw.tags !== undefined && !tags) {
            return errorResult("invalid_request", { reason: "tags_must_be_strings" });
          }
          const kind = text(raw.kind);
          if (kind && !VAULT_ITEM_KINDS.includes(kind as VaultItemKind)) {
            return errorResult("invalid_request", {
              reason: "unknown_kind",
              message: `kind must be one of: ${VAULT_ITEM_KINDS.join(", ")}`,
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: "discover secure items",
          });
          for (const field of ["query", "pattern", "match"] as const) {
            if (raw[field] !== undefined && typeof raw[field] !== "string") {
              // A dropped filter would browse every item instead.
              return errorResult("invalid_request", { reason: `${field}_must_be_a_string` });
            }
          }
          if (typeof raw.query === "string" && raw.query.length > VAULT_SEARCH_QUERY_MAX_LENGTH) {
            return errorResult("invalid_request", {
              reason: "query_too_long",
              message: `query is at most ${VAULT_SEARCH_QUERY_MAX_LENGTH} characters: search one name at a time.`,
            });
          }
          const match = text(raw.match) ?? "any";
          if (!(VAULT_SEARCH_MATCH_MODES as readonly string[]).includes(match)) {
            return errorResult("invalid_request", {
              reason: "unknown_match",
              message: `match must be one of: ${VAULT_SEARCH_MATCH_MODES.join(", ")}`,
            });
          }
          const pattern = text(raw.pattern);
          if (pattern && pattern.length > VAULT_SEARCH_PATTERN_MAX_LENGTH) {
            return errorResult("invalid_request", {
              reason: "pattern_too_long",
              message: `pattern is at most ${VAULT_SEARCH_PATTERN_MAX_LENGTH} characters.`,
            });
          }
          const service = await getVaultService();
          const query = text(raw.query);
          let page: VaultSearchPage;
          try {
            page = await service.searchPage(authorization, {
              query,
              match: match as VaultSearchMatchMode,
              pattern,
              kind: kind as VaultItemKind | undefined,
              tags,
              limit: typeof raw.limit === "number" ? raw.limit : undefined,
              cursor: text(raw.cursor),
            });
          } catch (error) {
            if (error instanceof Error && error.message === "Invalid vault search pattern") {
              return errorResult("invalid_request", {
                reason: "pattern_too_long",
                message: `pattern is at most ${VAULT_SEARCH_PATTERN_MAX_LENGTH} characters.`,
              });
            }
            if (error instanceof Error && error.message === "Invalid vault search cursor") {
              return errorResult("invalid_request", {
                next: {
                  action: "search",
                  omit: ["cursor"],
                  instruction: "Restart the search without a cursor.",
                },
                help: VAULT_USE_HELP,
              });
            }
            throw error;
          }
          const items = page.items.map(publicItem);
          const next = page.nextCursor
            ? {
                action: "search",
                cursor: page.nextCursor,
                instruction: "Repeat search with the same filters and this cursor.",
              }
            : items.length === 0 && (query || pattern)
              ? {
                  action: "search",
                  omit: ["query", "pattern", "cursor"],
                  instruction:
                    "Nothing matched. Try one name per search, or a pattern such as *name*. Browsing everything (omit query and pattern, filter by kind) is the last resort, for migrated names that may be generic.",
                }
              : undefined;
          return jsonResult({
            ok: true,
            mode: query ? "fuzzy" : pattern ? "pattern" : "browse",
            ...(query ? { match } : {}),
            items,
            candidateCount: items.length,
            total: page.total,
            nextCursor: page.nextCursor,
            next,
            help: VAULT_USE_HELP,
          });
        }

        if (raw.action === "generate") {
          const name = text(raw.name);
          if (!name) {
            return errorResult("invalid_request", {
              message: "generate requires name.",
              help: VAULT_USE_HELP,
            });
          }
          const kind = text(raw.kind);
          if (kind && !VAULT_ITEM_KINDS.includes(kind as VaultItemKind)) {
            return errorResult("invalid_request", {
              reason: "unknown_kind",
              message: `kind must be one of: ${VAULT_ITEM_KINDS.join(", ")}`,
            });
          }
          const tags = stringArray(raw.tags);
          if (raw.tags !== undefined && !tags) {
            return errorResult("invalid_request", { reason: "tags_must_be_strings" });
          }
          let spec: VaultGenerateSpec;
          try {
            spec = parseVaultGenerateSpec({ length: raw.length, format: raw.format });
          } catch (error) {
            if (error instanceof InvalidVaultGenerateSpecError) {
              return errorResult("invalid_request", { message: error.message });
            }
            throw error;
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: "generate a random secret value",
          });
          const agentId = authorization.agentId;
          const projectId = authorization.projectId;
          if (!agentId || !projectId) {
            return errorResult("invalid_request", {
              reason: "project_required",
              message: "generate needs an active project to own the new item.",
            });
          }
          const value = generateVaultSecretValue(spec);
          let saved: SavedUserPromptVaultCredential;
          try {
            saved = await saveAgentImportedVaultCredential({
              name,
              value,
              agentId,
              projectId,
              kind,
              defaultKind: "api-key",
              title: text(raw.title),
              description: text(raw.description),
              tags: ["agent-generated", ...(tags ?? [])],
              importedAt: Date.now(),
            });
          } catch (error) {
            if (error instanceof InvalidCredentialNameError) {
              return errorResult("invalid_request", { message: error.message });
            }
            if (error instanceof VaultCredentialKindChangeError) {
              return errorResult("invalid_request", { reason: "kind_change", message: error.message });
            }
            if (error instanceof VaultReservedTagError) {
              return errorResult("invalid_request", { reason: "reserved_tag", message: error.message });
            }
            throw error;
          }
          return jsonResult({
            ok: true,
            status: saved.rotated ? "rotated" : "created",
            name: saved.name,
            ref: saved.ref,
            commandRef: `vault:{${saved.ref.id}}`,
            length: spec.length,
            format: spec.format,
            ...(boolean(raw.reveal)
              ? {
                  value,
                  valueNote:
                    "Shown once because reveal was requested; the vault never reveals stored values later. Hand it over or configure the consumer now.",
                }
              : {}),
            help: VAULT_USE_HELP,
          });
        }

        if (raw.action === "request") {
          const ref = parseRef(raw.ref);
          const consumer = text(raw.consumer);
          const purpose = text(raw.purpose);
          const policy = parseUsePolicy(raw.policy);
          if (!ref || !consumer || !purpose || !policy) {
            return errorResult("invalid_request", {
              reason: "missing_request_fields",
              message: `request needs ${[!ref && "ref", !consumer && "consumer", !purpose && "purpose", !policy && `policy.protocol to be one of: ${VAULT_USE_PROTOCOLS.join(", ")}`].filter(Boolean).join(", ")}`,
            });
          }
          const authorization = createVaultAgentContext(context, { consumer, purpose });
          const service = await getVaultService();
          const access = await service
            .checkItemAccess(authorization, { itemId: ref.id, mode: "use" })
            .catch((error) => {
              if (error instanceof VaultAccessDeniedError) {
                return undefined;
              }
              throw error;
            });
          if (access?.allowed) {
            const requested = await service.requestUse(authorization, {
              itemId: ref.id,
              policy,
            });
            return jsonResult({
              ok: true,
              status: "already_granted",
              binding: requested.binding,
              item: publicItem(access.item),
              ...(requested.binding.principalType === "agent" ? { scope: VAULT_AGENT_BINDING_SCOPE } : {}),
              ...(requested.binding.policy.protocol === "http" && requested.binding.policy.transport === "proxy"
                ? {
                    execution: {
                      tool: "exec",
                      vaultBinding: requested.binding.id,
                      status: "vault_grant_validated",
                      instruction:
                        "Compatibility path: pass vaultBinding to exec once. Exec checks runtime isolation, opens the broker session and closes it when the process ends; do not release it manually. Prefer a stable connectionRef for catalogue-backed tools and player-one-vault refs for ordinary commands.",
                    },
                  }
                : {}),
              help: VAULT_USE_HELP,
            });
          }
          const requesterAgentId = text(context.agentId);
          if (!requesterAgentId) {
            return errorResult("access_denied");
          }
          const requested = await service.requestAccess(authorization, {
            itemId: ref.id,
            actions: ["discover", "use"],
            reason: purpose,
          });
          if (requested.status === "already-granted") {
            // The use check above refused, so the grant that stands is held by a block on the same item.
            return heldOrGranted(requested.grant, false);
          }
          const requestData = {
            requestId: requested.request.id,
            requesterAgentId,
            projectId: authorization.projectId ?? null,
            ref,
            consumer,
            purpose,
            policy,
          };
          const notification = await (dependencies.notifyOperator ?? dependencies.notifyMain ?? askOperator)({
            question: useRequestQuestion({
              context,
              requesterAgentId,
              projectId: authorization.projectId,
              item: access?.item,
              itemId: ref.id,
              purpose,
              requestId: requested.request.id,
            }),
            context: JSON.stringify(requestData),
            source: {
              kind: "agent",
              agentId: requesterAgentId,
              sessionKey: text(context.sessionKey),
            },
            urgency: "normal",
            expectReply: false,
            action: {
              kind: "open_path",
              path: vaultReviewPath(requested.request.id),
              label: "Review in Vault",
            },
            dedupeKey: ["vault-access", requested.request.id].join(":"),
          });
          return jsonResult({
            ok: true,
            status: "pending_operator_approval",
            request: requested.request,
            notificationRequestId: notification.requestId,
            deduplicated: notification.deduplicated,
            reviewPath: vaultReviewPath(requested.request.id),
            next: VAULT_REQUEST_PENDING_TEXT,
          });
        }

        if (raw.action === "access_request" || raw.action === "share") {
          const ref = parseRef(raw.ref);
          const access = requestedAccess(raw.access);
          if (!ref || !access) {
            return errorResult("invalid_request", {
              reason: !ref ? "missing_ref" : "unknown_access",
              message: !ref
                ? "pass the item's native ref"
                : "access must be one of: use, read, owner, block, file (a harness only)",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: text(raw.reason) ?? (raw.action === "share" ? "share vault access" : "request vault access"),
          });
          const principalType = (text(raw.principalType) ?? "agent") as VaultPrincipalType;
          // The one integration an agent may name is a flow's webhook, and only
          // in a request: the operator's approval is what grants it.
          const flowWebhook =
            principalType === "integration"
              ? raw.action !== "access_request" || raw.access !== "use"
                ? ({
                    ok: false,
                    reason: "flow_webhook_request_only",
                    message:
                      "A flow webhook is asked for with access_request and access use; the operator's approval grants it. Do not share it yourself.",
                  } as const)
                : await resolveFlowWebhookRecipient(
                    context,
                    text(raw.principalId),
                    dependencies.lookupFlowWebhookWorkspace,
                  )
              : undefined;
          if (flowWebhook && !flowWebhook.ok) {
            return errorResult("invalid_request", { reason: flowWebhook.reason, message: flowWebhook.message });
          }
          const requestedRawPrincipal = text(raw.principalId);
          const flowConnectionTarget =
            principalType === "agent" && requestedRawPrincipal
              ? parseFlowConnectionPrincipalId(requestedRawPrincipal)
              : null;
          if (flowConnectionTarget && (raw.action !== "access_request" || raw.access !== "use")) {
            return errorResult("invalid_request", {
              reason: "flow_connection_request_only",
              message:
                "A flow's connected-account access is asked for with access_request and access use; only a person can approve it.",
            });
          }
          if (
            principalType !== "agent" &&
            principalType !== "project" &&
            principalType !== "harness" &&
            principalType !== "integration"
          ) {
            return errorResult("invalid_request", {
              reason: "unsupported_principal_type",
              message: "principalType must be agent, project, harness or integration",
            });
          }
          // A harness reads a key from a file and an agent runs commands with it:
          // the two asks do not mix, so each says what it is for.
          if ((principalType === "harness") !== (raw.access === "file")) {
            return errorResult("invalid_request", {
              reason: "file_access_is_for_a_harness",
              message:
                "access file is for a coding harness: principalType harness, principalId the harness (claude, codex), and nothing else. A harness takes access file only.",
            });
          }
          const requestedProject = text(raw.projectId) ?? authorization.projectId;
          const projectId = flowWebhook
            ? flowWebhook.projectId
            : requestedProject
              ? resolveVaultProjectId(requestedProject, dependencies.resolveProjectId)
              : undefined;
          if (!projectId) {
            return errorResult("invalid_request", {
              reason: "recipient_project_not_found",
              message: "Choose an existing project by its exact name or ID.",
            });
          }
          // A harness has no default: it is named, since the asker is not it.
          const requestedPrincipal =
            text(raw.principalId) ??
            (principalType === "project"
              ? requestedProject
              : principalType === "harness"
                ? undefined
                : (text(context.agentId) ?? authorization.principalId));
          const principalId = flowWebhook
            ? flowWebhook.principalId
            : flowConnectionTarget
              ? requestedRawPrincipal
              : principalType === "project"
                ? requestedPrincipal
                  ? resolveVaultProjectId(requestedPrincipal, dependencies.resolveProjectId)
                  : undefined
                : principalType === "harness"
                  ? requestedPrincipal
                    ? resolveVaultHarnessId(context.config, requestedPrincipal)
                    : undefined
                  : requestedPrincipal
                    ? resolveConfiguredVaultAgentId(context.config, requestedPrincipal)
                    : undefined;
          if (!principalId) {
            const missing =
              principalType === "project"
                ? {
                    reason: "recipient_project_not_found",
                    message: "Choose an existing project by its exact name or ID.",
                  }
                : principalType === "harness"
                  ? {
                      reason: "recipient_harness_not_found",
                      message:
                        "Name the harness agent as principalId, by its agent id, such as claude, codex or one of the operator's own harness agents. Its harness must be one the operator allows.",
                    }
                  : {
                      reason: "recipient_agent_not_found",
                      message: "Choose an existing agent by its exact name or ID.",
                    };
            return errorResult("invalid_request", missing);
          }
          if (principalType === "project" && principalId !== projectId) {
            return errorResult("invalid_request", {
              reason: "recipient_project_mismatch",
              message: "A project recipient and its project scope must identify the same project.",
            });
          }
          const service = await getVaultService();
          if (raw.action === "share") {
            try {
              const grant = await service.grantItem(authorization, {
                itemId: ref.id,
                principalType,
                principalId,
                projectId,
                effect: access.effect,
                actions: access.actions,
              });
              return jsonResult({
                ok: true,
                status: "shared",
                // A harness's file, said in words ahead of the grant's actions, as a request for one says it. The item
                // is named by its id: looking up its title would write an access check to the audit for the words alone.
                ...(principalType === "harness"
                  ? {
                      shares: harnessFileShareText({
                        harnessId: principalId,
                        projectId: grant.projectId,
                        itemId: ref.id,
                        actions: grant.actions,
                      }),
                    }
                  : {}),
                grant,
                help: VAULT_USE_HELP,
              });
            } catch (error) {
              const described = describeThrownVaultError(error);
              if (!described.denied || described.reason !== "oauth_operator_approval_required") {
                throw error;
              }
            }
          }
          // The asker's own access for the action it asks: a read request checks read, every other request use.
          const askedAction = raw.access === "read" ? "read" : "use";
          const ownAccess = await service
            .checkItemAccess(authorization, { itemId: ref.id, mode: askedAction })
            .catch((error) => {
              if (error instanceof VaultAccessDeniedError) {
                return undefined;
              }
              throw error;
            });
          const notificationItem = ownAccess?.item;
          const requested = await service.requestAccess(authorization, {
            itemId: ref.id,
            target: { principalType, principalId, projectId },
            effect: access.effect,
            // An integration is granted use and nothing else (`authorizeVaultAction`).
            // A flow connected-account grant needs discover and use.
            actions: flowWebhook ? ["use"] : flowConnectionTarget ? ["discover", "use"] : access.actions,
            reason: text(raw.reason),
          });
          if (requested.status === "already-granted") {
            // Asked for itself, an allow grant that stands while its own check for the asked action is refused is
            // held by a block.
            const forSelf =
              principalType === "agent" &&
              principalId === (text(context.agentId) ?? authorization.principalId) &&
              projectId === authorization.projectId;
            return heldOrGranted(requested.grant, !forSelf || ownAccess?.allowed === true, askedAction);
          }
          const requesterAgentId = text(context.agentId);
          if (!requesterAgentId) {
            return errorResult("access_denied");
          }
          const notification = await (dependencies.notifyOperator ?? dependencies.notifyMain ?? askOperator)({
            question: accessRequestQuestion({
              context,
              requesterAgentId,
              item: notificationItem,
              itemId: ref.id,
              target: requested.request.target,
              effect: requested.request.effect,
              actions: requested.request.actions,
              reason: requested.request.reason,
              requestId: requested.request.id,
            }),
            context: JSON.stringify({ request: requested.request, ref }),
            source: {
              kind: "agent",
              agentId: requesterAgentId,
              sessionKey: text(context.sessionKey),
            },
            urgency: "normal",
            expectReply: false,
            action: {
              kind: "open_path",
              path: vaultReviewPath(requested.request.id),
              label: "Review in Vault",
            },
            dedupeKey: `vault-access:${requested.request.id}`,
          });
          const target = requested.request.target;
          return jsonResult({
            ok: true,
            status: "pending_operator_approval",
            // A harness's file, said in words ahead of the request's actions, which alone read as access for the asker.
            ...(target.principalType === "harness" && target.principalId
              ? {
                  asks: harnessFileRequestText({
                    harnessId: target.principalId,
                    projectId: target.projectId,
                    item: notificationItem,
                    itemId: ref.id,
                    actions: requested.request.actions,
                  }),
                }
              : {}),
            request: requested.request,
            notificationRequestId: notification.requestId,
            deduplicated: notification.deduplicated,
            reviewPath: vaultReviewPath(requested.request.id),
            next: VAULT_REQUEST_PENDING_TEXT,
            help: VAULT_USE_HELP,
          });
        }

        if (raw.action === "grant_revoke") {
          const grantId = text(raw.grantId);
          // Reported live: an agent called this with ref/principalId and got a
          // bare invalid_request, so it could not tell that the wrong argument
          // shape was the problem rather than the vault being unavailable.
          if (!grantId) {
            return errorResult("invalid_request", {
              reason: "missing_grant_id",
              message:
                "grant_revoke takes the grantId of an existing grant, not a ref or principal; list the item's grants first to find it",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: text(raw.reason) ?? "revoke vault access",
          });
          const service = await getVaultService();
          await service.revokeGrant(authorization, grantId);
          return jsonResult({ ok: true, revoked: grantId });
        }

        if (raw.action === "release") {
          const sessionId = text(raw.sessionId);
          const agentId = text(context.agentId);
          const workspaceRoot = text(context.workspaceDir);
          if (!sessionId || !agentId || !workspaceRoot) {
            return errorResult("invalid_request", {
              reason: !sessionId ? "missing_session_id" : "runtime_context_unavailable",
            });
          }
          // Sessions are registered for the gateway's own uid, so that is the
          // identity a release must carry.
          const identity = (dependencies.resolveRuntimeIdentity ?? resolveGatewayRuntimeIdentity)();
          if (!identity) {
            return errorResult("vault_unavailable", {
              reason: "runtime_identity_unavailable",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "player-one-vault",
            purpose: "release broker session",
            runtimeIdentity: identity.runtimeIdentity,
          });
          const service = await getVaultService();
          const released = service.releaseUseSession(authorization, sessionId);
          const brokerRevoked = await (dependencies.broker ?? getVaultBrokerControl())
            .revoke("session", sessionId)
            .then(() => true)
            .catch(() => false);
          return jsonResult({ ok: true, released, brokerRevoked, sessionId });
        }

        if (raw.action === "delete") {
          return await deleteVaultItem(raw, context, dependencies.delete);
        }

        if (raw.action === "access_request_status") {
          const ref = raw.ref === undefined ? undefined : parseRef(raw.ref);
          if (raw.ref !== undefined && !ref) {
            return errorResult("invalid_request", {
              reason: "invalid_ref",
              message: 'ref must be a native Vault reference ({ source: "vault", provider: "player-one", id })',
            });
          }
          const status = text(raw.status) as VaultAccessRequestStatus | undefined;
          const service = await getVaultService();
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: "inspect vault access requests",
          });
          const requests = (await service.listOwnAccessRequests(authorization, { status, itemId: ref?.id })).map(
            (request) => ({ ...request, ref: vaultRef(request.itemId) }),
          );
          return jsonResult({ ok: true, ...(ref ? { ref } : {}), requests, help: VAULT_USE_HELP });
        }

        if (raw.action === "access_request_cancel") {
          const requestId = text(raw.requestId);
          if (!requestId) {
            return errorResult("invalid_request", {
              reason: "missing_request_id",
              message: "access_request_cancel takes the requestId of a pending access request you raised",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: text(raw.reason) ?? "cancel vault access request",
          });
          const service = await getVaultService();
          const request = await service.cancelAccessRequest(authorization, requestId, {
            reason: text(raw.reason),
          });
          await closeVaultInboxEntry({
            kind: "access",
            requestId: request.id,
            status: request.status,
          }).catch(() => undefined);
          if (request.status !== "cancelled") {
            return errorResult("invalid_request", {
              reason: "request_not_pending",
              status: request.status,
              request,
              message: `This access request is already ${request.status} and cannot be cancelled.`,
            });
          }
          return jsonResult({ ok: true, status: "cancelled", request });
        }

        if (raw.action !== "read") {
          return errorResult("invalid_request", {
            reason: "unknown_action",
            message: `unrecognised action ${JSON.stringify(raw.action)}`,
          });
        }
        const ref = parseRef(raw.ref);
        if (!ref) {
          return errorResult("invalid_request", { reason: "missing_ref" });
        }
        const authorization = createVaultAgentContext(context, {
          consumer: "oc_vault",
          purpose: text(raw.purpose) ?? "read an explicitly shared secure note",
        });
        const service = await getVaultService();
        const result = await service.getItem(authorization, { itemId: ref.id, mode: "read" });
        if (result.mode !== "read") {
          return errorResult("access_denied");
        }
        return {
          content: [{ type: "text" as const, text: result.value.toString("utf8") }],
          details: createSensitiveToolResultDetails({
            sensitive: true,
            persistedPlaceholder: result.persistedPlaceholder,
            ref,
          }),
        };
      } catch (error) {
        const described = describeThrownVaultError(error);
        if (described.denied) {
          return errorResult("access_denied", {
            // The reason the service recorded, not just that it said no.
            ...(described.reason ? { reason: described.reason } : {}),
            ...(described.detail ? { detail: described.detail } : {}),
            ...(raw.action === "request" || raw.action === "access_request" || raw.action === "share"
              ? {
                  canRequest: true,
                  next: "Ask Main to search all Vault metadata if the item is outside this project, then submit access_request with its ref. Operator-controlled or cross-project changes are reviewed in the Vault UI.",
                  help: VAULT_USE_HELP,
                }
              : raw.action === "grant_revoke" && described.reason === "operator_controlled"
                ? {
                    next: "You can revoke your own allow grant directly; revoking another recipient's grant requires the operator in the Vault UI.",
                    help: VAULT_USE_HELP,
                  }
                : {}),
          });
        }
        return errorResult(
          raw.action === "request" || raw.action === "access_request" ? "invalid_request" : "vault_unavailable",
          {
            ...(described.errorName ? { errorName: described.errorName } : {}),
            ...(described.message ? { message: described.message } : {}),
            help: VAULT_USE_HELP,
          },
        );
      }
    },
  };
  return context.harness ? harnessVaultForm(tool, context, context.harness) : tool;
}

/**
 * An access request that found its grant already standing. An allow grant for the asked action (use, or read) that
 * stands while the asker's own check for that action is refused is held by a block (a deny grant) on the same item,
 * which wins: saying "already_granted" there sent agents round a retry loop. The answer says it is held, and for a use
 * how to ask for the key to be lent. Who may use or read it is unchanged: this is the answer's wording only.
 */
function heldOrGranted(grant: VaultGrant, allowed: boolean, action: "use" | "read" = "use") {
  if (!allowed && grant.effect === "allow" && grant.actions.includes(action)) {
    return action === "read"
      ? jsonResult({ ok: false, status: "read_held", grant, message: VAULT_READ_HELD_MESSAGE, help: VAULT_USE_HELP })
      : jsonResult({ ok: false, status: "use_held", grant, message: VAULT_USE_HELD_MESSAGE, help: VAULT_USE_HELP });
  }
  return jsonResult({ ok: true, status: "already_granted", grant });
}

/** A harness's own form of the tool (`oc-vault-tool.harness.ts`): search as itself, use as a file, nothing else. */
function harnessVaultForm<
  T extends {
    parameters: { properties: Record<string, unknown> };
    execute: (id: string, raw: Record<string, unknown>) => Promise<unknown>;
  },
>(tool: T, context: VaultToolContext, harness: NonNullable<VaultToolContext["harness"]>) {
  return {
    ...tool,
    description: harnessVaultDescription(),
    parameters: harnessVaultParameters(tool.parameters),
    async execute(id: string, raw: Record<string, unknown>) {
      const answer = await answerHarnessVaultAction(raw, { ...context, harness }).catch((error: unknown) => {
        // The writer's own sentence names no value; the harness is told only that it failed.
        log.warn(
          `evt=harness_vault_request_failed session=${String(context.sessionKey)} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
        );
        return errorResult("vault_unavailable", { message: "The key file could not be written; try again." });
      });
      return answer ?? (await tool.execute(id, raw));
    },
  };
}
