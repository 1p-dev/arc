import { askOperator } from "../../channels/operator/registry.js";
import { truncateForModel } from "../../infra/truncate-for-model.js";
import { getProject } from "../../projects/store.js";
import { ensureAgentRuntimePrincipal } from "../../runtime-principals/provision.js";
import { secureAgentRuntimePrincipalId } from "../../runtime-principals/identity.js";
import {
  createVaultAgentContext,
  isVaultAgentSurfaceAllowed,
  resolveConfiguredVaultAgentId,
  resolveVaultProjectId,
  type VaultProjectIdResolver,
  type VaultToolContext,
} from "../../vault/access.js";
import { getVaultBrokerControl, type VaultBrokerControlClient } from "../../vault/broker-control.js";
import {
  InvalidVaultGenerateSpecError,
  VAULT_GENERATE_FORMATS,
  VAULT_GENERATE_MAX_LENGTH,
  VAULT_GENERATE_MIN_LENGTH,
  generateVaultSecretValue,
  parseVaultGenerateSpec,
  type VaultGenerateSpec,
} from "../../vault/generate.js";
import { getVaultService } from "../../vault/runtime.js";
import {
  VaultAccessDeniedError,
  type VaultSearchPage,
  type VaultSearchResult,
} from "../../vault/service.js";
import {
  VAULT_ITEM_KINDS,
  type VaultAccessRequestStatus,
  type VaultAction,
  type VaultHttpInjection,
  type VaultItemKind,
  type VaultPrincipalType,
  type VaultRef,
  type VaultUsePolicy,
} from "../../vault/types.js";
import { InvalidCredentialNameError } from "../../vault/user-prompt-credentials.js";
import {
  saveAgentImportedVaultCredential,
  type SavedUserPromptVaultCredential,
} from "../../vault/user-prompt-vault.js";
import { getAgentProfile } from "../registry/profiles.js";
import { createSensitiveToolResultDetails } from "../sensitive-tool-result.js";

const VAULT_USE_HELP = {
  skill: "vault-router",
  instruction:
    "Load vault-router for candidate selection, easy-vault command use, permission and migration guidance.",
} as const;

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

function vaultRef(id: string): VaultRef {
  return { source: "vault", provider: "easy", id };
}

function publicItem(item: VaultSearchResult) {
  const { id, ...metadata } = item;
  return { ref: vaultRef(id), commandRef: `vault:{${id}}`, ...metadata };
}

function parseRef(value: unknown): VaultRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.source !== "vault" ||
    candidate.provider !== "easy" ||
    typeof candidate.id !== "string" ||
    !candidate.id.trim()
  ) {
    return undefined;
  }
  return vaultRef(candidate.id.trim());
}

function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value.map((entry) => entry.trim()).filter(Boolean);
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function boolean(value: unknown): boolean {
  return value === true;
}

function requestedAccess(value: unknown):
  | {
      effect: "allow" | "deny";
      actions: VaultAction[];
    }
  | undefined {
  if (value === "use") return { effect: "allow", actions: ["discover", "use"] };
  if (value === "read") return { effect: "allow", actions: ["discover", "read"] };
  if (value === "owner") {
    return {
      effect: "allow",
      actions: ["discover", "use", "manage", "share", "delete"],
    };
  }
  if (value === "block") {
    return {
      effect: "deny",
      actions: ["discover", "use", "read", "manage", "share", "delete"],
    };
  }
  return undefined;
}

function vaultReviewPath(requestId: string): string {
  return `/manage/vault?request=${encodeURIComponent(requestId)}`;
}

/**
 * What to do after a request goes pending.
 *
 * The gateway now puts a `vault-approval` card in the requesting chat and
 * resumes that chat when the operator decides, so ending the turn is correct
 * and polling is not. The last sentence is the honest limit of the mechanism:
 * a deduplicated repeat points the callback at the latest chat to ask, so an
 * agent that asked from two chats is told how to resolve that itself rather
 * than the platform growing an outbox to hide it.
 *
 * It deliberately never says WHERE on screen the request is. An agent told
 * "a card appears" wrote "approve the Vault request shown above" when the card
 * was below it -- and it is always below at that moment, because the entry is
 * appended after the agent's own reply. The same text also reaches Telegram,
 * Slack and Discord, where there is no card at all. Describe what exists, not
 * where it sits.
 */
const VAULT_PENDING_NEXT =
  "Approval is pending. End this turn cleanly. The request is waiting for the operator in Easy, in this chat and in their notifications. Do not describe where it appears on screen: you cannot see their screen, the layout differs by channel, and the request is not rendered at all outside Easy. Easy resumes this chat when it is approved or denied, so do not poll access_request_status, do not submit the request again, and do not ask the person to repeat the task. The callback reaches the chat that asked most recently: if you requested this same item from another chat, that chat is not resumed and can check access_request_status for the outcome.";

/**
 * What an agent-sealed binding cannot do (#607).
 *
 * `oc_vault request` mints a binding for the CALLING AGENT, and a flow artifact
 * runs under its own sealed credential identity rather than the chat's agent,
 * so the flow can never open it. Nothing said so: the tool returned a binding
 * that looked usable, the flow refused it, and the reason took a transcript
 * read to find. The operator's decision was to state the limitation rather than
 * add a flow-usable mint target, so the constraint is named at the moment the
 * binding is handed over.
 */
const VAULT_AGENT_BINDING_SCOPE =
  "This binding is sealed to this agent for its own tool use. A flow artifact cannot open it, because a flow binds through its own sealed credential identity rather than this chat's agent; give the flow its own credential binding instead of passing this one.";

function vaultReviewUrl(requestId: string): string {
  const path = vaultReviewPath(requestId);
  const origin = process.env.OPENCLAW_GATEWAY_URL?.trim();
  if (!origin) return path;
  try {
    return new URL(path, origin).toString();
  } catch {
    return path;
  }
}

function compactDisplayText(value: string | undefined, fallback: string, maxLength = 120): string {
  const normalized = value?.replace(/\s+/gu, " ").trim();
  return normalized ? normalized.slice(0, maxLength) : fallback;
}

function quotedDisplayText(value: string | undefined, fallback: string): string {
  const normalized = compactDisplayText(value, fallback).replace(/[“”]/gu, '"');
  return `“${normalized}”`;
}

function agentDisplayName(context: VaultToolContext, agentId: string): string {
  const configured = context.config?.agents?.list?.find((entry) => entry.id === agentId)?.name;
  return compactDisplayText(configured ?? getAgentProfile(agentId)?.name, agentId);
}

function projectDisplayName(
  projectId: string | undefined,
  currentProjectId: string | undefined,
): string {
  if (!projectId || projectId === currentProjectId) return "the current project";
  const projectName = getProject(projectId)?.name;
  return projectName
    ? quotedDisplayText(projectName, projectId)
    : `project ${compactDisplayText(projectId, "unknown")}`;
}

function itemDisplayName(item: VaultSearchResult | undefined, itemId: string): string {
  return quotedDisplayText(item?.title, `Vault item ${itemId.slice(0, 8)}`);
}

function reasonSuffix(reason: string | undefined): string {
  const normalized = compactDisplayText(reason, "", 160).replace(/[.!?]+$/gu, "");
  return normalized ? ` for ${normalized}` : "";
}

function operatorReviewCallToAction(requestId: string): string {
  return `Please approve or deny this request in Easy: ${vaultReviewUrl(requestId)}`;
}

function useRequestQuestion(input: {
  context: VaultToolContext;
  requesterAgentId: string;
  projectId?: string;
  item?: VaultSearchResult;
  itemId: string;
  purpose?: string;
  requestId: string;
}): string {
  const requester = agentDisplayName(input.context, input.requesterAgentId);
  const project = projectDisplayName(input.projectId, input.projectId);
  const item = itemDisplayName(input.item, input.itemId);
  return `${requester} is asking to use ${item} in ${project}${reasonSuffix(input.purpose)}. ${operatorReviewCallToAction(input.requestId)}`;
}

function accessRequestQuestion(input: {
  context: VaultToolContext;
  requesterAgentId: string;
  currentProjectId?: string;
  item?: VaultSearchResult;
  itemId: string;
  target: { principalType: VaultPrincipalType; principalId?: string; projectId?: string };
  effect: "allow" | "deny";
  actions: VaultAction[];
  reason?: string;
  requestId: string;
}): string {
  const requester = agentDisplayName(input.context, input.requesterAgentId);
  const project = projectDisplayName(input.target.projectId, input.currentProjectId);
  const target =
    input.target.principalType === "project"
      ? `everyone in ${project}`
      : `${agentDisplayName(input.context, input.target.principalId ?? "an agent")} in ${project}`;
  const item = itemDisplayName(input.item, input.itemId);
  let request: string;
  if (input.effect === "deny") {
    request = `block ${target} from ${item}`;
  } else if (input.actions.includes("manage") || input.actions.includes("share")) {
    request = `give ${target} owner access to ${item}`;
  } else if (input.actions.includes("read")) {
    request = `let ${target} read ${item}`;
  } else {
    request = `let ${target} use ${item}`;
  }
  return `${requester} is asking to ${request}${reasonSuffix(input.reason)}. ${operatorReviewCallToAction(input.requestId)}`;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function parseUsePolicy(value: unknown): VaultUsePolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const policy = value as Record<string, unknown>;
  if (policy.protocol === "command") return { protocol: "command" };
  if (policy.protocol === "http") {
    const host = text(policy.host);
    const methods = stringArray(policy.methods);
    const pathPrefixes = stringArray(policy.pathPrefixes);
    const injection = policy.injection;
    if (
      !host ||
      !methods?.length ||
      !pathPrefixes?.length ||
      !injection ||
      typeof injection !== "object" ||
      Array.isArray(injection)
    ) {
      return undefined;
    }
    const scheme = policy.scheme === "http" ? "http" : "https";
    return {
      protocol: "http",
      transport: policy.transport === "proxy" ? "proxy" : "structured",
      scheme,
      host,
      port: positiveInteger(policy.port, scheme === "https" ? 443 : 80),
      methods,
      pathPrefixes,
      injection: injection as VaultHttpInjection,
      envAliases: stringArray(policy.envAliases) ?? [],
      allowPrivateNetwork: boolean(policy.allowPrivateNetwork),
      allowSameOriginRedirects: boolean(policy.allowSameOriginRedirects),
      maxRequestBytes: positiveInteger(policy.maxRequestBytes, 1024 * 1024),
      maxResponseBytes: positiveInteger(policy.maxResponseBytes, 4 * 1024 * 1024),
      responseMode:
        policy.responseMode === "metadata" || policy.responseMode === "none"
          ? policy.responseMode
          : "full",
    };
  }
  if (policy.protocol === "ssh-sign") {
    const hosts = stringArray(policy.hosts);
    const users = stringArray(policy.users);
    if (!hosts?.length || !users?.length) return undefined;
    return {
      protocol: "ssh-sign",
      hosts,
      users,
      hostKeyFingerprints: stringArray(policy.hostKeyFingerprints) ?? [],
    };
  }
  return undefined;
}

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

/** Bound anything that reaches an agent-visible error result. */
function boundedErrorText(value: string): string {
  const flat = value.replace(/\s+/gu, " ").trim();
  return truncateForModel(flat, 299, { what: "error", when: 300 });
}

/**
 * What actually went wrong, in a form the agent can act on (#608, one layer up).
 *
 * This tool used to throw away two diagnoses the layer below had already made.
 * A denial arrived as a bare `access_denied` even though `VaultAccessDeniedError`
 * now carries the recorded reason, and everything else collapsed to the single
 * word `vault_unavailable` — which is what a live shakedown reported for a
 * failing self-grant, leaving nobody able to say whether the vault was down, the
 * request was malformed, or the item simply refused that shape of grant.
 *
 * Classification is by `name` as well as `instanceof`: the class this module
 * imports from the SDK declaration is not necessarily the one the gateway
 * constructs, so `instanceof` alone can silently misfile a real denial as an
 * unavailable vault.
 *
 * Bounded on purpose: name, reason and a trimmed message. Never a stack, never
 * item material — the vault's own errors carry none, and the cap stops an
 * unexpected one becoming an unbounded transcript row.
 */
function describeThrownVaultError(error: unknown): {
  denied: boolean;
  reason?: string;
  detail?: string;
  errorName?: string;
  message?: string;
} {
  const candidate = error as
    | { name?: unknown; reason?: unknown; detail?: unknown; message?: unknown }
    | null
    | undefined;
  const name = typeof candidate?.name === "string" ? candidate.name : undefined;
  const denied = error instanceof VaultAccessDeniedError || name === "VaultAccessDeniedError";
  const reason = typeof candidate?.reason === "string" && candidate.reason.trim() ? candidate.reason : undefined;
  const detail = typeof candidate?.detail === "string" && candidate.detail.trim() ? candidate.detail : undefined;
  const message = typeof candidate?.message === "string" && candidate.message.trim() ? candidate.message : undefined;
  return {
    denied,
    ...(reason ? { reason } : {}),
    ...(detail ? { detail: boundedErrorText(detail) } : {}),
    ...(name ? { errorName: name } : {}),
    ...(message ? { message: boundedErrorText(message) } : {}),
  };
}

function errorResult(
  error: "invalid_request" | "access_denied" | "vault_unavailable",
  details: Record<string, unknown> = {},
) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error, ...details }) }],
    isError: true,
  };
}

type OcVaultDependencies = {
  notifyOperator?: (
    input: Parameters<typeof askOperator>[0],
  ) => Promise<{ requestId: string; deduplicated: boolean }>;
  /** Compatibility injection name retained for older focused tests. */
  notifyMain?: (
    input: Parameters<typeof askOperator>[0],
  ) => Promise<{ requestId: string; deduplicated: boolean }>;
  ensureRuntimePrincipal?: typeof ensureAgentRuntimePrincipal;
  broker?: Pick<VaultBrokerControlClient, "revoke">;
  resolveProjectId?: VaultProjectIdResolver;
};

export function createOcVaultTool(
  context: VaultToolContext,
  dependencies: OcVaultDependencies = {},
) {
  if (!isVaultAgentSurfaceAllowed(context)) return null;

  return {
    name: "oc_vault",
    label: "Secure Vault",
    description:
      "Fuzzy-search encrypted-vault metadata, page through candidates, generate a new random secret as an owned item, share items inside an owned project, request operator approval for boundary changes, inspect request state, prepare compatibility bindings, or read an explicitly shared secure note. Main can search metadata across projects but cannot share across them without the operator. Omit query to browse; load vault-router for help. Ordinary exec uses stable refs and owns session cleanup. Stored values and broker capabilities are never returned; generate returns its newly created value once only when reveal is requested.",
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
            "share",
            "grant_revoke",
            "release",
            "read",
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
          description:
            "Approximate words from title, description, tags, aliases or provenance. Matching is fuzzy. Omit to browse all discoverable items.",
        },
        kind: { type: "string", enum: [...VAULT_ITEM_KINDS] },
        tags: { type: "array", items: { type: "string" }, maxItems: 20 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: {
          type: "string",
          maxLength: 2000,
          description:
            "Opaque nextCursor from a previous search. Keep the same query, kind and tags.",
        },
        ref: VAULT_REF_SCHEMA,
        sessionId: {
          type: "string",
          maxLength: 200,
          description:
            "Compatibility recovery only. Ordinary exec closes its internal broker session automatically.",
        },
        consumer: {
          type: "string",
          maxLength: 200,
          description: "Broker consumer, for example easy-use, flow:<id> or mcp:<server>.",
        },
        purpose: {
          type: "string",
          maxLength: 500,
          description: "Short task-specific reason for the requested use.",
        },
        policy: {
          type: "object",
          description:
            "Broker policy. Use command for easy-vault argv replacement; HTTP requests name host, methods, pathPrefixes and injection; SSH signing names hosts and users.",
          properties: {
            protocol: { type: "string", enum: ["command", "http", "ssh-sign"] },
            transport: { type: "string", enum: ["structured", "proxy"] },
            scheme: { type: "string", enum: ["http", "https"] },
            host: { type: "string" },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            methods: { type: "array", items: { type: "string" } },
            pathPrefixes: { type: "array", items: { type: "string" } },
            injection: { type: "object" },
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
          enum: ["use", "read", "owner", "block"],
          description:
            "use permits easy-vault commands, read exposes secure-note text, owner permits local sharing, and block explicitly denies all item access.",
        },
        principalType: {
          type: "string",
          enum: ["agent", "project"],
          description: "Recipient. Omit for the requesting agent itself.",
        },
        principalId: { type: "string", maxLength: 200 },
        projectId: {
          type: "string",
          maxLength: 200,
          description: "Recipient project. Omit for the current project.",
        },
        grantId: { type: "string", maxLength: 200 },
        reason: { type: "string", maxLength: 1000 },
      },
    } as const,
    async execute(_id: string, raw: Record<string, unknown>) {
      if (!isVaultAgentSurfaceAllowed(context)) return errorResult("access_denied");
      try {
        if (raw.action === "search") {
          const tags = stringArray(raw.tags);
          if (raw.tags !== undefined && !tags)
            return errorResult("invalid_request", { reason: "tags_must_be_strings" });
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
          const service = await getVaultService();
          const query = text(raw.query);
          let page: VaultSearchPage;
          try {
            page = await service.searchPage(authorization, {
              query,
              kind: kind as VaultItemKind | undefined,
              tags,
              limit: typeof raw.limit === "number" ? raw.limit : undefined,
              cursor: text(raw.cursor),
            });
          } catch (error) {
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
            : items.length === 0 && query
              ? {
                  action: "search",
                  omit: ["query", "cursor"],
                  instruction:
                    "Browse all discoverable items because migrated names and descriptions may be generic.",
                }
              : undefined;
          return jsonResult({
            ok: true,
            mode: query ? "fuzzy" : "browse",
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
          if (raw.tags !== undefined && !tags)
            return errorResult("invalid_request", { reason: "tags_must_be_strings" });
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
              kind: kind ?? "api-key",
              title: text(raw.title),
              description: text(raw.description),
              tags: ["agent-generated", ...(tags ?? [])],
              importedAt: Date.now(),
            });
          } catch (error) {
            if (error instanceof InvalidCredentialNameError) {
              return errorResult("invalid_request", { message: error.message });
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
              message: `request needs ${[!ref && "ref", !consumer && "consumer", !purpose && "purpose", !policy && "a valid policy"].filter(Boolean).join(", ")}`,
            });
          }
          const authorization = createVaultAgentContext(context, { consumer, purpose });
          const service = await getVaultService();
          const access = await service
            .checkItemAccess(authorization, { itemId: ref.id, mode: "use" })
            .catch((error) => {
              if (error instanceof VaultAccessDeniedError) return undefined;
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
              ...(requested.binding.principalType === "agent"
                ? { scope: VAULT_AGENT_BINDING_SCOPE }
                : {}),
              ...(requested.binding.policy.protocol === "http" &&
              requested.binding.policy.transport === "proxy"
                ? {
                    execution: {
                      tool: "exec",
                      vaultBinding: requested.binding.id,
                      status: "vault_grant_validated",
                      instruction:
                        "Compatibility path: pass vaultBinding to exec once. Exec checks runtime isolation, opens the broker session and closes it when the process ends; do not release it manually. Prefer a stable connectionRef for catalogue-backed tools and easy-vault refs for ordinary commands.",
                    },
                  }
                : {}),
              help: VAULT_USE_HELP,
            });
          }
          const requesterAgentId = text(context.agentId);
          if (!requesterAgentId) return errorResult("access_denied");
          const requested = await service.requestAccess(authorization, {
            itemId: ref.id,
            actions: ["discover", "use"],
            reason: purpose,
          });
          if (requested.status === "already-granted") {
            return jsonResult({ ok: true, status: "already_granted", grant: requested.grant });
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
          const notification = await (
            dependencies.notifyOperator ??
            dependencies.notifyMain ??
            askOperator
          )({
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
            next: VAULT_PENDING_NEXT,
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
                : "access must be one of: use, read, owner, block",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose:
              text(raw.reason) ??
              (raw.action === "share" ? "share vault access" : "request vault access"),
          });
          const principalType = (text(raw.principalType) ?? "agent") as VaultPrincipalType;
          if (principalType !== "agent" && principalType !== "project") {
            return errorResult("invalid_request", {
              reason: "unsupported_principal_type",
              message: "principalType must be agent or project",
            });
          }
          const requestedProject = text(raw.projectId) ?? authorization.projectId;
          const projectId = requestedProject
            ? resolveVaultProjectId(requestedProject, dependencies.resolveProjectId)
            : undefined;
          if (!projectId) {
            return errorResult("invalid_request", {
              reason: "recipient_project_not_found",
              message: "Choose an existing project by its exact name or ID.",
            });
          }
          const requestedPrincipal =
            text(raw.principalId) ??
            (principalType === "project"
              ? requestedProject
              : (text(context.agentId) ?? authorization.principalId));
          const principalId =
            principalType === "project"
              ? requestedPrincipal
                ? resolveVaultProjectId(requestedPrincipal, dependencies.resolveProjectId)
                : undefined
              : requestedPrincipal
                ? resolveConfiguredVaultAgentId(context.config, requestedPrincipal)
                : undefined;
          if (!principalId) {
            return errorResult("invalid_request", {
              reason:
                principalType === "project"
                  ? "recipient_project_not_found"
                  : "recipient_agent_not_found",
              message:
                principalType === "project"
                  ? "Choose an existing project by its exact name or ID."
                  : "Choose an existing agent by its exact name or ID.",
            });
          }
          if (principalType === "project" && principalId !== projectId) {
            return errorResult("invalid_request", {
              reason: "recipient_project_mismatch",
              message: "A project recipient and its project scope must identify the same project.",
            });
          }
          const service = await getVaultService();
          if (raw.action === "share") {
            const grant = await service.grantItem(authorization, {
              itemId: ref.id,
              principalType,
              principalId,
              projectId,
              effect: access.effect,
              actions: access.actions,
            });
            return jsonResult({ ok: true, status: "shared", grant, help: VAULT_USE_HELP });
          }
          const notificationItem = await service
            .checkItemAccess(authorization, { itemId: ref.id, mode: "use" })
            .then((result) => result.item)
            .catch((error) => {
              if (error instanceof VaultAccessDeniedError) return undefined;
              throw error;
            });
          const requested = await service.requestAccess(authorization, {
            itemId: ref.id,
            target: { principalType, principalId, projectId },
            effect: access.effect,
            actions: access.actions,
            reason: text(raw.reason),
          });
          if (requested.status === "already-granted") {
            return jsonResult({ ok: true, status: "already_granted", grant: requested.grant });
          }
          const requesterAgentId = text(context.agentId);
          if (!requesterAgentId) return errorResult("access_denied");
          const notification = await (
            dependencies.notifyOperator ??
            dependencies.notifyMain ??
            askOperator
          )({
            question: accessRequestQuestion({
              context,
              requesterAgentId,
              currentProjectId: authorization.projectId,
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
          return jsonResult({
            ok: true,
            status: "pending_operator_approval",
            request: requested.request,
            notificationRequestId: notification.requestId,
            deduplicated: notification.deduplicated,
            reviewPath: vaultReviewPath(requested.request.id),
            next: VAULT_PENDING_NEXT,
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
          const resolution = await (
            dependencies.ensureRuntimePrincipal ?? ensureAgentRuntimePrincipal
          )({
            agentId: secureAgentRuntimePrincipalId(agentId),
            workspaceRoot,
            legacyCredentialAccess: false,
          });
          if (resolution.status !== "isolated") {
            return errorResult("vault_unavailable", {
              reason: "runtime_isolation_unavailable",
            });
          }
          const authorization = createVaultAgentContext(context, {
            consumer: "easy-vault",
            purpose: "release broker session",
            runtimeIdentity: resolution.principal.runtimeIdentity,
          });
          const service = await getVaultService();
          const released = service.releaseUseSession(authorization, sessionId);
          const brokerRevoked = await (dependencies.broker ?? getVaultBrokerControl())
            .revoke("session", sessionId)
            .then(() => true)
            .catch(() => false);
          return jsonResult({ ok: true, released, brokerRevoked, sessionId });
        }

        if (raw.action === "access_request_status") {
          const status = text(raw.status) as VaultAccessRequestStatus | undefined;
          const service = await getVaultService();
          const authorization = createVaultAgentContext(context, {
            consumer: "oc_vault",
            purpose: "inspect vault access requests",
          });
          const requests = await service.listOwnAccessRequests(authorization, status);
          return jsonResult({ ok: true, requests, help: VAULT_USE_HELP });
        }

        if (raw.action !== "read") {
          return errorResult("invalid_request", {
            reason: "unknown_action",
            message: `unrecognised action ${JSON.stringify(raw.action)}`,
          });
        }
        const ref = parseRef(raw.ref);
        if (!ref) return errorResult("invalid_request", { reason: "missing_ref" });
        const authorization = createVaultAgentContext(context, {
          consumer: "oc_vault",
          purpose: text(raw.purpose) ?? "read an explicitly shared secure note",
        });
        const service = await getVaultService();
        const result = await service.getItem(authorization, { itemId: ref.id, mode: "read" });
        if (result.mode !== "read") return errorResult("access_denied");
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
              : {}),
          });
        }
        return errorResult(
          raw.action === "request" || raw.action === "access_request"
            ? "invalid_request"
            : "vault_unavailable",
          {
            ...(described.errorName ? { errorName: described.errorName } : {}),
            ...(described.message ? { message: described.message } : {}),
            help: VAULT_USE_HELP,
          },
        );
      }
    },
  };
}
