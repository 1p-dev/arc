import { VaultLeaseStore } from "./leases.js";
import { authorizeVaultAction, vaultPrincipalMatches } from "./policy.js";
import { VaultStore } from "./store.js";
import type {
  VaultAction,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemKind,
  VaultItemMetadata,
  VaultPrincipalType,
  VaultStoredItem,
  VaultUseBinding,
  VaultUseLimits,
  VaultUsePolicy,
  VaultUseSession,
} from "./types.js";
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
const REDACTED_PLACEHOLDER = "[vault value redacted]";

export class VaultAccessDeniedError extends Error {
  constructor() {
    super("Vault access denied");
    this.name = "VaultAccessDeniedError";
  }
}

export interface VaultSearchResult {
  id: string;
  projectId?: string;
  kind: VaultItemKind;
  title: string;
  description?: string;
  tags: string[];
  aliases: string[];
  status: VaultStoredItem["status"];
  currentVersion: number;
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

type IndexedItem = {
  item: VaultStoredItem;
  searchableText: string;
  titleText: string;
};

type VaultServiceOptions = {
  store: VaultStore;
  leases?: VaultLeaseStore;
  useSessions?: VaultUseSessionStore;
};

function normalizedText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

function searchDocument(metadata: VaultItemMetadata): string {
  return normalizedText(
    [
      metadata.title,
      metadata.description,
      ...metadata.tags,
      ...metadata.aliases,
      metadata.provenance?.sourceName,
      metadata.provenance?.provider,
      metadata.provenance?.accountHint,
    ]
      .filter((value): value is string => Boolean(value))
      .join("\n"),
  );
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

export class VaultService {
  readonly #store: VaultStore;
  readonly #leases: VaultLeaseStore;
  readonly #useSessions: VaultUseSessionStore;
  readonly #index = new Map<string, IndexedItem>();
  #initialized = false;

  constructor(options: VaultServiceOptions) {
    this.#store = options.store;
    this.#leases = options.leases ?? new VaultLeaseStore();
    this.#useSessions = options.useSessions ?? new VaultUseSessionStore();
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

  async deleteItem(context: VaultAuthorizationContext, itemId: string): Promise<void> {
    const current = await this.#store.getItem(itemId);
    if (!current) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    this.#requireManagement(context, "delete", this.#store.listGrants(itemId), itemId);
    if (!(await this.#store.deleteItem(itemId))) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    this.#index.delete(itemId);
    this.#leases.invalidateItem(itemId);
    this.#useSessions.invalidateItem(itemId);
    this.#audit(context, "delete", "allowed", itemId);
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
    this.#useSessions.invalidateItem(item.id);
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
    input: { query?: string; kind?: VaultItemKind; tags?: string[]; limit?: number },
  ): Promise<VaultSearchResult[]> {
    this.#requireAgentSurface(context);
    await this.#ensureInitialized();
    const queryTokens = normalizedText(input.query ?? "") // secret-scan-ok
      .split(/\s+/u)
      .filter(Boolean);
    const requiredTags = (input.tags ?? []).map(normalizedText);
    const limit = Math.max(
      1,
      Math.min(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT),
    );
    const matches: Array<{ result: VaultSearchResult; score: number }> = [];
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
      if (queryTokens.some((token) => !indexed.searchableText.includes(token))) {
        continue;
      }
      const score = queryTokens.reduce(
        (total, token) => total + (indexed.titleText.includes(token) ? 10 : 1),
        0,
      );
      matches.push({ result: this.#searchResult(indexed.item), score });
    }
    matches.sort(
      (left, right) =>
        right.score - left.score || left.result.title.localeCompare(right.result.title),
    );
    this.#audit(context, "search", "allowed");
    return matches.slice(0, limit).map((match) => match.result);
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
    this.#index.set(item.id, {
      item,
      searchableText: searchDocument(item.metadata),
      titleText: normalizedText(item.metadata.title),
    });
  }

  async #refreshIndexedItem(itemId: string): Promise<void> {
    const item = await this.#store.getItem(itemId);
    if (item) this.#indexItem(item);
  }

  #searchResult(item: VaultStoredItem): VaultSearchResult {
    return {
      id: item.id,
      projectId: item.projectId,
      kind: item.metadata.kind,
      title: item.metadata.title,
      description: item.metadata.description,
      tags: [...item.metadata.tags],
      aliases: [...item.metadata.aliases],
      status: item.status,
      currentVersion: item.currentVersion,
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
