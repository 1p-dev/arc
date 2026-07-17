import type { VaultProtectionTier } from "./key-provider.js";

export const VAULT_ITEM_KINDS = [
  "secret-text",
  "secure-note",
  "api-key",
  "private-key",
  "certificate",
  "password",
  "oauth-bundle",
  "credential-bundle",
] as const;

export type VaultItemKind = (typeof VAULT_ITEM_KINDS)[number];
export type VaultItemStatus = "active" | "disabled" | "deleted";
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

export interface VaultItemProvenance {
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
}

export interface VaultItemMetadata {
  kind: VaultItemKind;
  title: string;
  description?: string;
  tags: string[];
  aliases: string[];
  provenance?: VaultItemProvenance;
}

export interface VaultStoredItem {
  id: string;
  projectId?: string;
  status: VaultItemStatus;
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  metadata: VaultItemMetadata;
}

export interface VaultAuthorizationContext {
  principalType: "operator" | "agent" | "integration";
  principalId: string;
  agentId?: string;
  projectId?: string;
  sessionKey?: string;
  consumer: string;
  purpose: string;
  operator?: boolean;
  mainAgent?: boolean;
  sandboxed?: boolean;
  passthrough?: boolean;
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
  principalType: VaultAuthorizationContext["principalType"];
  principalId: string;
  consumer: string;
  outcome: "allowed" | "denied" | "error";
  detailCode?: string;
}

export type VaultStoreStatus =
  | {
      state: "unlocked";
      itemCount: number;
      protection: VaultProtectionTier;
      activeKeyId: string;
    }
  | {
      state: "locked";
      itemCount: number;
      reason: "key_provider_unavailable" | "key_unwrap_failed" | "integrity_failure";
    };
