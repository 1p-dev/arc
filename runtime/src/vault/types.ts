import type { AccessEffect } from "../access-control/types.js";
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
export type VaultItemExposure = "secure-only" | "legacy-exposed";
export type VaultItemStatus = "active" | "disabled" | "deleted";
export type VaultAccessMode = "owner-managed" | "operator-managed";
export type VaultAction = "discover" | "use" | "read" | "manage" | "share" | "delete";
export type VaultPrincipalType =
  | "operator"
  | "main-agent"
  | "agent"
  | "project"
  | "trusted-agents"
  | "integration"
  /**
   * A coding harness (Claude Code, Codex) as a recipient in its own right: the
   * grant's id is the harness id, such as `claude`, and its project is the one
   * the harness works in. It is never an agent, so an agent an operator named
   * `claude` does not share its grants, and no agent tool can present it. Only
   * the gateway's own delivery of a harness's key files does
   * (`harness-key-files.ts`).
   */
  | "harness";

/**
 * What a grant is about. Vault's original and still commonest resource is one
 * stored item; a capability is a gateway behaviour that is not a secret and has
 * no material, but whose authority is decided by the same grants, the same
 * evaluator and the same operator approval.
 */
export type VaultResourceKind = "vault-item" | "capability";

/**
 * A gateway capability an agent may hold a grant for.
 *
 * Nobody holds one by default, Main included: there is no creator grant, no
 * project grant and no `trusted-agents` grant unless an operator writes one.
 */
export const VAULT_CAPABILITIES = ["capability:process-inspection"] as const;
export type VaultCapabilityId = (typeof VAULT_CAPABILITIES)[number];

/** Reading another process's environment, memory, maps or descriptors. */
export const PROCESS_INSPECTION_CAPABILITY: VaultCapabilityId = "capability:process-inspection";

/** The operator-facing name of each capability, for the Vault UI grant list. */
export const VAULT_CAPABILITY_LABELS: Readonly<Record<VaultCapabilityId, string>> = {
  "capability:process-inspection": "Process inspection",
};

export function isVaultCapabilityId(value: string): value is VaultCapabilityId {
  return (VAULT_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * One durable capability grant. The shape deliberately mirrors `VaultGrant`
 * minus what only an item has: there is no action set, because a capability is
 * held or not held, and no item version or policy epoch to track.
 */
export interface VaultCapabilityGrant {
  id: string;
  capabilityId: VaultCapabilityId;
  principalType: VaultPrincipalType;
  principalId?: string;
  /** Undefined means every project. Agent grants are normally project-scoped. */
  projectId?: string;
  effect: AccessEffect;
  createdBy: VaultActorRef;
  createdAt: number;
  expiresAt?: number;
}

/** Metadata-only request for an operator to grant one capability to one agent. */
export interface VaultCapabilityRequest {
  id: string;
  capabilityId: VaultCapabilityId;
  requester: VaultActorRef;
  target: VaultActorRef;
  effect: AccessEffect;
  reason?: string;
  status: VaultAccessRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: VaultActorRef;
  decisionReason?: string;
  grantId?: string;
}

export interface VaultRef {
  source: "vault";
  provider: "player-one";
  id: string;
}

export interface VaultActorRef {
  principalType: VaultPrincipalType;
  principalId?: string;
  projectId?: string;
}

export interface VaultItemProvenance {
  sourceType: string;
  sourceId?: string;
  sourceName?: string;
  sources?: VaultItemProvenanceSource[];
  provider?: string;
  accountHint?: string;
  consumers?: string[];
  precedence?: number;
  importedAt?: number;
  conflictGroupId?: string;
  duplicateOf?: string;
  /**
   * The one connection endpoint a key the gateway made for a router may go to (`router-minted`,
   * `gateway/router-panel/client-key.ts`). Written only by the gateway; changing it is the operator's alone.
   */
  boundEndpoint?: string;
}
export interface VaultItemMetadata {
  kind: VaultItemKind;
  exposure?: VaultItemExposure;
  title: string;
  description?: string;
  tags: string[];
  aliases: string[];
  provenance?: VaultItemProvenance;
}

export interface VaultStoredItem {
  id: string;
  projectId?: string;
  accessMode: VaultAccessMode;
  creator: VaultActorRef;
  status: VaultItemStatus;
  currentVersion: number;
  /** Opaque equality token that is stable only within this vault instance. */
  materialFingerprint: string;
  policyEpoch: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  metadata: VaultItemMetadata;
}

export interface VaultAuthorizationContext {
  principalType: "operator" | "agent" | "integration" | "harness";
  principalId: string;
  agentId?: string;
  projectId?: string;
  sessionKey?: string;
  /** Gateway-derived OS/process identity. Never accept this from model-authored input. */
  runtimeIdentity?: string;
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
  /** Undefined means all projects. Agent grants are normally project-scoped. */
  projectId?: string;
  effect: AccessEffect;
  actions: VaultAction[];
  createdBy: VaultActorRef;
  createdAt: number;
  expiresAt?: number;
}

export type VaultAccessRequestStatus = "pending" | "approved" | "denied" | "cancelled" | "expired";

/** Metadata-only request to change durable access to one item. */
export interface VaultAccessRequest {
  id: string;
  itemId: string;
  requester: VaultActorRef;
  target: VaultActorRef;
  effect: AccessEffect;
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

export type VaultAccessEventType =
  | "request-created"
  | "request-approved"
  | "request-denied"
  | "grant-created"
  | "grant-revoked"
  | "access-mode-changed";

/** Append-only metadata history for sharing and ownership changes. */
export interface VaultAccessEvent {
  id: string;
  itemId: string;
  type: VaultAccessEventType;
  actor: VaultActorRef;
  target?: VaultActorRef;
  effect?: AccessEffect;
  actions?: VaultAction[];
  requestId?: string;
  grantId?: string;
  timestamp: number;
  detail?: string;
}

export const VAULT_USE_PROTOCOLS = ["command", "http", "ssh-sign"] as const;
export type VaultUseProtocol = (typeof VAULT_USE_PROTOCOLS)[number];

export const VAULT_HTTP_TRANSPORTS = ["structured", "proxy"] as const;
export type VaultHttpTransport = (typeof VAULT_HTTP_TRANSPORTS)[number];

export const VAULT_HTTP_RESPONSE_MODES = ["full", "metadata", "none"] as const;
export type VaultHttpResponseMode = (typeof VAULT_HTTP_RESPONSE_MODES)[number];

/**
 * How the broker attaches the credential to an outbound HTTP request.
 *
 * The vocabulary mirrors the broker's own constant block
 * (`services/vault/internal/contract/types.go`, `HTTPInjection*`), which
 * refuses any other value outright. Keep the two lists together: a shape the
 * gateway accepts and the broker does not is a binding that mints here and
 * fails at the first request.
 */
export const VAULT_HTTP_INJECTION_TYPES = ["bearer", "header", "basic", "query", "path", "json-pointer"] as const;
export type VaultHttpInjectionType = (typeof VAULT_HTTP_INJECTION_TYPES)[number];

export type VaultHttpInjection =
  | { type: "bearer"; header?: string }
  | { type: "header"; name: string }
  | { type: "basic"; username?: string }
  | { type: "query"; name: string }
  | { type: "path"; marker: string }
  | { type: "json-pointer"; pointer: string };

/**
 * One additional credential-free destination the compatibility proxy serves
 * read-only. For public protocol metadata a CLI needs before it can call the
 * credentialed API (for example Google's discovery documents); the broker
 * never injects or forwards credentials on this lane.
 */
export interface VaultHttpPublicTarget {
  host: string;
  port: number;
  methods: string[];
  pathPrefixes: string[];
}

/**
 * Response JSON keys whose values carry a token-free link (such as Microsoft
 * Graph's `@microsoft.graph.downloadUrl`) that opens content without the
 * connection's token. Carried on the HTTP policy from the provider's pack so
 * the Vault broker strips the same keys as `connections request`.
 */
export interface VaultHttpTokenFreeLinkRule {
  keys: string[];
  onPathsWith?: string;
}

export interface VaultHttpUsePolicy {
  protocol: "http";
  transport: VaultHttpTransport;
  scheme: "http" | "https";
  host: string;
  port: number;
  methods: string[];
  pathPrefixes: string[];
  /** Omit entirely when empty: older brokers reject unknown policy fields. */
  publicTargets?: VaultHttpPublicTarget[];
  /** Omit entirely when empty. */
  tokenFreeLinks?: VaultHttpTokenFreeLinkRule[];
  injection: VaultHttpInjection;
  envAliases: string[];
  allowPrivateNetwork: boolean;
  allowSameOriginRedirects: boolean;
  maxRequestBytes: number;
  maxResponseBytes: number;
  responseMode: VaultHttpResponseMode;
}

export interface VaultSshSignUsePolicy {
  protocol: "ssh-sign";
  hosts: string[];
  users: string[];
  hostKeyFingerprints: string[];
}

/** Permit just-in-time replacement of this item's immutable ref in child argv. */
export interface VaultCommandUsePolicy {
  protocol: "command";
}

export type VaultUsePolicy = VaultCommandUsePolicy | VaultHttpUsePolicy | VaultSshSignUsePolicy;

export interface VaultUseLimits {
  maxRequests?: number;
  requestsPerMinute?: number;
  maxConcurrentRequests: number;
}

/**
 * Why a use binding aged out. Absent on a binding revoked on request, which is
 * what a null reason has always meant on the row.
 */
export type VaultUseBindingRevokedReason = "expired_absolute" | "expired_idle";

/** Persistent authorization for how one granted item may be exercised. */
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
  /**
   * When the binding's own authority ends. For the classes whose lifetime is
   * enforced (`command`) this is written at creation as
   * `min(createdAt + absoluteTimeoutMs, any caller-supplied expiry)`; for the
   * rest it stays whatever the caller asked for, usually nothing.
   */
  expiresAt?: number;
  /** When the broker last exercised this binding. Absent means it never has. */
  lastUsedAt?: number;
  revokedAt?: number;
  /** Set only when the binding aged out of its own timeouts, never on an explicit revoke. */
  revokedReason?: VaultUseBindingRevokedReason;
}

export type VaultUseRequestStatus = "pending" | "approved" | "denied" | "cancelled" | "expired";

/** Durable, metadata-only request for main/operator approval of an exact use policy. */
export interface VaultUseRequest {
  id: string;
  itemId: string;
  projectId?: string;
  principalType: VaultPrincipalType;
  principalId?: string;
  agentId?: string;
  consumer: string;
  purpose: string;
  policy: VaultUsePolicy;
  limits: VaultUseLimits;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  status: VaultUseRequestStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decisionReason?: string;
  bindingId?: string;
}

/** Public metadata for an ephemeral, reusable broker session. */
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

// Which audit rows are reads, the only kind kept for 72 hours rather than for
// good (operator ruling, 2026-10-03). Every other row stays: writes,
// deletions, sharing and grant changes, administration, and every refusal or
// error, whatever its action. The reason is volume: each secrets refresh
// resolves every provider item an agent's auth store names and writes one
// `integration_use` row per resolve, so mai's vault.db reached 2.06 million
// audit rows (508 MB, about 32,000 a day) with nothing deleting any.
//
// An allowlist on purpose: an action added later is kept until someone decides
// it is a read. `audit-retention.test.ts` checks that every name here is still
// one `VaultService` writes, so a rename cannot quietly end the trim. The trim
// is `VaultStore.trimReadAuditBatch`, run by `audit-trim-sweep.ts`.

/**
 * Audit actions that read or resolve and change nothing in the vault: material
 * handed to a consumer, access checks, and metadata, grant, binding, session,
 * request and audit listings.
 */
export const VAULT_READ_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  // Material resolved or read.
  "integration_use",
  "get_use",
  "get_read",
  "lease_consume",
  "session_authorize",
  "migration_recovery_read",
  "credential_validation_read",
  // Checks that answer a question and grant nothing.
  "access_check_use",
  "access_check_read",
  "binding_available",
  // A harness turn was handed a key file: one row per key per turn, with the working folder.
  "harness_key_file",
  // A harness agent's own MCP server was handed a value at its session's start.
  "harness_mcp_value",
  // An agent's backup import was unlocked with a code it named as a Vault item.
  "backup_unlock",
  // An agent's backup pull read a move code it named as a Vault item.
  "backup_move_code",
  // Metadata and listings.
  "item_get",
  "item_list",
  "search",
  "grant_list",
  "binding_list",
  "session_list",
  "access_request_list",
  "access_request_own_list",
  "access_history",
  "reference_list",
  "audit_list",
]);

/** Action prefixes that are reads: a gateway capability check is `capability_use:<capability id>`. */
export const VAULT_READ_AUDIT_ACTION_PREFIXES: readonly string[] = ["capability_use:"];

/** Whether an audit row is a read or resolve that succeeded, the only kind the 72-hour trim removes. */
export function isVaultReadAudit(action: string, outcome: string): boolean {
  if (outcome !== "allowed") {
    return false;
  }
  return (
    VAULT_READ_AUDIT_ACTIONS.has(action) || VAULT_READ_AUDIT_ACTION_PREFIXES.some((prefix) => action.startsWith(prefix))
  );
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

/** One observed legacy source represented by a canonical vault item. */
export interface VaultItemProvenanceSource {
  sourceType: string;
  sourceId: string;
  sourceName?: string;
}
