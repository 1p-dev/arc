import type { GatewayClient } from "./client";

export const VAULT_ITEM_KINDS = [
  "api-key",
  "password",
  "private-key",
  "certificate",
  "oauth-bundle",
  "credential-bundle",
  "secure-note",
  "secret-text",
] as const;

export type VaultItemKind = (typeof VAULT_ITEM_KINDS)[number];
export type VaultAction = "discover" | "use" | "read" | "manage" | "share" | "delete";
export type VaultAccessMode = "owner-managed" | "operator-managed";
export type VaultPrincipalType =
  | "operator"
  | "main-agent"
  | "agent"
  | "project"
  | "trusted-agents"
  | "integration"
  | "harness";

export interface VaultActorRef {
  principalType: VaultPrincipalType;
  principalId?: string;
  projectId?: string;
}

export interface VaultRef {
  source: "vault";
  provider: "player-one";
  id: string;
}

export interface VaultItemMetadata {
  kind: VaultItemKind;
  exposure?: "secure-only" | "legacy-exposed";
  title: string;
  description?: string;
  tags: string[];
  aliases: string[];
  provenance?: {
    sourceType: string;
    sourceId?: string;
    sourceName?: string;
    provider?: string;
    accountHint?: string;
    consumers?: string[];
    precedence?: number;
    importedAt?: number;
    conflictGroupId?: string;
    duplicateOf?: string;
  };
}

export interface VaultItem {
  ref: VaultRef;
  projectId?: string;
  accessMode: VaultAccessMode;
  creator: VaultActorRef;
  status: "active" | "disabled" | "deleted";
  currentVersion: number;
  policyEpoch: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  metadata: VaultItemMetadata;
}

export interface VaultItemReference {
  referenceId: string;
  kind: "native-ref" | "use-binding" | "integration-link";
  source: string;
  location: string;
  consumer?: string;
  purpose?: string;
  projectId?: string;
}

export interface VaultItemsRequest {
  query?: string;
  kind?: VaultItemKind;
  cursor?: string;
  limit?: number;
  /** Only these items, at most 100: the names of ids seen elsewhere. */
  ids?: readonly string[];
}

export interface VaultItemPage {
  items: VaultItem[];
  total: number;
  nextCursor?: string;
}

export interface VaultGrant {
  id: string;
  itemId: string;
  principalType: VaultPrincipalType;
  principalId?: string;
  projectId?: string;
  effect: "allow" | "deny";
  actions: VaultAction[];
  createdBy: VaultActorRef;
  createdAt: number;
  expiresAt?: number;
}

export type VaultAccessRequestStatus = "pending" | "approved" | "denied" | "cancelled" | "expired";

/**
 * A gateway capability an agent can hold a grant for. It has no item, so its
 * operator-facing name comes from the gateway beside the rows (`capabilities`)
 * rather than from an item title.
 */
export interface VaultCapability {
  id: string;
  label: string;
}

export interface VaultCapabilityGrant {
  id: string;
  capabilityId: string;
  principalType: VaultPrincipalType;
  principalId?: string;
  projectId?: string;
  effect: "allow" | "deny";
  createdBy: VaultActorRef;
  createdAt: number;
  expiresAt?: number;
}

export interface VaultCapabilityRequest {
  id: string;
  capabilityId: string;
  requester: VaultActorRef;
  target: VaultActorRef;
  effect: "allow" | "deny";
  reason?: string;
  status: VaultAccessRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: VaultActorRef;
  decisionReason?: string;
  grantId?: string;
}

export interface VaultAccessRequest {
  id: string;
  itemId: string;
  /** The item's title, on the operator's list; absent when the item is not indexed. */
  itemTitle?: string;
  /** The item's home project ID, when the item is indexed and scoped to a project. */
  itemProjectId?: string;
  /**
   * Set on a pending request to use a provider API key: approving it lets the
   * agent's own commands bill the provider account. Absent otherwise.
   */
  canBill?: true;
  /**
   * Set when the recipient is a Flowdown flow asking to use a connected
   * account. `access` comes strictly from the connected account itself.
   */
  flowConnection?: { flow: string; access: "readonly" | "readwrite" | "unknown" };
  requester: VaultActorRef;
  target: VaultActorRef;
  effect: "allow" | "deny";
  actions: VaultAction[];
  reason?: string;
  status: VaultAccessRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: VaultActorRef;
  decisionReason?: string;
  grantId?: string;
}

export interface VaultAccessEvent {
  id: string;
  itemId: string;
  type:
    | "request-created"
    | "request-approved"
    | "request-denied"
    | "grant-created"
    | "grant-revoked"
    | "access-mode-changed";
  actor: VaultActorRef;
  target?: VaultActorRef;
  effect?: "allow" | "deny";
  actions?: VaultAction[];
  requestId?: string;
  grantId?: string;
  timestamp: number;
  detail?: string;
}

export type VaultHttpInjection =
  | { type: "bearer"; header?: string }
  | { type: "header"; name: string }
  | { type: "basic"; username?: string }
  | { type: "query"; name: string }
  | { type: "path"; marker: string }
  | { type: "json-pointer"; pointer: string };

export type VaultUsePolicy =
  | {
      protocol: "command";
    }
  | {
      protocol: "http";
      transport: "structured" | "proxy";
      scheme: "http" | "https";
      host: string;
      port: number;
      methods: string[];
      pathPrefixes: string[];
      injection: VaultHttpInjection;
      envAliases: string[];
      allowPrivateNetwork: boolean;
      allowSameOriginRedirects: boolean;
      maxRequestBytes: number;
      maxResponseBytes: number;
      responseMode: "full" | "metadata" | "none";
    }
  | {
      protocol: "ssh-sign";
      hosts: string[];
      users: string[];
      hostKeyFingerprints: string[];
    };

export interface VaultUseLimits {
  maxRequests?: number;
  requestsPerMinute?: number;
  maxConcurrentRequests: number;
}

export interface VaultUseBinding {
  id: string;
  itemId: string;
  createdItemVersion: number;
  policyEpoch: number;
  revision: number;
  projectId?: string;
  principalType: VaultPrincipalType;
  principalId?: string;
  consumer: string;
  purpose: string;
  policy: VaultUsePolicy;
  limits: VaultUseLimits;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface VaultUseSession {
  id: string;
  bindingId: string;
  itemId: string;
  itemVersion: number;
  policyEpoch: number;
  bindingRevision: number;
  principalId: string;
  runtimeIdentity: string;
  agentId?: string;
  projectId?: string;
  consumer: string;
  purpose: string;
  createdAt: number;
  lastUsedAt: number;
  idleExpiresAt: number;
  expiresAt: number;
}

export interface VaultCaptureReceipt {
  id: string;
  ref: VaultRef;
  projectId?: string;
  itemVersion: number;
  capturedAt: number;
  expiresAt?: number;
}

export interface VaultAuditRecord {
  id: string;
  timestamp: number;
  itemId?: string;
  action: string;
  principalType: string;
  principalId: string;
  consumer: string;
  outcome: "allowed" | "denied" | "error";
  detailCode?: string;
}

export type VaultRuntimeStatus =
  | { state: "unlocked"; itemCount: number; protection: string; activeKeyId: string }
  | {
      state: "locked";
      itemCount: number;
      reason: "key_provider_unavailable" | "key_unwrap_failed" | "integrity_failure";
    };

export interface VaultMigrationStatus {
  installation?: {
    profile: "legacy-compatible" | "vault-native";
    source: string;
    persisted: boolean;
    valid: boolean;
  };
  providerEnvironment?: unknown;
  playerOneConfig?: unknown;
  userPrompt?: unknown;
  [key: string]: unknown;
}

type ManageResponse = {
  ok: true;
  [key: string]: unknown;
};

function messageFromPayload(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const value = payload as { message?: unknown; error?: unknown };
  if (typeof value.message === "string" && value.message) return value.message;
  if (typeof value.error === "string" && value.error) return value.error.replaceAll("_", " ");
  return fallback;
}

export type VaultCaptureIntent =
  | {
      operation: "create";
      projectId?: string;
      metadata: VaultItemMetadata;
      expiresAt?: number;
    }
  | {
      operation: "replace";
      projectId?: string;
      itemId: string;
      metadata: VaultItemMetadata;
      expiresAt?: number;
    }
  | {
      /** A form's secret field: what a connection requires a client secret to have come through. */
      operation: "user-prompt";
      projectId?: string;
      agentId?: string;
      promptId: string;
      fieldId: string;
      fieldLabel: string;
      persist: {
        name: string;
        title?: string;
        description?: string;
        kind?: string;
        tags?: string[];
        aliases?: string[];
      };
    };

export async function captureVaultMaterial(
  baseUrl: string,
  token: string,
  value: string,
  intent: VaultCaptureIntent,
): Promise<{
  receipt: VaultCaptureReceipt;
  item: VaultItem;
  persisted?: { name: string; ref: VaultRef; secretRef: VaultRef };
}> {
  const begin = await fetch(`${baseUrl}/__jobs__/vault/capture/begin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(intent),
  });
  const opened = (await begin.json().catch(() => null)) as {
    uploadPath?: unknown;
    message?: unknown;
  } | null;
  if (!begin.ok || typeof opened?.uploadPath !== "string") {
    throw new Error(messageFromPayload(opened, `Vault capture failed (${begin.status}).`));
  }

  const upload = await fetch(`${baseUrl}${opened.uploadPath}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
    },
    body: new Blob([value], { type: "application/octet-stream" }),
  });
  const result = (await upload.json().catch(() => null)) as unknown;
  if (!upload.ok) {
    throw new Error(messageFromPayload(result, `Vault capture failed (${upload.status}).`));
  }
  return result as {
    receipt: VaultCaptureReceipt;
    item: VaultItem;
    persisted?: { name: string; ref: VaultRef; secretRef: VaultRef };
  };
}

export function createVaultApi(gateway: GatewayClient, options: { projectId?: string } = {}) {
  async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const baseUrl = gateway.httpBaseUrl;
    const token = gateway.token; // secret-scan-ok
    if (!baseUrl || !token) throw new Error("Reconnect to the runtime to manage the vault.");
    const response = await fetch(`${baseUrl}/__jobs__/vault/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      throw new Error(messageFromPayload(payload, `Vault request failed (${response.status}).`));
    }
    return payload as T;
  }

  async function manage<T extends ManageResponse>(body: Record<string, unknown>): Promise<T> {
    return post<T>("admin", {
      ...body,
      ...(options.projectId ? { projectId: options.projectId } : {}),
    });
  }

  return {
    status: async () =>
      (await manage<{ ok: true; status: VaultRuntimeStatus }>({ action: "status" })).status,
    items: async (request: VaultItemsRequest = {}): Promise<VaultItemPage> => {
      const result = await manage<{
        ok: true;
        items: VaultItem[];
        total?: number;
        nextCursor?: string;
      }>({
        action: "items",
        limit: request.limit ?? 50,
        ...(request.query ? { query: request.query } : {}),
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.cursor ? { cursor: request.cursor } : {}),
        ...(request.ids ? { ids: request.ids } : {}),
      });
      return {
        items: result.items,
        total: result.total ?? result.items.length,
        nextCursor: result.nextCursor,
      };
    },
    item: async (ref: VaultRef) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: "item", ref })).item,
    references: async (ref: VaultRef) =>
      (
        await manage<{ ok: true; references: VaultItemReference[] }>({
          action: "references",
          ref,
        })
      ).references,
    create: async (metadata: VaultItemMetadata, value: string, expiresAt?: number) => {
      const baseUrl = gateway.httpBaseUrl;
      const token = gateway.token; // secret-scan-ok
      if (!baseUrl || !token) throw new Error("Reconnect to the runtime to manage the vault.");
      const captured = await captureVaultMaterial(baseUrl, token, value, {
        operation: "create",
        projectId: options.projectId,
        metadata,
        expiresAt,
      });
      return { ok: true as const, item: captured.item, receipt: captured.receipt };
    },
    replace: async (
      ref: VaultRef,
      metadata: VaultItemMetadata,
      value: string,
      expiresAt?: number,
    ) => {
      const baseUrl = gateway.httpBaseUrl;
      const token = gateway.token; // secret-scan-ok
      if (!baseUrl || !token) throw new Error("Reconnect to the runtime to manage the vault.");
      const captured = await captureVaultMaterial(baseUrl, token, value, {
        operation: "replace",
        projectId: options.projectId,
        itemId: ref.id,
        metadata,
        expiresAt,
      });
      return { ok: true as const, item: captured.item, receipt: captured.receipt };
    },
    update: async (ref: VaultRef, metadata: VaultItemMetadata) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: "update", ref, metadata })).item,
    setEnabled: async (ref: VaultRef, enabled: boolean) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: enabled ? "enable" : "disable", ref }))
        .item,
    setAccessMode: async (ref: VaultRef, accessMode: VaultAccessMode) =>
      (
        await manage<{ ok: true; item: VaultItem }>({
          action: "access_mode",
          ref,
          accessMode,
        })
      ).item,
    delete: async (ref: VaultRef, options: { force?: boolean } = {}) =>
      manage<{ ok: true; deleted: VaultRef }>({
        action: "delete",
        ref,
        ...(options.force ? { force: true } : {}),
        confirm: `${options.force ? "force-delete" : "delete"}:${ref.id}`,
      }),
    grants: async (ref: VaultRef) =>
      (await manage<{ ok: true; grants: VaultGrant[] }>({ action: "grants", ref })).grants,
    grant: async (
      ref: VaultRef,
      principalType: VaultPrincipalType,
      actions: VaultAction[],
      principalId?: string,
      options: { projectId?: string; effect?: "allow" | "deny" } = {},
    ) =>
      manage<{ ok: true; grant: VaultGrant }>({
        action: "grant",
        ref,
        principalType,
        actions,
        ...(principalId ? { principalId } : {}),
        ...(options.projectId ? { grantProjectId: options.projectId } : {}),
        ...(options.effect ? { effect: options.effect } : {}),
      }),
    revoke: async (grantId: string) =>
      manage<{ ok: true; revoked: string }>({ action: "revoke", grantId }),
    accessRequests: async (
      status?: VaultAccessRequestStatus,
      options: { allProjects?: boolean; ref?: VaultRef } = { allProjects: true },
    ) =>
      (
        await manage<{ ok: true; requests: VaultAccessRequest[] }>({
          action: "access_requests",
          allProjects: options.allProjects !== false,
          ...(options.ref ? { ref: options.ref } : {}),
          ...(status ? { status } : {}),
        })
      ).requests,
    decideAccessRequest: async (requestId: string, decision: "approve" | "deny", reason?: string) =>
      (
        await manage<{ ok: true; request: VaultAccessRequest }>({
          action: "access_request_decide",
          requestId,
          decision,
          ...(reason ? { reason } : {}),
        })
      ).request,
    capabilityGrants: async (capabilityId?: string) =>
      await manage<{ ok: true; capabilities: VaultCapability[]; grants: VaultCapabilityGrant[] }>({
        action: "capability_grants",
        ...(capabilityId ? { capabilityId } : {}),
      }),
    revokeCapabilityGrant: async (grantId: string) =>
      manage<{ ok: true; revoked: string }>({ action: "capability_grant_revoke", grantId }),
    capabilityRequests: async (status?: VaultAccessRequestStatus) =>
      await manage<{ ok: true; capabilities: VaultCapability[]; requests: VaultCapabilityRequest[] }>({
        action: "capability_requests",
        ...(status ? { status } : {}),
      }),
    decideCapabilityRequest: async (requestId: string, decision: "approve" | "deny", reason?: string) =>
      (
        await manage<{ ok: true; request: VaultCapabilityRequest }>({
          action: "capability_request_decide",
          requestId,
          decision,
          ...(reason ? { reason } : {}),
        })
      ).request,
    accessHistory: async (ref?: VaultRef, limit = 200) =>
      (
        await manage<{ ok: true; events: VaultAccessEvent[] }>({
          action: "access_history",
          ...(ref ? { ref } : {}),
          limit,
        })
      ).events,
    bindings: async (ref: VaultRef) =>
      (
        await manage<{ ok: true; bindings: VaultUseBinding[] }>({
          action: "bindings",
          ref,
        })
      ).bindings,
    revokeBinding: async (bindingId: string) =>
      (
        await manage<{ ok: true; binding: VaultUseBinding }>({
          action: "binding_revoke",
          bindingId,
        })
      ).binding,
    sessions: async () =>
      (await manage<{ ok: true; sessions: VaultUseSession[] }>({ action: "sessions" })).sessions,
    revokeSession: async (sessionId: string) =>
      manage<{
        ok: true;
        revoked: boolean;
        session?: VaultUseSession;
        brokerRevoked: boolean;
      }>({ action: "session_revoke", sessionId }),
    audit: async (limit = 100) =>
      (await manage<{ ok: true; records: VaultAuditRecord[] }>({ action: "audit", limit })).records,
    migrationStatus: async () =>
      (await manage<{ ok: true; migration: VaultMigrationStatus }>({ action: "migration_status" }))
        .migration,
    migrationImport: async () =>
      (
        await manage<{ ok: true; migration: VaultMigrationStatus }>({
          action: "migration_import",
          confirm: "import-legacy-credentials",
        })
      ).migration,
    reloadKeys: async () =>
      (await manage<{ ok: true; status: VaultRuntimeStatus }>({ action: "reload_keys" })).status,
    rewrapKeys: async () =>
      manage<{ ok: true; rewrapped: number }>({
        action: "rewrap_keys",
        confirm: "rewrap-vault-data-keys",
      }),
  };
}

export type VaultApi = ReturnType<typeof createVaultApi>;
