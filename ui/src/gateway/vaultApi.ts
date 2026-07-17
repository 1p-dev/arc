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
export type VaultPrincipalType =
  | "operator"
  | "main-agent"
  | "agent"
  | "project"
  | "trusted-agents"
  | "integration";

export interface VaultRef {
  source: "vault";
  provider: "easy";
  id: string;
}

export interface VaultItemMetadata {
  kind: VaultItemKind;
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
  status: "active" | "disabled" | "deleted";
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  metadata: VaultItemMetadata;
}

export interface VaultItemsRequest {
  query?: string;
  kind?: VaultItemKind;
  cursor?: string;
  limit?: number;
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
  actions: VaultAction[];
  createdAt: number;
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
  providerEnvironment?: unknown;
  openClawConfig?: unknown;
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

export function createVaultApi(gateway: GatewayClient, options: { projectId?: string } = {}) {
  async function post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const baseUrl = gateway.httpBaseUrl;
    const token = gateway.token; // secret-scan-ok
    if (!baseUrl || !token) throw new Error("Reconnect to the gateway to manage the vault.");
    const response = await fetch(`${baseUrl}/__jobs__/vault/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null) as unknown;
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

  async function storeTemporaryMaterial(value: string): Promise<string> {
    const result = await post<{ token: string }>("store", { value, ttl: 3600 });
    if (!result.token?.startsWith("vault:")) throw new Error("The gateway did not return a temporary vault token.");
    return result.token;
  }

  return {
    status: async () => (await manage<{ ok: true; status: VaultRuntimeStatus }>({ action: "status" })).status,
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
      });
      return {
        items: result.items,
        total: result.total ?? result.items.length,
        nextCursor: result.nextCursor,
      };
    },
    item: async (ref: VaultRef) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: "item", ref })).item,
    create: async (metadata: VaultItemMetadata, value: string, expiresAt?: number) => {
      const materialToken = await storeTemporaryMaterial(value);
      return manage<{ ok: true; item: VaultItem; temporaryTokenRetained: true }>({
        action: "create",
        metadata,
        materialToken,
        ...(expiresAt ? { expiresAt } : {}),
      });
    },
    replace: async (ref: VaultRef, metadata: VaultItemMetadata, value: string, expiresAt?: number) => {
      const materialToken = await storeTemporaryMaterial(value);
      return manage<{ ok: true; item: VaultItem; temporaryTokenRetained: true }>({
        action: "replace",
        ref,
        metadata,
        materialToken,
        ...(expiresAt ? { expiresAt } : {}),
      });
    },
    update: async (ref: VaultRef, metadata: VaultItemMetadata) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: "update", ref, metadata })).item,
    setEnabled: async (ref: VaultRef, enabled: boolean) =>
      (await manage<{ ok: true; item: VaultItem }>({ action: enabled ? "enable" : "disable", ref })).item,
    delete: async (ref: VaultRef) =>
      manage<{ ok: true; deleted: VaultRef }>({ action: "delete", ref, confirm: `delete:${ref.id}` }),
    grants: async (ref: VaultRef) =>
      (await manage<{ ok: true; grants: VaultGrant[] }>({ action: "grants", ref })).grants,
    grant: async (
      ref: VaultRef,
      principalType: VaultPrincipalType,
      actions: VaultAction[],
      principalId?: string,
    ) =>
      manage<{ ok: true; grant: VaultGrant }>({
        action: "grant",
        ref,
        principalType,
        actions,
        ...(principalId ? { principalId } : {}),
      }),
    revoke: async (grantId: string) =>
      manage<{ ok: true; revoked: string }>({ action: "revoke", grantId }),
    audit: async (limit = 100) =>
      (await manage<{ ok: true; records: VaultAuditRecord[] }>({ action: "audit", limit })).records,
    migrationStatus: async () =>
      (await manage<{ ok: true; migration: VaultMigrationStatus }>({ action: "migration_status" })).migration,
    migrationImport: async () =>
      (await manage<{ ok: true; migration: VaultMigrationStatus }>({
        action: "migration_import",
        confirm: "import-legacy-credentials",
      })).migration,
    migrationCutover: async () =>
      (await manage<{ ok: true; migration: VaultMigrationStatus }>({
        action: "migration_cutover",
        confirm: "cutover-legacy-credentials",
      })).migration,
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
