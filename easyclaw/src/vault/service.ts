import { VaultLeaseStore } from "./leases.js";
import { authorizeVaultAction, vaultPrincipalMatches } from "./policy.js";
import type { VaultItemReference } from "./references.js";
import {
  buildVaultMetadataSearchIndex,
  normalizeVaultSearchText,
  rankVaultMetadataSearch,
  type VaultMetadataSearchIndex,
  type VaultSearchMatchField,
} from "./search-ranking.js";
import { VaultStore } from "./store.js";
import type {
  VaultAction,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemKind,
  VaultItemMetadata,
  VaultItemProvenance,
  VaultPrincipalType,
  VaultStoredItem,
  VaultUseBinding,
  VaultUseLimits,
  VaultUsePolicy,
  VaultUseRequest,
  VaultUseRequestStatus,
  VaultUseSession,
} from "./types.js";
import {
  normalizeVaultUseLimits,
  normalizeVaultUsePolicy,
  normalizeVaultUseTimeouts,
} from "./use-policy.js";
import {
  VaultUseSessionStore,
  type OpenedVaultUseSession,
  type VaultUseSessionBinding,
} from "./use-sessions.js";

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_MANAGEMENT_LIST_LIMIT = 50;
const MAX_MANAGEMENT_LIST_LIMIT = 100;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_USE_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const REDACTED_PLACEHOLDER = "[vault value redacted]";

export class VaultAccessDeniedError extends Error {
  constructor() {
    super("Vault access denied");
    this.name = "VaultAccessDeniedError";
  }
}

export class VaultItemInUseError extends Error {
  readonly itemId: string;
  readonly references: VaultItemReference[];

  constructor(itemId: string, references: VaultItemReference[]) {
    super(`Vault item is still used by ${references.length} configured reference(s)`);
    this.name = "VaultItemInUseError";
    this.itemId = itemId;
    this.references = references;
  }
}

export interface VaultSearchResult {
  id: string;
  projectId?: string;
  kind: VaultItemKind;
  exposure: VaultStoredItem["metadata"]["exposure"];
  title: string;
  description?: string;
  tags: string[];
  aliases: string[];
  status: VaultStoredItem["status"];
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  provenance?: VaultItemProvenance;
  match?: {
    score: number;
    fields: VaultSearchMatchField[];
  };
  /** Opaque equality token that is stable only within this vault instance. */
  materialFingerprint: string;
}

export interface VaultSearchInput {
  query?: string;
  kind?: VaultItemKind;
  tags?: string[];
  limit?: number;
  cursor?: string;
}

export interface VaultSearchPage {
  items: VaultSearchResult[];
  total: number;
  nextCursor?: string;
}

export interface VaultItemListPage {
  items: VaultStoredItem[];
  total: number;
  nextCursor?: string;
}

export interface VaultItemListInput {
  query?: string;
  kind?: VaultItemKind;
  limit?: number;
  cursor?: string;
}

export type VaultGetResult =
  | { mode: "use"; lease: string; item: VaultSearchResult }
  | {
      mode: "read";
      sensitive: true;
      value: Buffer;
      persistedPlaceholder: typeof REDACTED_PLACEHOLDER;
      item: VaultSearchResult;
    };

export interface VaultAccessCheckResult {
  item: VaultSearchResult;
  allowed: boolean;
}

export interface VaultOpenedUseSession extends OpenedVaultUseSession {
  binding: VaultUseBinding;
}

export interface VaultAuthorizedUseSession {
  binding: VaultUseBinding;
  session: VaultUseSession;
  material: Buffer;
}

export type VaultUseRequestResult =
  | { status: "already-granted"; binding: VaultUseBinding }
  | { status: "pending"; request: VaultUseRequest };

type IndexedItem = {
  item: VaultStoredItem;
  searchableText: string;
  searchIndex: VaultMetadataSearchIndex;
};

type VaultServiceOptions = {
  store: VaultStore;
  leases?: VaultLeaseStore;
  useSessions?: VaultUseSessionStore;
  referenceResolver?: (item: VaultStoredItem) => Promise<readonly VaultItemReference[]>;
};

function normalizedText(value: string): string {
  return normalizeVaultSearchText(value);
}

function samePolicy(left: VaultUsePolicy, right: VaultUsePolicy): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameLimits(left: VaultUseLimits, right: VaultUseLimits): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type VaultItemListCursor = {
  createdAt: number;
  id: string;
};

function encodeItemListCursor(item: VaultStoredItem): string {
  return Buffer.from(JSON.stringify([item.createdAt, item.id]), "utf8").toString("base64url");
}

function decodeItemListCursor(value: string): VaultItemListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "number" ||
      !Number.isSafeInteger(parsed[0]) ||
      typeof parsed[1] !== "string" ||
      !parsed[1]
    ) {
      throw new Error("invalid cursor payload");
    }
    return { createdAt: parsed[0], id: parsed[1] };
  } catch (error) {
    throw new Error("Invalid vault item cursor", { cause: error });
  }
}

function compareItemsNewestFirst(left: VaultStoredItem, right: VaultStoredItem): number {
  return right.createdAt - left.createdAt || right.id.localeCompare(left.id);
}

function isItemAfterCursor(item: VaultStoredItem, cursor: VaultItemListCursor): boolean {
  return (
    item.createdAt < cursor.createdAt ||
    (item.createdAt === cursor.createdAt && item.id.localeCompare(cursor.id) < 0)
  );
}

type RankedVaultSearchResult = {
  result: VaultSearchResult;
  score: number;
  title: string;
};

type VaultSearchCursor = {
  score: number;
  title: string;
  id: string;
};

function vaultSearchKey(input: VaultSearchInput): string {
  return JSON.stringify([
    normalizeVaultSearchText(input.query ?? ""),
    input.kind ?? "",
    [...(input.tags ?? [])].map(normalizeVaultSearchText).sort(),
  ]);
}

function encodeVaultSearchCursor(searchKey: string, match: RankedVaultSearchResult): string {
  return Buffer.from(
    JSON.stringify([searchKey, match.score, match.title, match.result.id]),
    "utf8",
  ).toString("base64url");
}

function decodeVaultSearchCursor(value: string, expectedSearchKey: string): VaultSearchCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 4 ||
      parsed[0] !== expectedSearchKey ||
      typeof parsed[1] !== "number" ||
      !Number.isFinite(parsed[1]) ||
      typeof parsed[2] !== "string" ||
      typeof parsed[3] !== "string" ||
      !parsed[3]
    ) {
      throw new Error("invalid cursor payload");
    }
    return { score: parsed[1], title: parsed[2], id: parsed[3] };
  } catch (error) {
    throw new Error("Invalid vault search cursor", { cause: error });
  }
}

function compareVaultSearchResults(
  left: RankedVaultSearchResult,
  right: RankedVaultSearchResult,
): number {
  return (
    right.score - left.score ||
    left.title.localeCompare(right.title) ||
    left.result.id.localeCompare(right.result.id)
  );
}

function isVaultSearchResultAfterCursor(
  match: RankedVaultSearchResult,
  cursor: VaultSearchCursor,
): boolean {
  return (
    match.score < cursor.score ||
    (match.score === cursor.score && match.title.localeCompare(cursor.title) > 0) ||
    (match.score === cursor.score &&
      match.title === cursor.title &&
      match.result.id.localeCompare(cursor.id) > 0)
  );
}

export class VaultService {
  readonly #store: VaultStore;
  readonly #leases: VaultLeaseStore;
  readonly #useSessions: VaultUseSessionStore;
  readonly #referenceResolver?: VaultServiceOptions["referenceResolver"];
  readonly #index = new Map<string, IndexedItem>();
  #initialized = false;

  constructor(options: VaultServiceOptions) {
    this.#store = options.store;
    this.#leases = options.leases ?? new VaultLeaseStore();
    this.#useSessions = options.useSessions ?? new VaultUseSessionStore();
    this.#referenceResolver = options.referenceResolver;
  }

  async initialize(): Promise<void> {
    const status = await this.#store.getStatus();
    if (status.state !== "unlocked") {
      throw new Error(`Vault is locked: ${status.reason}`);
    }
    this.#index.clear();
    for (const item of await this.#store.listItems()) {
      this.#indexItem(item);
    }
    this.#initialized = true;
  }

  async createItem(
    context: VaultAuthorizationContext,
    input: { metadata: VaultItemMetadata; material: Uint8Array; expiresAt?: number },
  ): Promise<VaultStoredItem> {
    this.#requireManagement(context, "manage", []);
    const item = await this.#store.createItem({ ...input, projectId: context.projectId });
    this.#indexItem(item);
    this.#audit(context, "create", "allowed", item.id);
    return item;
  }

  async replaceItem(
    context: VaultAuthorizationContext,
    itemId: string,
    input: { metadata: VaultItemMetadata; material: Uint8Array; expiresAt?: number },
  ): Promise<VaultStoredItem> {
    const current = await this.#itemOrDeny(itemId, context, "replace");
    this.#requireManagement(context, "manage", this.#store.listGrants(current.id), current.id);
    const item = await this.#store.replaceItem(itemId, input);
    this.#indexItem(item);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(context, "replace", "allowed", itemId);
    return item;
  }

  async setItemEnabled(
    context: VaultAuthorizationContext,
    itemId: string,
    enabled: boolean,
  ): Promise<VaultStoredItem> {
    const current = await this.#store.getItem(itemId);
    if (!current || current.status === "deleted") {
      this.#deny(context, enabled ? "enable" : "disable", undefined, "not_visible");
    }
    this.#requireManagement(context, "manage", this.#store.listGrants(itemId), itemId);
    const item = await this.#store.setItemStatus(itemId, enabled ? "active" : "disabled");
    this.#indexItem(item);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(context, enabled ? "enable" : "disable", "allowed", itemId);
    return item;
  }

  async deleteItem(
    context: VaultAuthorizationContext,
    itemId: string,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const current = await this.#store.getItem(itemId);
    if (!current) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    this.#requireManagement(context, "delete", this.#store.listGrants(itemId), itemId);
    if (options.force !== true) {
      let references: VaultItemReference[];
      try {
        references = await this.#collectItemReferences(current);
      } catch (error) {
        this.#audit(context, "delete", "error", itemId, "reference_check_failed");
        throw error;
      }
      if (references.length > 0) {
        this.#audit(context, "delete", "denied", itemId, "item_in_use");
        throw new VaultItemInUseError(itemId, references);
      }
      const lateBindings = this.#useBindingReferences(itemId);
      if (lateBindings.length > 0) {
        this.#audit(context, "delete", "denied", itemId, "item_in_use");
        throw new VaultItemInUseError(itemId, lateBindings);
      }
    }
    if (!(await this.#store.deleteItem(itemId))) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    this.#index.delete(itemId);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(
      context,
      "delete",
      "allowed",
      itemId,
      options.force === true ? "forced" : undefined,
    );
  }

  async listItemReferences(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<VaultItemReference[]> {
    const item = await this.#managedItemOrDeny(itemId, context, "reference_list");
    this.#requireManagement(context, "delete", this.#store.listGrants(item.id), item.id);
    try {
      const references = await this.#collectItemReferences(item);
      this.#audit(context, "reference_list", "allowed", item.id);
      return references;
    } catch (error) {
      this.#audit(context, "reference_list", "error", item.id, "reference_check_failed");
      throw error;
    }
  }

  async grantItem(
    context: VaultAuthorizationContext,
    input: {
      itemId: string;
      principalType: VaultPrincipalType;
      principalId?: string;
      actions: VaultAction[];
      expiresAt?: number;
    },
  ): Promise<VaultGrant> {
    const item = await this.#managedItemOrDeny(input.itemId, context, "grant");
    this.#requireManagement(context, "share", this.#store.listGrants(input.itemId), input.itemId);
    if (input.actions.includes("read") && item.metadata.kind !== "secure-note") {
      throw new Error("Only secure-note items may receive a read grant");
    }
    const grant = this.#store.addGrant(input);
    await this.#refreshIndexedItem(item.id);
    this.#useSessions.invalidateItem(item.id);
    this.#audit(context, "grant", "allowed", input.itemId);
    return grant;
  }

  async revokeGrant(context: VaultAuthorizationContext, grantId: string): Promise<void> {
    const grant = this.#store.getGrant(grantId);
    if (!grant) {
      this.#deny(context, "revoke", undefined, "not_visible");
    }
    this.#requireManagement(context, "share", this.#store.listGrants(grant.itemId), grant.itemId);
    this.#store.removeGrant(grant.id);
    await this.#refreshIndexedItem(grant.itemId);
    this.#leases.invalidateItem(grant.itemId);
    this.#useSessions.invalidateItem(grant.itemId);
    this.#audit(context, "revoke", "allowed", grant.itemId);
  }

  async listItemGrants(context: VaultAuthorizationContext, itemId: string): Promise<VaultGrant[]> {
    const item = await this.#managedItemOrDeny(itemId, context, "grant_list");
    const grants = this.#store.listGrants(item.id);
    this.#requireManagement(context, "share", grants, item.id);
    this.#audit(context, "grant_list", "allowed", item.id);
    return grants;
  }

  async createUseBinding(
    context: VaultAuthorizationContext,
    input: {
      itemId: string;
      projectId?: string;
      principalType: VaultPrincipalType;
      principalId?: string;
      consumer: string;
      purpose: string;
      policy: VaultUsePolicy;
      limits?: Partial<VaultUseLimits>;
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
      expiresAt?: number;
    },
  ): Promise<VaultUseBinding> {
    const item = await this.#managedItemOrDeny(input.itemId, context, "binding_create");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const binding = this.#store.addUseBinding(input);
    await this.#refreshIndexedItem(item.id);
    this.#useSessions.invalidateItem(item.id);
    this.#audit(context, "binding_create", "allowed", item.id, binding.id);
    return binding;
  }

  async listItemUseBindings(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<VaultUseBinding[]> {
    const item = await this.#managedItemOrDeny(itemId, context, "binding_list");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const bindings = this.#store.listUseBindings({ itemId: item.id });
    this.#audit(context, "binding_list", "allowed", item.id);
    return bindings;
  }

  async listAvailableUseBindings(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<VaultUseBinding[]> {
    this.#requireAgentSurface(context);
    const item = await this.#itemOrDeny(itemId, context, "binding_available");
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, "discover", context, { itemProjectId: item.projectId })) {
      this.#deny(context, "binding_available", undefined, "not_visible");
    }
    const bindings = this.#store
      .listUseBindings({ itemId: item.id, activeOnly: true })
      .filter(
        (binding) =>
          (binding.projectId === undefined || binding.projectId === context.projectId) &&
          vaultPrincipalMatches(binding, context),
      );
    this.#audit(context, "binding_available", "allowed", item.id);
    return bindings;
  }

  async getAvailableUseBinding(
    context: VaultAuthorizationContext,
    bindingId: string,
  ): Promise<VaultUseBinding> {
    this.#requireAgentSurface(context);
    const binding = this.#store.getUseBinding(bindingId.trim());
    if (
      !binding ||
      binding.revokedAt !== undefined ||
      (binding.expiresAt !== undefined && binding.expiresAt <= Date.now()) ||
      (binding.projectId !== undefined && binding.projectId !== context.projectId) ||
      !vaultPrincipalMatches(binding, context)
    ) {
      this.#deny(context, "binding_available", undefined, "binding_unavailable");
    }
    const item = await this.#itemOrDeny(binding.itemId, context, "binding_available");
    const grants = this.#store.listGrants(item.id);
    if (
      !authorizeVaultAction(grants, "discover", context, { itemProjectId: item.projectId }) ||
      !authorizeVaultAction(grants, "use", context)
    ) {
      this.#deny(context, "binding_available", undefined, "not_visible");
    }
    this.#audit(context, "binding_available", "allowed", item.id, binding.id);
    return binding;
  }

  async requestUse(
    context: VaultAuthorizationContext,
    input: {
      itemId: string;
      policy: VaultUsePolicy;
      limits?: Partial<VaultUseLimits>;
      idleTimeoutMs?: number;
      absoluteTimeoutMs?: number;
    },
  ): Promise<VaultUseRequestResult> {
    this.#requireAgentSurface(context);
    if (!context.sessionKey) {
      this.#deny(context, "use_request", undefined, "session_required");
    }
    const item = await this.#itemOrDeny(input.itemId, context, "use_request");
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, "discover", context, { itemProjectId: item.projectId })) {
      this.#deny(context, "use_request", undefined, "not_visible");
    }
    const policy = normalizeVaultUsePolicy(input.policy);
    const limits = normalizeVaultUseLimits(input.limits);
    const timeouts = normalizeVaultUseTimeouts(input);
    const principalType = context.mainAgent ? "main-agent" : "agent";
    const principalId = context.mainAgent
      ? context.principalId
      : (context.agentId ?? context.principalId);
    const candidate = this.#store
      .listUseBindings({ itemId: item.id, activeOnly: true })
      .find(
        (binding) =>
          vaultPrincipalMatches(binding, context) &&
          binding.projectId === context.projectId &&
          binding.consumer === context.consumer &&
          binding.purpose === context.purpose &&
          samePolicy(binding.policy, policy) &&
          sameLimits(binding.limits, limits) &&
          binding.idleTimeoutMs === timeouts.idleTimeoutMs &&
          binding.absoluteTimeoutMs === timeouts.absoluteTimeoutMs,
      );
    if (candidate && authorizeVaultAction(grants, "use", context)) {
      this.#audit(context, "use_request", "allowed", item.id, "already_granted");
      return { status: "already-granted", binding: candidate };
    }
    const pending = this.#store
      .listUseRequests({
        itemId: item.id,
        principalId: principalId ?? context.principalId,
        status: "pending",
      })
      .find(
        (request) =>
          request.principalType === principalType &&
          request.principalId === principalId &&
          request.projectId === context.projectId &&
          request.consumer === context.consumer &&
          request.purpose === context.purpose &&
          samePolicy(request.policy, policy) &&
          sameLimits(request.limits, limits) &&
          request.idleTimeoutMs === timeouts.idleTimeoutMs &&
          request.absoluteTimeoutMs === timeouts.absoluteTimeoutMs,
      );
    const request =
      pending ??
      this.#store.addUseRequest({
        itemId: item.id,
        projectId: context.projectId,
        principalType,
        principalId,
        agentId: context.agentId,
        consumer: context.consumer,
        purpose: context.purpose,
        policy,
        limits,
        ...timeouts,
        expiresAt: Date.now() + DEFAULT_USE_REQUEST_TTL_MS,
      });
    this.#audit(context, "use_request", "allowed", item.id, pending ? "pending" : request.id);
    return { status: "pending", request };
  }

  async listUseRequests(
    context: VaultAuthorizationContext,
    input: { projectId?: string; status?: VaultUseRequestStatus } = {},
  ): Promise<VaultUseRequest[]> {
    this.#requireManagement(context, "manage", []);
    const requests = this.#store.listUseRequests(input);
    this.#audit(context, "use_request_list", "allowed");
    return requests;
  }

  async listOwnUseRequests(
    context: VaultAuthorizationContext,
    status?: VaultUseRequestStatus,
  ): Promise<VaultUseRequest[]> {
    this.#requireAgentSurface(context);
    const principalId = context.mainAgent
      ? context.principalId
      : (context.agentId ?? context.principalId);
    const requests = this.#store
      .listUseRequests({ principalId, status })
      .filter(
        (request) => request.projectId === context.projectId && request.agentId === context.agentId,
      );
    this.#audit(context, "use_request_own_list", "allowed");
    return requests;
  }

  async decideUseRequest(
    context: VaultAuthorizationContext,
    requestId: string,
    input: { decision: "approve" | "deny"; reason?: string },
  ): Promise<VaultUseRequest> {
    const request = this.#store.getUseRequest(requestId);
    if (!request) this.#deny(context, "use_request_decide", undefined, "not_visible");
    const item = await this.#managedItemOrDeny(request.itemId, context, "use_request_decide");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    if (request.status !== "pending") return request;
    if (input.decision === "deny") {
      const denied = this.#store.decideUseRequest({
        id: request.id,
        status: "denied",
        decidedBy: context.principalId,
        decisionReason: input.reason,
      });
      if (!denied) this.#deny(context, "use_request_decide", item.id, "not_visible");
      this.#audit(context, "use_request_deny", "allowed", item.id, request.id);
      return denied;
    }
    if (item.status !== "active") {
      this.#deny(context, "use_request_approve", item.id, "item_inactive");
    }
    const existingGrant = this.#store
      .listGrants(item.id)
      .some(
        (grant) =>
          grant.principalType === request.principalType &&
          grant.principalId === request.principalId &&
          grant.actions.includes("use") &&
          (grant.expiresAt === undefined || grant.expiresAt > Date.now()),
      );
    if (!existingGrant) {
      await this.grantItem(context, {
        itemId: item.id,
        principalType: request.principalType,
        principalId: request.principalId,
        actions: ["discover", "use"],
      });
    }
    const binding = await this.createUseBinding(context, {
      itemId: item.id,
      projectId: request.projectId,
      principalType: request.principalType,
      principalId: request.principalId,
      consumer: request.consumer,
      purpose: request.purpose,
      policy: request.policy,
      limits: request.limits,
      idleTimeoutMs: request.idleTimeoutMs,
      absoluteTimeoutMs: request.absoluteTimeoutMs,
    });
    const approved = this.#store.decideUseRequest({
      id: request.id,
      status: "approved",
      decidedBy: context.principalId,
      decisionReason: input.reason,
      bindingId: binding.id,
    });
    if (!approved) this.#deny(context, "use_request_approve", item.id, "not_visible");
    this.#audit(context, "use_request_approve", "allowed", item.id, request.id);
    return approved;
  }

  async revokeUseBinding(
    context: VaultAuthorizationContext,
    bindingId: string,
  ): Promise<VaultUseBinding> {
    const existing = this.#store.getUseBinding(bindingId);
    if (!existing) this.#deny(context, "binding_revoke", undefined, "not_visible");
    const item = await this.#managedItemOrDeny(existing.itemId, context, "binding_revoke");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const binding = this.#store.revokeUseBinding(bindingId);
    if (!binding) this.#deny(context, "binding_revoke", undefined, "not_visible");
    await this.#refreshIndexedItem(item.id);
    this.#useSessions.invalidateBinding(binding.id);
    this.#audit(context, "binding_revoke", "allowed", item.id, binding.id);
    return binding;
  }

  async openUseSession(
    context: VaultAuthorizationContext,
    input: { bindingId: string },
  ): Promise<VaultOpenedUseSession> {
    this.#requireAgentSurface(context);
    const sessionBinding = this.#sessionBinding(context);
    const binding = await this.#activeUseBindingOrDeny(input.bindingId, context, "session_open");
    const item = await this.#itemOrDeny(binding.itemId, context, "session_open");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "session_open", item.id, "policy_denied");
    }
    const remainingBindingTtl = binding.expiresAt
      ? Math.max(0, binding.expiresAt - Date.now())
      : Number.POSITIVE_INFINITY;
    const absoluteTimeoutMs = Math.min(binding.absoluteTimeoutMs, remainingBindingTtl);
    if (!Number.isSafeInteger(absoluteTimeoutMs) || absoluteTimeoutMs < 1) {
      this.#deny(context, "session_open", item.id, "binding_expired");
    }
    const idleTimeoutMs = Math.min(binding.idleTimeoutMs, absoluteTimeoutMs);
    const opened = this.#useSessions.open({
      ...sessionBinding,
      bindingId: binding.id,
      itemId: item.id,
      itemVersion: item.currentVersion,
      policyEpoch: item.policyEpoch,
      bindingRevision: binding.revision,
      absoluteTimeoutMs,
      idleTimeoutMs,
    });
    this.#audit(context, "session_open", "allowed", item.id, opened.session.id);
    return { ...opened, binding };
  }

  async authorizeUseSession(
    capability: string,
    context: VaultAuthorizationContext,
  ): Promise<VaultAuthorizedUseSession> {
    this.#requireAgentSurface(context);
    const session = this.#useSessions.authorize(capability, this.#sessionBinding(context));
    const binding = await this.#activeUseBindingOrDeny(
      session.bindingId,
      context,
      "session_authorize",
    );
    const item = await this.#itemOrDeny(session.itemId, context, "session_authorize");
    if (
      binding.itemId !== item.id ||
      item.currentVersion !== session.itemVersion ||
      item.policyEpoch !== session.policyEpoch ||
      binding.revision !== session.bindingRevision ||
      !authorizeVaultAction(this.#store.listGrants(item.id), "use", context)
    ) {
      this.#useSessions.invalidateItem(item.id);
      this.#deny(context, "session_authorize", item.id, "session_stale");
    }
    const material = await this.#store.getMaterial(item.id, session.itemVersion);
    this.#audit(context, "session_authorize", "allowed", item.id, session.id);
    return { binding, session, material };
  }

  releaseUseSession(context: VaultAuthorizationContext, sessionId: string): boolean {
    this.#requireAgentSurface(context);
    if (!context.sessionKey) {
      this.#deny(context, "session_release", undefined, "session_required");
    }
    if (!context.runtimeIdentity) {
      this.#deny(context, "session_release", undefined, "runtime_identity_required");
    }
    const session = this.#useSessions.list().find((candidate) => candidate.id === sessionId);
    if (!session) return false;
    const released = this.#useSessions.release(sessionId, {
      principalId: context.principalId,
      sessionKey: context.sessionKey,
      agentId: context.agentId,
      projectId: context.projectId,
      runtimeIdentity: context.runtimeIdentity,
      consumer: session.consumer,
      purpose: session.purpose,
    });
    this.#audit(
      context,
      "session_release",
      released ? "allowed" : "denied",
      session.itemId,
      session.id,
    );
    return released;
  }

  async listUseSessions(context: VaultAuthorizationContext): Promise<VaultUseSession[]> {
    this.#requireManagement(context, "manage", []);
    const sessions = this.#useSessions.list();
    this.#audit(context, "session_list", "allowed");
    return sessions;
  }

  async revokeUseSession(
    context: VaultAuthorizationContext,
    sessionId: string,
  ): Promise<VaultUseSession | undefined> {
    this.#requireManagement(context, "manage", []);
    const normalizedId = sessionId.trim();
    if (!normalizedId) this.#deny(context, "session_revoke", undefined, "session_required");
    const session = this.#useSessions.list().find((candidate) => candidate.id === normalizedId);
    if (!session) return undefined;
    this.#useSessions.invalidateSession(normalizedId);
    this.#audit(context, "session_revoke", "allowed", session.itemId, session.id);
    return session;
  }

  async listAudit(context: VaultAuthorizationContext, limit = 100): Promise<VaultAuditRecord[]> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const records = this.#store.listAudit(limit);
    this.#audit(context, "audit_list", "allowed");
    return records;
  }

  async listItems(context: VaultAuthorizationContext): Promise<VaultStoredItem[]> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const items = [...this.#index.values()].map((indexed) => indexed.item);
    items.sort((left, right) => left.metadata.title.localeCompare(right.metadata.title));
    this.#audit(context, "item_list", "allowed");
    return items;
  }

  async getManagedItem(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<VaultStoredItem> {
    const item = await this.#managedItemOrDeny(itemId, context, "item_get");
    this.#requireManagement(context, "manage", this.#store.listGrants(item.id), item.id);
    this.#audit(context, "item_get", "allowed", item.id);
    return item;
  }

  async listItemsPage(
    context: VaultAuthorizationContext,
    input: VaultItemListInput = {},
  ): Promise<VaultItemListPage> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const queryTokens = normalizedText(input.query ?? "") // secret-scan-ok
      .split(/\s+/u)
      .filter(Boolean);
    const limit = Math.max(
      1,
      Math.min(Math.trunc(input.limit ?? DEFAULT_MANAGEMENT_LIST_LIMIT), MAX_MANAGEMENT_LIST_LIMIT),
    );
    const matches: VaultStoredItem[] = [];
    for (const indexed of this.#index.values()) {
      if (input.kind && indexed.item.metadata.kind !== input.kind) continue;
      if (queryTokens.some((token) => !indexed.searchableText.includes(token))) continue;
      matches.push(indexed.item);
    }
    matches.sort(compareItemsNewestFirst);

    const cursor = input.cursor ? decodeItemListCursor(input.cursor) : undefined;
    const remaining = cursor ? matches.filter((item) => isItemAfterCursor(item, cursor)) : matches;
    const items = remaining.slice(0, limit);
    const nextCursor =
      remaining.length > items.length && items.length > 0
        ? encodeItemListCursor(items.at(-1)!)
        : undefined;
    this.#audit(context, "item_list", "allowed");
    return { items, total: matches.length, nextCursor };
  }

  async updateItemMetadata(
    context: VaultAuthorizationContext,
    itemId: string,
    metadata: VaultItemMetadata,
  ): Promise<VaultStoredItem> {
    const current = await this.#itemOrDeny(itemId, context, "metadata_update");
    this.#requireManagement(context, "manage", this.#store.listGrants(itemId), itemId);
    const material = await this.#store.getMaterial(itemId);
    let item: VaultStoredItem;
    try {
      item = await this.#store.replaceItem(itemId, {
        metadata,
        material,
        expiresAt: current.expiresAt,
      });
    } finally {
      material.fill(0);
    }
    this.#indexItem(item);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(context, "metadata_update", "allowed", itemId);
    return item;
  }

  async rewrapDataKeys(context: VaultAuthorizationContext): Promise<number> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const count = await this.#store.rewrapDataKeys();
    this.#audit(context, "key_rewrap", "allowed", undefined, `records:${count}`);
    return count;
  }

  async findImportedItem(
    context: VaultAuthorizationContext,
    sourceId: string,
  ): Promise<VaultStoredItem | undefined> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const normalizedSourceId = sourceId.trim();
    if (!normalizedSourceId) return undefined;
    for (const indexed of this.#index.values()) {
      if (indexed.item.metadata.provenance?.sourceId === normalizedSourceId) {
        return indexed.item;
      }
    }
    return undefined;
  }

  async findItemsWithMaterial(
    context: VaultAuthorizationContext,
    material: Uint8Array,
  ): Promise<VaultStoredItem[]> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const fingerprint = await this.#store.fingerprintMaterial(material);
    const items: VaultStoredItem[] = [];
    for (const itemId of this.#store.findCurrentItemIdsByFingerprint(fingerprint)) {
      const indexed = this.#index.get(itemId);
      if (indexed) items.push(indexed.item);
    }
    return items;
  }

  async search(
    context: VaultAuthorizationContext,
    input: Omit<VaultSearchInput, "cursor">,
  ): Promise<VaultSearchResult[]> {
    return (await this.searchPage(context, input)).items;
  }

  async searchPage(
    context: VaultAuthorizationContext,
    input: VaultSearchInput = {},
  ): Promise<VaultSearchPage> {
    this.#requireAgentSurface(context);
    await this.#ensureInitialized();
    const query = normalizeVaultSearchText(input.query ?? ""); // secret-scan-ok
    const requiredTags = (input.tags ?? []).map(normalizedText);
    const limit = Math.max(
      1,
      Math.min(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT),
    );
    const matches: RankedVaultSearchResult[] = [];
    for (const indexed of this.#index.values()) {
      if (
        indexed.item.status !== "active" ||
        (indexed.item.expiresAt !== undefined && indexed.item.expiresAt <= Date.now())
      ) {
        continue;
      }
      const grants = this.#store.listGrants(indexed.item.id);
      if (
        !authorizeVaultAction(grants, "discover", context, {
          itemProjectId: indexed.item.projectId,
        })
      ) {
        continue;
      }
      if (input.kind && indexed.item.metadata.kind !== input.kind) {
        continue;
      }
      const itemTags = indexed.item.metadata.tags.map(normalizedText);
      if (requiredTags.some((tag) => !itemTags.includes(tag))) {
        continue;
      }
      const match = query ? rankVaultMetadataSearch(indexed.searchIndex, query) : undefined;
      if (match === null) continue;
      const score = match?.score ?? 0;
      matches.push({
        result: this.#searchResult(indexed.item, match),
        score,
        title: normalizeVaultSearchText(indexed.item.metadata.title),
      });
    }
    matches.sort(compareVaultSearchResults);

    const searchKey = vaultSearchKey(input);
    const cursor = input.cursor ? decodeVaultSearchCursor(input.cursor, searchKey) : undefined;
    const remaining = cursor
      ? matches.filter((match) => isVaultSearchResultAfterCursor(match, cursor))
      : matches;
    const page = remaining.slice(0, limit);
    const nextCursor =
      remaining.length > page.length && page.length > 0
        ? encodeVaultSearchCursor(searchKey, page.at(-1)!)
        : undefined;
    this.#audit(context, "search", "allowed");
    return {
      items: page.map((match) => match.result),
      total: matches.length,
      nextCursor,
    };
  }

  async getItem(
    context: VaultAuthorizationContext,
    input: { itemId: string; mode: "use" | "read" },
  ): Promise<VaultGetResult> {
    this.#requireAgentSurface(context);
    const item = await this.#itemOrDeny(input.itemId, context, `get_${input.mode}`);
    if (input.mode === "read" && item.metadata.kind !== "secure-note") {
      this.#deny(context, "get_read", item.id, "kind_use_only");
    }
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, input.mode, context)) {
      this.#deny(context, `get_${input.mode}`, item.id, "policy_denied");
    }
    if (input.mode === "use") {
      if (!context.sessionKey) {
        this.#deny(context, "get_use", item.id, "session_required");
      }
      const lease = this.#leases.mint({
        itemId: item.id,
        itemVersion: item.currentVersion,
        principalId: context.principalId,
        sessionKey: context.sessionKey,
        consumer: context.consumer,
        purpose: context.purpose,
        ttlMs: DEFAULT_LEASE_TTL_MS,
        maxUses: 1,
      });
      this.#audit(context, "get_use", "allowed", item.id);
      return { mode: "use", lease, item: this.#searchResult(item) };
    }
    const value = await this.#store.getMaterial(item.id);
    this.#audit(context, "get_read", "allowed", item.id);
    return {
      mode: "read",
      sensitive: true,
      value,
      persistedPlaceholder: REDACTED_PLACEHOLDER,
      item: this.#searchResult(item),
    };
  }

  async checkItemAccess(
    context: VaultAuthorizationContext,
    input: { itemId: string; mode: "use" | "read" },
  ): Promise<VaultAccessCheckResult> {
    this.#requireAgentSurface(context);
    const item = await this.#itemOrDeny(input.itemId, context, `access_check_${input.mode}`);
    if (input.mode === "read" && item.metadata.kind !== "secure-note") {
      this.#deny(context, "access_check_read", item.id, "kind_use_only");
    }
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, "discover", context, { itemProjectId: item.projectId })) {
      this.#deny(context, `access_check_${input.mode}`, undefined, "not_visible");
    }
    const allowed = authorizeVaultAction(grants, input.mode, context);
    this.#audit(
      context,
      `access_check_${input.mode}`,
      allowed ? "allowed" : "denied",
      item.id,
      allowed ? "already_granted" : "approval_required",
    );
    return { item: this.#searchResult(item), allowed };
  }

  async consumeLease(token: string, context: VaultAuthorizationContext): Promise<Buffer> {
    this.#requireAgentSurface(context);
    if (!context.sessionKey) {
      this.#deny(context, "lease_consume", undefined, "session_required");
    }
    const lease = this.#leases.consume(token, {
      principalId: context.principalId,
      sessionKey: context.sessionKey,
      consumer: context.consumer,
      purpose: context.purpose,
    });
    const item = await this.#itemOrDeny(lease.itemId, context, "lease_consume");
    if (
      item.currentVersion !== lease.itemVersion ||
      !authorizeVaultAction(this.#store.listGrants(item.id), "use", context)
    ) {
      this.#deny(context, "lease_consume", item.id, "lease_stale");
    }
    const value = await this.#store.getMaterial(item.id, lease.itemVersion);
    this.#audit(context, "lease_consume", "allowed", item.id);
    return value;
  }

  async resolveForIntegration(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    if (context.principalType !== "integration") {
      this.#deny(context, "integration_use", undefined, "integration_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "integration_use");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "integration_use", item.id, "policy_denied");
    }
    const value = await this.#store.getMaterial(item.id);
    this.#audit(context, "integration_use", "allowed", item.id);
    return value;
  }

  /** Resolve a migration binding by its stable source ID without granting metadata access. */
  async resolveImportedForIntegration(
    context: VaultAuthorizationContext,
    sourceId: string,
  ): Promise<Buffer | undefined> {
    if (context.principalType !== "integration") {
      this.#deny(context, "integration_use", undefined, "integration_required");
    }
    await this.#ensureInitialized();
    const normalizedSourceId = sourceId.trim();
    if (!normalizedSourceId) return undefined;
    const item = [...this.#index.values()].find(
      (entry) => entry.item.metadata.provenance?.sourceId === normalizedSourceId,
    )?.item;
    if (!item) return undefined;
    return await this.resolveForIntegration(context, item.id);
  }

  /** Read one exact imported value for an operator-owned compatibility repair. */
  async readImportedMaterialForRecovery(
    context: VaultAuthorizationContext,
    input: { sourceId: string; sourceType: string },
  ): Promise<Buffer | undefined> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const sourceId = input.sourceId.trim();
    const sourceType = input.sourceType.trim();
    if (!sourceId || !sourceType) return undefined;
    const item = [...this.#index.values()].find(
      (entry) =>
        entry.item.status === "active" &&
        entry.item.metadata.provenance?.sourceId === sourceId &&
        entry.item.metadata.provenance?.sourceType === sourceType,
    )?.item;
    if (!item) return undefined;
    const value = await this.#store.getMaterial(item.id);
    this.#audit(context, "migration_recovery_read", "allowed", item.id, sourceId);
    return value;
  }

  /** Rotate integration-owned material without granting metadata or policy management. */
  async replaceForIntegration(
    context: VaultAuthorizationContext,
    itemId: string,
    material: Uint8Array,
  ): Promise<VaultStoredItem> {
    if (context.principalType !== "integration") {
      this.#deny(context, "integration_replace", undefined, "integration_required");
    }
    const current = await this.#itemOrDeny(itemId, context, "integration_replace");
    if (!authorizeVaultAction(this.#store.listGrants(itemId), "use", context)) {
      this.#deny(context, "integration_replace", itemId, "policy_denied");
    }
    const item = await this.#store.replaceItem(itemId, {
      metadata: current.metadata,
      material,
      expiresAt: current.expiresAt,
    });
    this.#indexItem(item);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(context, "integration_replace", "allowed", itemId);
    return item;
  }

  async #activeUseBindingOrDeny(
    bindingId: string,
    context: VaultAuthorizationContext,
    action: string,
  ): Promise<VaultUseBinding> {
    const binding = this.#store.getUseBinding(bindingId);
    if (
      !binding ||
      binding.revokedAt !== undefined ||
      (binding.expiresAt !== undefined && binding.expiresAt <= Date.now())
    ) {
      this.#deny(context, action, undefined, "binding_unavailable");
    }
    if (
      (binding.projectId !== undefined && binding.projectId !== context.projectId) ||
      !vaultPrincipalMatches(binding, context) ||
      binding.consumer !== context.consumer ||
      binding.purpose !== context.purpose
    ) {
      this.#deny(context, action, binding.itemId, "binding_mismatch");
    }
    return binding;
  }

  #sessionBinding(context: VaultAuthorizationContext): VaultUseSessionBinding {
    if (!context.sessionKey) {
      this.#deny(context, "session", undefined, "session_required");
    }
    if (!context.runtimeIdentity) {
      this.#deny(context, "session", undefined, "runtime_identity_required");
    }
    return {
      principalId: context.principalId,
      sessionKey: context.sessionKey,
      agentId: context.agentId,
      projectId: context.projectId,
      runtimeIdentity: context.runtimeIdentity,
      consumer: context.consumer,
      purpose: context.purpose,
    };
  }

  async #itemOrDeny(
    itemId: string,
    context: VaultAuthorizationContext,
    action: string,
  ): Promise<VaultStoredItem> {
    const item = await this.#store.getItem(itemId);
    if (!item || item.status !== "active") {
      this.#deny(context, action, undefined, "not_visible");
    }
    if (item.expiresAt !== undefined && item.expiresAt <= Date.now()) {
      this.#deny(context, action, item.id, "expired");
    }
    return item;
  }

  async #managedItemOrDeny(
    itemId: string,
    context: VaultAuthorizationContext,
    action: string,
  ): Promise<VaultStoredItem> {
    const item = await this.#store.getItem(itemId);
    if (!item || item.status === "deleted") {
      this.#deny(context, action, undefined, "not_visible");
    }
    return item;
  }

  #requireAgentSurface(context: VaultAuthorizationContext): void {
    if (
      context.principalType === "integration" ||
      context.sandboxed === true ||
      context.passthrough === true
    ) {
      this.#deny(context, "surface", undefined, "role_excluded");
    }
  }

  #requireManagement(
    context: VaultAuthorizationContext,
    action: "manage" | "share" | "delete",
    grants: readonly VaultGrant[],
    itemId?: string,
  ): void {
    if (!authorizeVaultAction(grants, action, context)) {
      this.#deny(context, action, itemId, "policy_denied");
    }
  }

  async #ensureInitialized(): Promise<void> {
    if (!this.#initialized) {
      await this.initialize();
    }
  }

  #indexItem(item: VaultStoredItem): void {
    const searchIndex = buildVaultMetadataSearchIndex(item.metadata);
    this.#index.set(item.id, {
      item,
      searchableText: searchIndex.searchableText,
      searchIndex,
    });
  }

  async #refreshIndexedItem(itemId: string): Promise<void> {
    const item = await this.#store.getItem(itemId);
    if (item) this.#indexItem(item);
  }

  async #collectItemReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
    const references: VaultItemReference[] = [];
    if (this.#referenceResolver) {
      references.push(...(await this.#referenceResolver(item)));
    }
    references.push(...this.#useBindingReferences(item.id));
    const unique = new Map<string, VaultItemReference>();
    for (const reference of references) {
      unique.set(`${reference.source}:${reference.referenceId}`, reference);
    }
    return [...unique.values()].sort(
      (left, right) =>
        left.source.localeCompare(right.source) ||
        left.location.localeCompare(right.location) ||
        left.referenceId.localeCompare(right.referenceId),
    );
  }

  #useBindingReferences(itemId: string): VaultItemReference[] {
    return this.#store.listUseBindings({ itemId, activeOnly: true }).map((binding) => ({
      referenceId: `use-binding:${binding.id}`,
      kind: "use-binding",
      source: "vault-broker",
      location: binding.id,
      consumer: binding.consumer,
      purpose: binding.purpose,
      projectId: binding.projectId,
    }));
  }

  #searchResult(
    item: VaultStoredItem,
    match?: { score: number; fields: VaultSearchMatchField[] },
  ): VaultSearchResult {
    return {
      id: item.id,
      projectId: item.projectId,
      kind: item.metadata.kind,
      exposure: item.metadata.exposure,
      title: item.metadata.title,
      description: item.metadata.description,
      tags: [...item.metadata.tags],
      aliases: [...item.metadata.aliases],
      status: item.status,
      currentVersion: item.currentVersion,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      provenance: item.metadata.provenance
        ? {
            ...item.metadata.provenance,
            consumers: item.metadata.provenance.consumers
              ? [...item.metadata.provenance.consumers]
              : undefined,
          }
        : undefined,
      match: match ? { score: match.score, fields: [...match.fields] } : undefined,
      materialFingerprint: item.materialFingerprint,
    };
  }

  #audit(
    context: VaultAuthorizationContext,
    action: string,
    outcome: "allowed" | "denied" | "error",
    itemId?: string,
    detailCode?: string,
  ): void {
    this.#store.appendAudit({ context, action, outcome, itemId, detailCode });
  }

  #deny(
    context: VaultAuthorizationContext,
    action: string,
    itemId?: string,
    detailCode?: string,
  ): never {
    this.#audit(context, action, "denied", itemId, detailCode);
    throw new VaultAccessDeniedError();
  }
}
