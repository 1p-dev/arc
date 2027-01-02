import { bumpVaultManagedOidcClientSecretRevision } from "../canon/platform-oidc-custody-state.js";
import { bindCredential } from "../infra/net/bound-credential-guard.js";
import {
  buildVaultApprovalEntryData,
  notifyVaultApprovalRequested,
  notifyVaultApprovalResolved,
  type VaultApprovalEntryEmitters,
} from "./approval-entries.js";
import {
  checkFlowConnectionGrant,
  isKnownConnectedAccountAdapter,
  parseFlowConnectionPrincipalId,
  registeredFlowConnectionLookup,
  type FlowConnectionAccessLevel,
  type FlowConnectionFacts,
  type FlowConnectionLookup,
} from "./flow-connection-grant.js";
import {
  checkFlowWebhookGrant,
  type FlowWebhookFacts,
  type FlowWebhookLookup,
  registeredFlowWebhookLookup,
} from "./flow-webhook-grant.js";
import { parseFlowWebhookPrincipalId } from "./flow-webhook-principal.js";
import { generateVaultSecretValue } from "./generate.js";
import { VaultLeaseStore } from "./leases.js";
import {
  isPlatformManagedVaultItem,
  isPlatformSignInCustodyVaultItem,
  PLATFORM_SIGN_IN_CUSTODY_MANAGEMENT_CONSUMERS,
} from "./managed-items.js";
import { maskableSecretValues } from "./maskable-values.js";
import { authorizeVaultAction, authorizeVaultCapability, vaultPrincipalMatches } from "./policy.js";
import {
  BACKUP_EXPORT_SOURCE_TYPE,
  BACKUP_MOVE_CODE_TAG,
  BACKUP_MOVE_SOURCE_TYPE,
  BACKUP_UNLOCK_CODE_TAG,
  hasBackupCodeSourceType,
  isBackupCodeVaultItem,
  isUserPromptCapturedVaultItem,
  normalizeRevealRefusalDetailCode,
  operatorOnlyMetadataChange,
  ROUTER_MINTED_SOURCE_TYPE,
  sanitizeRevealAuditItemId,
  stripBackupCodeProvenance,
} from "./provenance.js";
import { routerMintedEndpoint } from "./provider-credential-destination.js";
import { accessRequestCanBill, isProviderApiKeyItem } from "./provider-key.js";
import type { VaultItemReference } from "./references.js";
import { notifyVaultItemChanged, notifyVaultOpened, notifyVaultRequestEnded } from "./request-lifecycle.js";
import { matchesVaultSearchPattern, normalizeVaultSearchPattern } from "./search-pattern.js";
import {
  buildVaultMetadataSearchIndex,
  normalizeVaultSearchText,
  rankVaultMetadataSearch,
  type VaultMetadataSearchIndex,
  type VaultSearchMatchField,
  type VaultSearchMatchMode,
} from "./search-ranking.js";
import { VaultStore, type VaultItemImport, type VaultItemImportResult } from "./store.js";
import type {
  VaultAccessEvent,
  VaultAccessMode,
  VaultAccessRequest,
  VaultAccessRequestStatus,
  VaultAction,
  VaultActorRef,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultCapabilityGrant,
  VaultCapabilityId,
  VaultCapabilityRequest,
  VaultGrant,
  VaultItemKind,
  VaultItemMetadata,
  VaultItemProvenance,
  VaultPrincipalType,
  VaultRef,
  VaultStoredItem,
  VaultUseBinding,
  VaultUseLimits,
  VaultUsePolicy,
  VaultUseSession,
} from "./types.js";
import {
  normalizeVaultUseLimits,
  normalizeVaultUsePolicy,
  normalizeVaultUseTimeouts,
  resolveVaultUseBindingExpiry,
} from "./use-policy.js";
import { VaultUseSessionStore, type OpenedVaultUseSession, type VaultUseSessionBinding } from "./use-sessions.js";

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_MANAGEMENT_LIST_LIMIT = 50;
const MAX_MANAGEMENT_LIST_LIMIT = 100;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_ACCESS_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REDACTED_PLACEHOLDER = "[vault value redacted]";

const sessionOwnerId = (entry: {
  session: VaultUseSession;
  principalType?: VaultAuthorizationContext["principalType"];
}): string | undefined =>
  (entry.session.agentId ?? (entry.principalType === "harness" ? entry.session.principalId : undefined))
    ?.trim()
    .toLowerCase();

export class VaultAccessDeniedError extends Error {
  /**
   * The detail code the service recorded for this denial, e.g.
   * `binding_mismatch`, `policy_denied`, `binding_expired`.
   *
   * It used to go to the audit log ONLY, so every caller downstream could say
   * no more than "Vault access denied" (#608). An agent handed that has
   * nothing to act on and nothing true to tell the operator -- in the run that
   * prompted this, the agent's best available answer was "Player One bug", because
   * that genuinely was all it knew. Informing the agent beats adding mechanism.
   */
  readonly reason?: string;
  /**
   * Non-secret specifics naming what disagreed. Principals, projects and
   * consumers only: never capability material, binding ids or item contents.
   */
  readonly detail?: string;

  constructor(reason?: string, detail?: string) {
    super(reason ? `Vault access denied (${reason})${detail ? `: ${detail}` : ""}` : "Vault access denied");
    this.name = "VaultAccessDeniedError";
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * One reference, in the words a caller can act on.
 *
 * The 0.3.206 integration-3 probe was refused `item_in_use` while
 * `{"action":"sessions"}` answered `{"sessions":[]}` (abnormality 2): the two
 * idle use bindings its own runs had left held the item for up to fifteen
 * minutes, and the refusal listed bare `use-binding:<uuid>` reference ids. A
 * caller who trusts the empty session ledger has no way to learn either how
 * long the wait is or that a single call ends it.
 */
function describeVaultItemReference(reference: VaultItemReference): string {
  const parts = [`${reference.kind} ${reference.location || reference.referenceId}`];
  if (reference.idleExpiresAt !== undefined) {
    parts.push(`idle expiry ${new Date(reference.idleExpiresAt).toISOString()}`);
  }
  if (reference.absoluteExpiresAt !== undefined) {
    parts.push(`absolute expiry ${new Date(reference.absoluteExpiresAt).toISOString()}`);
  }
  if (reference.clearedBy) {
    parts.push(`cleared by ${reference.clearedBy}`);
  }
  return parts.join(", ");
}

export class VaultItemInUseError extends Error {
  readonly itemId: string;
  readonly references: VaultItemReference[];

  constructor(itemId: string, references: VaultItemReference[]) {
    const detail = references.map(describeVaultItemReference).join("; ");
    const hasUseBindings = references.some((reference) => reference.kind === "use-binding");
    super(
      `Vault item is still used by ${references.length} configured reference(s): ${detail}` +
        (hasUseBindings
          ? ". Delete with revokeBindings to revoke the idle use bindings and delete in one step; a binding with a live use session is never revoked that way."
          : ""),
    );
    this.name = "VaultItemInUseError";
    this.itemId = itemId;
    this.references = references;
  }
}

const CR_BYTE = 0x0d;
const LF_BYTE = 0x0a;

/**
 * Kinds whose values are always a single line: a trailing CR/LF from a key
 * file, shell output (`cat`, `echo`, `openssl`) or textarea paste is stripped
 * on write, and an embedded CR/LF is refused so it cannot break HTTP headers
 * or command arguments when substituted verbatim.
 */
const STRICT_SINGLE_LINE_VAULT_KINDS: ReadonlySet<VaultItemKind> = new Set(["api-key", "password"]);

/**
 * Kinds eligible for read-time trimming of a single legacy trailing CR, LF, or
 * CRLF (`api-key`, `password`, and single-line `secret-text`). Multi-line
 * kinds (`private-key`, `certificate`, `secure-note`, `oauth-bundle`,
 * `credential-bundle`) are never trimmed.
 */
const SINGLE_LINE_READ_TRIM_VAULT_KINDS: ReadonlySet<VaultItemKind> = new Set(["api-key", "password", "secret-text"]);

export type VaultInvalidMaterialReason = "empty_after_trim" | "multiline_not_allowed";

/**
 * Secret material refused at the Vault write boundary for its item kind. The
 * message names only the kind and rule, never any bytes of the secret.
 */
export class VaultInvalidMaterialError extends Error {
  readonly kind: VaultItemKind;
  readonly reason: VaultInvalidMaterialReason;

  constructor(kind: VaultItemKind, reason: VaultInvalidMaterialReason) {
    super(
      reason === "empty_after_trim"
        ? `Vault ${kind} values cannot be empty or contain only line breaks.`
        : `Vault ${kind} values must be a single line and cannot contain line breaks.`,
    );
    this.name = "VaultInvalidMaterialError";
    this.kind = kind;
    this.reason = reason;
  }
}

/**
 * Normalize and validate secret material for `kind` at the Vault write
 * boundary without decoding to a JS string or allocating an extra copy of the
 * secret bytes.
 *
 * - `api-key` and `password`: strip trailing CR/LF; refuse if nothing remains
 *   (when input was non-empty) or if any interior/leading CR/LF remains.
 * - `secret-text`: strip trailing CR/LF when the value is single-line (no
 *   interior/leading CR/LF), and refuse CR/LF-only input; keep multi-line
 *   `secret-text` values (such as pretty-printed JSON) byte-exact.
 * - All other kinds (`private-key`, `certificate`, `secure-note`,
 *   `oauth-bundle`, `credential-bundle`): returned untouched, byte-exact.
 */
export function normalizeVaultMaterialForKind(kind: VaultItemKind, material: Uint8Array): Uint8Array {
  const isStrictSingleLine = STRICT_SINGLE_LINE_VAULT_KINDS.has(kind);
  if (!isStrictSingleLine && kind !== "secret-text") {
    return material;
  }
  let end = material.length;
  while (end > 0 && (material[end - 1] === LF_BYTE || material[end - 1] === CR_BYTE)) {
    end -= 1;
  }
  if (material.length > 0 && end === 0) {
    throw new VaultInvalidMaterialError(kind, "empty_after_trim");
  }
  let hasInteriorLineBreak = false;
  for (let index = 0; index < end; index += 1) {
    const byte = material[index];
    if (byte === LF_BYTE || byte === CR_BYTE) {
      hasInteriorLineBreak = true;
      break;
    }
  }
  if (hasInteriorLineBreak) {
    if (isStrictSingleLine) {
      throw new VaultInvalidMaterialError(kind, "multiline_not_allowed");
    }
    return material;
  }
  return end === material.length ? material : material.subarray(0, end);
}

/**
 * Trim at most one trailing CR, LF, or CRLF when reading a single-line Vault
 * secret so existing items stored before write-time normalization reach
 * consumers cleanly without rewriting the stored bytes.
 *
 * - Eligible kinds: `api-key`, `password`, and single-line `secret-text`.
 * - Multi-line kinds (`private-key`, `certificate`, `secure-note`,
 *   `oauth-bundle`, `credential-bundle`) are returned untouched, byte-exact.
 * - Removes at most one trailing `\r\n`, `\n`, or `\r`, and only when
 *   non-empty single-line content precedes it (no interior or remaining CR/LF).
 *   Multi-line `secret-text`, legacy multi-line payloads, repeated trailing
 *   line breaks, newline-only payloads, and trailing spaces stay untouched.
 */
export function trimSingleLineVaultMaterialOnRead(kind: VaultItemKind, material: Buffer): Buffer {
  if (!SINGLE_LINE_READ_TRIM_VAULT_KINDS.has(kind)) {
    return material;
  }
  let end = material.length;
  if (end >= 2 && material[end - 2] === CR_BYTE && material[end - 1] === LF_BYTE) {
    end -= 2;
  } else if (end >= 1 && (material[end - 1] === LF_BYTE || material[end - 1] === CR_BYTE)) {
    end -= 1;
  } else {
    return material;
  }
  if (end === 0) {
    return material;
  }
  for (let index = 0; index < end; index += 1) {
    const byte = material[index];
    if (byte === LF_BYTE || byte === CR_BYTE) {
      return material;
    }
  }
  return material.subarray(0, end);
}

export interface VaultSearchResult {
  id: string;
  projectId?: string;
  accessMode: VaultAccessMode;
  creator: VaultActorRef;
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
  /** How the query's words must match one item (search-ranking.ts). Default `all`. */
  match?: VaultSearchMatchMode;
  /** A glob over the item's names (search-pattern.ts); an item must match it as well as the query. */
  pattern?: string;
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
  /** Only these items, by id: how a list of ids from elsewhere (the Activity tab's rows) gets its names in one call. */
  ids?: readonly string[];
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

export type VaultUseRequestResult = {
  status: "already-granted";
  binding: VaultUseBinding;
};

export type VaultAccessRequestResult =
  | { status: "already-granted"; grant: VaultGrant }
  | { status: "pending"; request: VaultAccessRequest };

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
  /** Test seam for the `vault-approval` transcript entries. */
  approvalEntryEmitters?: VaultApprovalEntryEmitters;
  /** Test seam for the flows a webhook grant is checked against; the gateway registers the real one. */
  flowWebhooks?: FlowWebhookLookup;
  /** Test seam for the flows a connected-account grant is checked against; the gateway registers the real one. */
  flowConnections?: FlowConnectionLookup;
};

function normalizedText(value: string): string {
  return normalizeVaultSearchText(value);
}

/** The last part of a folder's path, as one plain token for an audit row: letters, digits, dot, dash and underscore. */
function harnessAuditFolder(path: string): string {
  const last =
    path
      .split(/[\\/]+/u)
      .filter(Boolean)
      .pop() ?? "";
  return last.replace(/[^\p{L}\p{N}._-]+/gu, "_").slice(0, 60) || "-";
}

/** What a grant to a harness may carry: the file is a use, and discover is a use request's first step. */
const HARNESS_GRANT_ACTIONS: ReadonlySet<VaultAction> = new Set<VaultAction>(["discover", "use"]);

function actorFromContext(context: VaultAuthorizationContext): VaultActorRef {
  return {
    principalType: context.principalType === "agent" ? "agent" : context.principalType,
    principalId: context.agentId ?? context.principalId,
    projectId: context.projectId,
  };
}

function concreteAccessRequestActor(actor: VaultActorRef, role: "requester" | "target"): VaultActorRef {
  const principalId = actor.principalId?.trim() || undefined;
  const projectId = actor.projectId?.trim() || undefined;
  if (!projectId) {
    throw new Error("vault_access_request_project_required");
  }
  if (role === "requester") {
    if (actor.principalType !== "agent" || !principalId) {
      throw new Error("vault_access_request_requester_invalid");
    }
  } else if (actor.principalType === "agent" || actor.principalType === "harness") {
    if (!principalId) {
      throw new Error("vault_access_request_target_invalid");
    }
  } else if (actor.principalType === "integration") {
    // The one integration a request may name is a flow's webhook.
    if (!parseFlowWebhookPrincipalId(principalId)) {
      throw new Error("vault_access_request_target_invalid");
    }
  } else if (actor.principalType === "project") {
    if (!principalId) {
      throw new Error("vault_access_request_target_invalid");
    }
    if (principalId !== projectId) {
      throw new Error("vault_access_request_project_mismatch");
    }
  } else if (actor.principalType !== "trusted-agents") {
    throw new Error("vault_access_request_target_invalid");
  }
  return { principalType: actor.principalType, principalId, projectId };
}

const MAX_AUDIT_REASON_CHARS = 300;

/**
 * A deleter's reason as one plain audit line: control and format characters and line breaks become spaces, runs of
 * space collapse, and it is cut to 300 characters. Undefined when nothing readable is left.
 */
function auditReasonLine(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const flat = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!flat) {
    return undefined;
  }
  return flat.length <= MAX_AUDIT_REASON_CHARS
    ? flat
    : `${flat.slice(0, MAX_AUDIT_REASON_CHARS - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}

function isOperatorContext(context: VaultAuthorizationContext): boolean {
  return context.principalType === "operator" || context.operator === true;
}

/**
 * May this item's material enter model context through a `read` grant?
 *
 * Only a secure-note, and never one captured through a user_prompt secret
 * field: the user typed it there so the agent would not see it. Every read
 * decision in the service (the read itself, the access check, granting and
 * requesting read, the initial owner and project grants) asks this one
 * question, so a captured note cannot be made readable by any route.
 */
export function isModelReadableVaultItem(metadata: VaultItemMetadata): boolean {
  return metadata.kind === "secure-note" && !isUserPromptCapturedVaultItem(metadata);
}

/** OAuth bundles and OAuth client items require operator decisions for sharing changes. */
function isOperatorManagedOAuthItem(metadata: VaultItemMetadata): boolean {
  return metadata.kind === "oauth-bundle" || metadata.tags.some((tag) => tag.trim().toLowerCase() === "oauth-client");
}

/** Why a read is refused: the kind is use-only, or the item was captured write-only. */
function readDenialReason(metadata: VaultItemMetadata): "kind_use_only" | "captured_write_only" {
  return metadata.kind === "secure-note" ? "captured_write_only" : "kind_use_only";
}

function initialOwnerActions(metadata: VaultItemMetadata): VaultAction[] {
  return [
    "discover",
    "use",
    ...(isModelReadableVaultItem(metadata) ? (["read"] as const) : []),
    "manage",
    "share",
    "delete",
  ];
}

function initialRecipientActions(metadata: VaultItemMetadata): VaultAction[] {
  return ["discover", "use", ...(isModelReadableVaultItem(metadata) ? (["read"] as const) : [])];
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
    item.createdAt < cursor.createdAt || (item.createdAt === cursor.createdAt && item.id.localeCompare(cursor.id) < 0)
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
    [...(input.tags ?? [])].map(normalizeVaultSearchText).toSorted(),
    input.match ?? "all",
    normalizeVaultSearchText(input.pattern ?? ""),
  ]);
}

function encodeVaultSearchCursor(searchKey: string, match: RankedVaultSearchResult): string {
  return Buffer.from(JSON.stringify([searchKey, match.score, match.title, match.result.id]), "utf8").toString(
    "base64url",
  );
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

function compareVaultSearchResults(left: RankedVaultSearchResult, right: RankedVaultSearchResult): number {
  return (
    right.score - left.score || left.title.localeCompare(right.title) || left.result.id.localeCompare(right.result.id)
  );
}

function isVaultSearchResultAfterCursor(match: RankedVaultSearchResult, cursor: VaultSearchCursor): boolean {
  return (
    match.score < cursor.score ||
    (match.score === cursor.score && match.title.localeCompare(cursor.title) > 0) ||
    (match.score === cursor.score && match.title === cursor.title && match.result.id.localeCompare(cursor.id) > 0)
  );
}

const MAX_FLOW_CONNECTION_ACCESS_CACHE = 512;

function mergeFlowConnectionAccess(
  existing: FlowConnectionAccessLevel | undefined,
  next: FlowConnectionAccessLevel,
): FlowConnectionAccessLevel {
  if (!existing || existing === next) {
    return next;
  }
  if (existing === "readwrite" || next === "readwrite") {
    return "readwrite";
  }
  return "unknown";
}

export class VaultService {
  readonly #store: VaultStore;
  readonly #leases: VaultLeaseStore;
  readonly #useSessions: VaultUseSessionStore;
  readonly #referenceResolver?: VaultServiceOptions["referenceResolver"];
  readonly #approvalEntryEmitters?: VaultApprovalEntryEmitters;
  readonly #flowWebhooks?: FlowWebhookLookup;
  readonly #flowConnections?: FlowConnectionLookup;
  readonly #flowConnectionAccessCache = new Map<string, FlowConnectionAccessLevel>();
  readonly #index = new Map<string, IndexedItem>();
  /** Bumped by every change to the indexed items; see `generation`. */
  #generation = 0;
  #initialized = false;

  constructor(options: VaultServiceOptions) {
    this.#store = options.store;
    this.#leases = options.leases ?? new VaultLeaseStore();
    this.#useSessions = options.useSessions ?? new VaultUseSessionStore();
    this.#referenceResolver = options.referenceResolver;
    this.#approvalEntryEmitters = options.approvalEntryEmitters;
    this.#flowWebhooks = options.flowWebhooks;
    this.#flowConnections = options.flowConnections;
  }

  /**
   * The trigger's signing items under the ids the Vault holds them by now. A
   * flow names its item by the id it was written with, and a merge of duplicate
   * items leaves that id as a redirect to the survivor, which is what `getItem`
   * (and so the ingress and the item a request is raised on) follows. The store
   * owns that rule, so an id it cannot resolve stays as written and matches
   * nothing.
   */
  #withCurrentItemIds(facts: FlowWebhookFacts | null): FlowWebhookFacts | null {
    if (!facts) {
      return facts;
    }
    return {
      ...facts,
      signingItemIds: facts.signingItemIds.map((id) => this.#store.resolveItemId(id) ?? id),
    };
  }

  /**
   * Refuse a request for a flow webhook's grant unless the webhook exists, is
   * signed with exactly this item, and asks in the target's project, for `use`
   * alone. Run when the request is raised and again on approval, since the flow
   * may have changed in between; `checkFlowWebhookGrant` owns the rule.
   */
  async #requireFlowWebhookGrant(
    context: VaultAuthorizationContext,
    action: string,
    item: VaultStoredItem,
    request: { target: VaultActorRef; effect: "allow" | "deny"; actions: VaultAction[] },
  ): Promise<void> {
    const principal = parseFlowWebhookPrincipalId(request.target.principalId);
    if (!principal) {
      this.#deny(context, action, item.id, "flow_webhook_invalid");
    }
    const lookup = this.#flowWebhooks ?? registeredFlowWebhookLookup();
    if (!lookup) {
      this.#deny(context, action, item.id, "flow_webhook_lookup_unavailable");
    }
    const check = checkFlowWebhookGrant({
      facts: this.#withCurrentItemIds(await lookup(principal)),
      itemId: item.id,
      projectId: request.target.projectId,
      effect: request.effect,
      actions: request.actions,
    });
    if (!check.ok) {
      this.#deny(context, action, item.id, check.reason, check.detail);
    }
  }

  #withCurrentFlowConnectionItemIds(facts: FlowConnectionFacts | null): FlowConnectionFacts | null {
    if (!facts) {
      return facts;
    }
    const connectionItemIds = [...new Set(facts.connectionItemIds.map((id) => this.#store.resolveItemId(id) ?? id))];
    let connectionAdaptersByItemId: Record<string, string[]> | undefined;
    if (facts.connectionAdaptersByItemId) {
      const mergedAdapters = new Map<string, Set<string>>();
      for (const [id, adapters] of Object.entries(facts.connectionAdaptersByItemId)) {
        const resolved = this.#store.resolveItemId(id) ?? id;
        let bucket = mergedAdapters.get(resolved);
        if (!bucket) {
          bucket = new Set<string>();
          mergedAdapters.set(resolved, bucket);
        }
        for (const adapter of adapters) {
          bucket.add(adapter);
        }
      }
      connectionAdaptersByItemId = {};
      for (const [id, bucket] of mergedAdapters) {
        connectionAdaptersByItemId[id] = [...bucket];
      }
    }
    const accountAccessByItemId: Record<string, FlowConnectionAccessLevel> = {};
    for (const [id, access] of Object.entries(facts.accountAccessByItemId ?? {})) {
      const resolved = this.#store.resolveItemId(id) ?? id;
      accountAccessByItemId[resolved] = mergeFlowConnectionAccess(accountAccessByItemId[resolved], access);
    }
    return {
      ...facts,
      connectionItemIds,
      ...(connectionAdaptersByItemId ? { connectionAdaptersByItemId } : {}),
      accountAccessByItemId,
    };
  }

  #isActiveConnectedAccountItem(item: VaultStoredItem): boolean {
    const tags = item.metadata.tags ?? [];
    return (
      item.status === "active" &&
      item.metadata.kind === "oauth-bundle" &&
      isKnownConnectedAccountAdapter(item.metadata.provenance?.provider) &&
      !tags.includes("brokered-pending")
    );
  }

  #evictFlowConnectionAccessCache(itemId: string, keepVersion?: number): void {
    const prefix = `${itemId}:`;
    const keepKey = keepVersion === undefined ? undefined : `${itemId}:${keepVersion}`;
    for (const key of this.#flowConnectionAccessCache.keys()) {
      if (key.startsWith(prefix) && key !== keepKey) {
        this.#flowConnectionAccessCache.delete(key);
      }
    }
  }

  #cacheFlowConnectionAccess(itemId: string, version: number, access: FlowConnectionAccessLevel): void {
    this.#evictFlowConnectionAccessCache(itemId, version);
    const cacheKey = `${itemId}:${version}`;
    if (this.#flowConnectionAccessCache.has(cacheKey)) {
      this.#flowConnectionAccessCache.delete(cacheKey);
    } else if (this.#flowConnectionAccessCache.size >= MAX_FLOW_CONNECTION_ACCESS_CACHE) {
      const oldest = this.#flowConnectionAccessCache.keys().next().value;
      if (oldest !== undefined) {
        this.#flowConnectionAccessCache.delete(oldest);
      }
    }
    this.#flowConnectionAccessCache.set(cacheKey, access);
  }

  /**
   * Refuse a request for a flow's connected-account grant unless the flow's
   * live accepted build declares this active connected account in one of its
   * allowed projects, for discover/use only. Checked when raised and again
   * when approved so a deleted or changed flow cannot receive a stale grant.
   */
  async #requireFlowConnectionGrant(
    context: VaultAuthorizationContext,
    action: string,
    item: VaultStoredItem,
    request: { target: VaultActorRef; effect: "allow" | "deny"; actions: VaultAction[] },
  ): Promise<FlowConnectionAccessLevel> {
    const principal = parseFlowConnectionPrincipalId(request.target.principalId);
    if (!principal) {
      this.#deny(context, action, item.id, "flow_connection_invalid");
    }
    const lookup = this.#flowConnections ?? registeredFlowConnectionLookup();
    if (!lookup) {
      this.#deny(context, action, item.id, "flow_connection_lookup_unavailable");
    }
    const check = checkFlowConnectionGrant({
      facts: this.#withCurrentFlowConnectionItemIds(await lookup(principal)),
      itemId: item.id,
      itemIsConnectedAccount: this.#isActiveConnectedAccountItem(item),
      itemProvider: item.metadata.provenance?.provider,
      projectId: request.target.projectId,
      effect: request.effect,
      actions: request.actions,
    });
    if (!check.ok) {
      this.#deny(context, action, item.id, check.reason, check.detail);
    }
    return check.accountAccess;
  }

  async #lookupFlowConnectionAccess(
    target: VaultActorRef,
    itemId: string,
    options: { allowRemoteLookup: boolean } = { allowRemoteLookup: true },
  ): Promise<{ flow: string; access: FlowConnectionAccessLevel } | undefined> {
    const principal = target.principalType === "agent" ? parseFlowConnectionPrincipalId(target.principalId) : null;
    if (!principal) {
      return undefined;
    }
    const resolvedId = this.#store.resolveItemId(itemId) ?? itemId;
    const indexed = this.#index.get(resolvedId);
    if (!indexed || !this.#isActiveConnectedAccountItem(indexed.item)) {
      return undefined;
    }
    const cacheKey = `${resolvedId}:${indexed.item.currentVersion}`;
    const cached = this.#flowConnectionAccessCache.get(cacheKey);
    if (cached) {
      return { flow: principal.flowName, access: cached };
    }
    if (!options.allowRemoteLookup) {
      return { flow: principal.flowName, access: "unknown" };
    }
    const lookup = this.#flowConnections ?? registeredFlowConnectionLookup();
    if (!lookup) {
      return { flow: principal.flowName, access: "unknown" };
    }
    try {
      const facts = this.#withCurrentFlowConnectionItemIds(await lookup(principal));
      const access = facts?.accountAccessByItemId?.[resolvedId] ?? "unknown";
      // Cache only definitive account-level answers so an unresolved lookup
      // does not overwrite another flow sharing the same account.
      if (access === "readonly" || access === "readwrite") {
        this.#cacheFlowConnectionAccess(resolvedId, indexed.item.currentVersion, access);
      }
      return { flow: principal.flowName, access };
    } catch {
      return { flow: principal.flowName, access: "unknown" };
    }
  }

  /**
   * Put the pending request, or its decision, in the chat that raised it.
   *
   * Fire-and-forget by design: the bell notification and the Vault page are the
   * durable surfaces, and neither an access request nor an already-committed
   * decision may fail because a transcript write did.
   */
  #notifyApproval(params: {
    event: "requested" | "resolved";
    sessionKey: string | undefined;
    item: VaultStoredItem;
    request: VaultAccessRequest;
    decision?: "approve" | "deny";
    flowConnectionAccess?: FlowConnectionAccessLevel;
  }): void {
    const sessionKey = params.sessionKey?.trim();
    if (!sessionKey) {
      return;
    }
    const data = buildVaultApprovalEntryData({
      event: params.event,
      request: params.request,
      itemName: params.item.metadata.title,
      itemKind: params.item.metadata.kind,
      itemIsProviderKey: isProviderApiKeyItem(params.item.metadata),
      itemProjectId: params.item.projectId,
      ...(params.decision ? { decision: params.decision } : {}),
      ...(params.flowConnectionAccess ? { flowConnectionAccess: params.flowConnectionAccess } : {}),
    });
    const emitters = this.#approvalEntryEmitters;
    const payload = { sessionKey, data, ...(emitters ? { emitters } : {}) };
    if (params.event === "requested") {
      notifyVaultApprovalRequested(payload);
    } else {
      notifyVaultApprovalResolved(payload);
    }
  }

  async initialize(): Promise<void> {
    const status = await this.#store.getStatus();
    if (status.state !== "unlocked") {
      throw new Error(`Vault is locked: ${status.reason}`);
    }
    this.#index.clear();
    this.#flowConnectionAccessCache.clear();
    this.#generation += 1;
    for (const item of await this.#store.listItems()) {
      this.#indexItem(item);
    }
    this.#initialized = true;
    notifyVaultOpened();
  }

  async createItem(
    context: VaultAuthorizationContext,
    input: {
      metadata: VaultItemMetadata;
      material: Uint8Array;
      expiresAt?: number;
      accessMode?: VaultAccessMode;
      creator?: VaultActorRef;
      initialAccess?: "creator" | "project" | "none";
    },
  ): Promise<VaultStoredItem> {
    if (context.principalType === "integration") {
      this.#deny(context, "create", undefined, "role_excluded");
    }
    if (context.principalType === "agent") {
      this.#requireAgentSurface(context);
      if (!context.projectId) {
        this.#deny(context, "create", undefined, "project_required");
      }
    }
    const operator = isOperatorContext(context);
    const contextActor = actorFromContext(context);
    const creator: VaultActorRef = input.creator
      ? {
          ...input.creator,
          projectId: input.creator.projectId ?? context.projectId,
        }
      : contextActor;
    if (
      !operator &&
      (creator.principalType !== "agent" ||
        creator.principalId !== contextActor.principalId ||
        creator.projectId !== contextActor.projectId)
    ) {
      this.#deny(context, "create", undefined, "creator_override_denied");
    }
    if (!operator && input.accessMode === "operator-managed") {
      this.#deny(context, "create", undefined, "access_mode_denied");
    }
    // A gateway-made router key, and the one endpoint it is bound to, are written by the gateway alone.
    if (
      !operator &&
      (input.metadata.provenance?.sourceType?.trim() === ROUTER_MINTED_SOURCE_TYPE ||
        input.metadata.provenance?.boundEndpoint !== undefined)
    ) {
      this.#deny(context, "create", undefined, "provenance_source_fixed");
    }
    // Backup unlock and move codes are written exclusively by `mintBackupPassphrase` and `storeBackupMoveCode`.
    if (hasBackupCodeSourceType(input.metadata)) {
      this.#deny(context, "create", undefined, "provenance_source_fixed");
    }
    const material = normalizeVaultMaterialForKind(input.metadata.kind, input.material);
    const isOAuthItem =
      input.metadata.kind === "oauth-bundle" ||
      input.metadata.tags.some((tag) => tag.trim().toLowerCase() === "oauth-client");
    const defaultOperatorAccess = context.projectId && !isOAuthItem ? "project" : "none";
    const initialAccess =
      input.initialAccess ?? (creator.principalType === "agent" ? "creator" : defaultOperatorAccess);
    const created = await this.#store.createItem({
      metadata: input.metadata,
      material,
      expiresAt: input.expiresAt,
      projectId: context.projectId,
      accessMode: input.accessMode,
      creator,
    });
    if (creator.principalType === "agent" && creator.principalId) {
      this.#store.addGrant({
        itemId: created.id,
        principalType: "agent",
        principalId: creator.principalId,
        projectId: creator.projectId ?? created.projectId,
        actions: initialOwnerActions(created.metadata),
        createdBy: contextActor,
      });
    }
    if (initialAccess === "project" && created.projectId) {
      this.#store.addGrant({
        itemId: created.id,
        principalType: "project",
        principalId: created.projectId,
        projectId: created.projectId,
        actions: initialRecipientActions(created.metadata),
        createdBy: contextActor,
      });
    }
    const item = (await this.#store.getItem(created.id)) ?? created;
    this.#indexItem(item);
    this.#audit(context, "create", "allowed", item.id);
    return item;
  }

  /**
   * Every item with its current material and grants, one at a time, for a
   * secrets-ticked full backup (`backup/instance-vault.ts`). Operator only.
   * Platform-managed credentials are never yielded: the target keeps its own.
   * Each item read is audited as `backup_export`. The caller zeroes each
   * material buffer once it is written, and must not hold on to it.
   */
  async *exportItemsForBackup(
    context: VaultAuthorizationContext,
  ): AsyncGenerator<{ item: VaultStoredItem; material: Buffer; grants: VaultGrant[] }> {
    this.#requireOperator(context, "backup_export");
    await this.#ensureInitialized();
    const items = (await this.#store.listItems()).filter((item) => !isPlatformManagedVaultItem(item.metadata));
    for (const item of items) {
      const material = await this.#store.getMaterial(item.id);
      this.#audit(context, "backup_export", "allowed", item.id);
      yield { item, material, grants: this.#store.listGrants(item.id) };
    }
  }

  /**
   * A number that changes whenever an item is added, replaced, rotated,
   * re-labelled or removed, so a cache built from `listMaskableSecrets` knows
   * when to rebuild without reading the vault again.
   */
  get generation(): number {
    return this.#generation;
  }

  /**
   * Every item's maskable values (`maskable-values.ts`), for the gateway's own
   * tool-result mask (`agents/tool-result-mask.ts`) and nothing else: the
   * values never leave this process, never reach a model, a log or a caller
   * outside the gateway, and are only ever compared for an exact match. So this
   * is not an agent read: it takes no authorization context and writes no
   * per-item audit row (the backup export's `backup_export` row would record a
   * read on every rebuild). Platform-managed credentials are included, because
   * the mask exists for exactly those keys. A locked vault throws, and the
   * caller falls back to what it already knows.
   */
  async listMaskableSecrets(): Promise<Array<{ name: string; values: string[] }>> {
    await this.#ensureInitialized();
    const found: Array<{ name: string; values: string[] }> = [];
    for (const item of await this.#store.listItems()) {
      // One unreadable item (a corrupt row, a retired key) costs that item, not
      // the mask: the rest are still listed.
      let material: Buffer;
      try {
        material = await this.#readMaterial(item);
      } catch {
        continue;
      }
      try {
        const values = maskableSecretValues(item.metadata.kind, material.toString("utf8"));
        if (values.length > 0) {
          found.push({ name: item.metadata.title, values });
        }
      } finally {
        material.fill(0);
      }
    }
    return found;
  }

  /**
   * Restores one item from a backup under its source id (`VaultStore.importItem`).
   * Operator only; audited as `backup_import`, with `exists` or `managed` as
   * the detail when the item was left alone.
   */
  async importItemFromBackup(
    context: VaultAuthorizationContext,
    input: VaultItemImport,
  ): Promise<VaultItemImportResult> {
    this.#requireOperator(context, "backup_import");
    await this.#ensureInitialized();
    const result = await this.#store.importItem({
      ...input,
      metadata: stripBackupCodeProvenance(input.metadata),
      importedBy: input.importedBy ?? actorFromContext(context),
    });
    if (result.status === "imported") {
      this.#indexItem(result.item);
      this.#audit(context, "backup_import", "allowed", result.item.id);
    } else {
      this.#audit(context, "backup_import", "denied", input.id, result.status);
    }
    return result;
  }

  async replaceItem(
    context: VaultAuthorizationContext,
    itemId: string,
    input: { metadata: VaultItemMetadata; material: Uint8Array; expiresAt?: number },
  ): Promise<VaultStoredItem> {
    const current = await this.#itemOrDeny(itemId, context, "replace");
    this.#requireManagement(context, "manage", this.#store.listGrants(current.id), current.id);
    if (
      isPlatformSignInCustodyVaultItem(current.metadata) &&
      !PLATFORM_SIGN_IN_CUSTODY_MANAGEMENT_CONSUMERS.has(context.consumer)
    ) {
      this.#deny(context, "replace", current.id, "platform_sign_in_custody_fixed");
    }
    this.#requireMetadataTransition(context, "replace", current, input.metadata);
    const material = normalizeVaultMaterialForKind(input.metadata.kind, input.material);
    const item = await this.#store.replaceItem(current.id, { ...input, material });
    this.#indexItem(item);
    this.#leases.invalidateItem(current.id);
    this.#useSessions.invalidateItem(current.id);
    this.#audit(context, "replace", "allowed", current.id);
    notifyVaultItemChanged(current.id);
    return item;
  }

  async setItemEnabled(context: VaultAuthorizationContext, itemId: string, enabled: boolean): Promise<VaultStoredItem> {
    const current = await this.#store.getItem(itemId);
    if (!current || current.status === "deleted") {
      this.#deny(context, enabled ? "enable" : "disable", undefined, "not_visible");
    }
    this.#requireManagement(context, "manage", this.#store.listGrants(current.id), current.id);
    if (
      !enabled &&
      isPlatformSignInCustodyVaultItem(current.metadata) &&
      !PLATFORM_SIGN_IN_CUSTODY_MANAGEMENT_CONSUMERS.has(context.consumer)
    ) {
      this.#deny(context, "disable", current.id, "platform_sign_in_custody_fixed");
    }
    const item = await this.#store.setItemStatus(current.id, enabled ? "active" : "disabled");
    this.#indexItem(item);
    this.#leases.invalidateItem(current.id);
    this.#useSessions.invalidateItem(current.id);
    this.#audit(context, enabled ? "enable" : "disable", "allowed", current.id);
    notifyVaultItemChanged(current.id);
    return item;
  }

  async deleteItem(
    context: VaultAuthorizationContext,
    itemId: string,
    options: {
      force?: boolean;
      /**
       * Why, in the deleter's words: an agent's confirmed delete (`oc_vault` delete) gives one. The audit row has no
       * column of its own for it, so it goes in the row's detail (shown as its reason on the Vault's Activity), as one
       * plain line of at most 300 characters, after `forced: ` for a forced delete.
       */
      reason?: string;
    } = {},
  ): Promise<void> {
    const current = await this.#store.getItem(itemId);
    if (!current) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    const canonicalItemId = current.id;
    this.#requireManagement(context, "delete", this.#store.listGrants(canonicalItemId), canonicalItemId);
    if (options.force !== true) {
      let references: VaultItemReference[];
      try {
        references = await this.#collectItemReferences(current);
      } catch (error) {
        this.#audit(context, "delete", "error", canonicalItemId, "reference_check_failed");
        throw error;
      }
      if (references.length > 0) {
        this.#audit(context, "delete", "denied", canonicalItemId, "item_in_use");
        throw new VaultItemInUseError(canonicalItemId, references);
      }
      const lateBindings = this.#useBindingReferences(canonicalItemId);
      if (lateBindings.length > 0) {
        this.#audit(context, "delete", "denied", canonicalItemId, "item_in_use");
        throw new VaultItemInUseError(canonicalItemId, lateBindings);
      }
    }
    const itemRequests = this.#store.listAccessRequests({ itemId: canonicalItemId });
    if (!(await this.#store.deleteItem(canonicalItemId))) {
      this.#deny(context, "delete", undefined, "not_visible");
    }
    this.#index.delete(canonicalItemId);
    this.#evictFlowConnectionAccessCache(canonicalItemId);
    this.#generation += 1;
    if (isPlatformSignInCustodyVaultItem(current.metadata)) {
      bumpVaultManagedOidcClientSecretRevision();
    }
    this.#leases.invalidateItem(canonicalItemId);
    this.#useSessions.invalidateItem(canonicalItemId);
    const forced = options.force === true;
    const reason = auditReasonLine(options.reason);
    // Bounded again with its prefix, so the whole detail stays within the cap.
    const detail = reason ? auditReasonLine(forced ? `forced: ${reason}` : reason) : forced ? "forced" : undefined;
    this.#audit(context, "delete", "allowed", canonicalItemId, detail);
    notifyVaultItemChanged(canonicalItemId);
    for (const request of itemRequests) {
      await notifyVaultRequestEnded({
        kind: "access",
        requestId: request.id,
        status: request.status === "pending" ? "deleted" : request.status,
      });
    }
  }

  async listItemReferences(context: VaultAuthorizationContext, itemId: string): Promise<VaultItemReference[]> {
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
      /**
       * Grant scope. `undefined` keeps the default (agent grants land in the
       * item's home project); `null` is the operator-only explicit global
       * scope — the grant applies in every project, including future ones.
       */
      projectId?: string | null;
      effect?: "allow" | "deny";
      actions: VaultAction[];
      expiresAt?: number;
    },
    /**
     * How the grant reaches storage. Exists so approving an access request can
     * write the grant and the decision in ONE transaction (#603) without
     * duplicating any of the authorisation, normalisation, reuse or
     * cache-invalidation below -- all of which must still happen exactly as
     * they do for an ordinary grant. Defaults to a plain `addGrant`.
     */
    writeGrant?: (plan: Parameters<VaultStore["addGrant"]>[0]) => VaultGrant,
  ): Promise<VaultGrant> {
    const principalId = input.principalId?.trim() || undefined;
    const item = await this.#managedItemOrDeny(input.itemId, context, "grant");
    const grants = this.#store.listGrants(item.id);
    const operator = isOperatorContext(context);
    if (!operator) {
      this.#requireManagement(context, "share", grants, item.id);
      if (item.accessMode !== "owner-managed") {
        this.#deny(
          context,
          "grant",
          item.id,
          "operator_controlled",
          "Operator approval is required to share this item; use oc_vault with action access_request so the operator can review and approve it.",
        );
      }
      if (input.principalType === "agent" && parseFlowConnectionPrincipalId(principalId)) {
        this.#deny(context, "grant", item.id, "principal_operator_required");
      }
      if (isOperatorManagedOAuthItem(item.metadata)) {
        this.#deny(
          context,
          "grant",
          item.id,
          "oauth_operator_approval_required",
          "Operator approval is required to share this connected account; use oc_vault with action access_request so the operator can review and approve it.",
        );
      }
      if (!item.projectId || context.projectId !== item.projectId) {
        this.#deny(context, "grant", item.id, "cross_project_operator_required");
      }
      if (!(["agent", "project", "trusted-agents", "harness"] as VaultPrincipalType[]).includes(input.principalType)) {
        this.#deny(context, "grant", item.id, "principal_operator_required");
      }
    }
    const effect = input.effect ?? "allow";
    const actions = [...new Set(input.actions)];
    if (input.principalType === "harness" && !actions.every((action) => HARNESS_GRANT_ACTIONS.has(action))) {
      throw new Error(
        "A harness is granted discover and use only: it is handed a file, and reads, manages and shares nothing",
      );
    }
    if (
      effect === "allow" &&
      isModelReadableVaultItem(item.metadata) &&
      actions.some((action) => action === "manage" || action === "share" || action === "delete") &&
      !actions.includes("read")
    ) {
      actions.push("read");
    }
    if (effect === "allow" && actions.includes("read") && !isModelReadableVaultItem(item.metadata)) {
      throw new Error("Only secure-note items that were not captured through user_prompt may receive a read grant");
    }
    if (effect === "allow" && isPlatformSignInCustodyVaultItem(item.metadata)) {
      const allowedConsumers = item.metadata.provenance?.consumers ?? [];
      const principalId = input.principalId?.trim();
      const isOwningIntegrationUse =
        input.principalType === "integration" &&
        Boolean(principalId) &&
        allowedConsumers.includes(principalId!) &&
        actions.length === 1 &&
        actions[0] === "use";
      if (!isOwningIntegrationUse) {
        throw new Error(
          "Platform sign-in custody items may only be granted use access to their owning runtime integration",
        );
      }
    }
    // `null` is the operator-only explicit global scope (every project,
    // including future ones). A missing projectId keeps the old default:
    // agent grants land in the item's home project.
    const globalScope = input.projectId === null;
    let projectId = globalScope ? undefined : input.projectId?.trim() || undefined;
    if (input.principalType === "project") {
      projectId = principalId || projectId;
    } else if (
      !operator ||
      input.principalType === "agent" ||
      input.principalType === "main-agent" ||
      input.principalType === "harness"
    ) {
      if (!globalScope) {
        projectId ??= item.projectId;
      }
    }
    if (!operator && projectId !== item.projectId) {
      this.#deny(context, "grant", item.id, "cross_project_operator_required");
    }
    if (
      !operator &&
      (input.principalType === "agent" || input.principalType === "harness") &&
      (!principalId || !projectId)
    ) {
      this.#deny(context, "grant", item.id, "principal_required");
    }
    const existing = grants.find(
      (grant) =>
        grant.principalType === input.principalType &&
        grant.principalId === principalId &&
        grant.projectId === projectId &&
        grant.effect === effect &&
        grant.expiresAt === input.expiresAt &&
        actions.every((action) => grant.actions.includes(action)),
    );
    if (existing) {
      return existing;
    }
    const plan = {
      ...input,
      principalId,
      itemId: item.id,
      actions,
      projectId,
      effect,
      createdBy: actorFromContext(context),
    };
    const grant = writeGrant ? writeGrant(plan) : this.#store.addGrant(plan);
    await this.#refreshIndexedItem(item.id);
    this.#useSessions.invalidateItem(item.id);
    this.#audit(context, "grant", "allowed", item.id);
    return grant;
  }

  /**
   * Read an item's grants synchronously for an operator-owned boot migration
   * verification pass.
   */
  listItemGrantsSync(context: VaultAuthorizationContext, itemId: string): VaultGrant[] {
    this.#requireOperator(context, "grant_list", itemId);
    return this.#store.listGrants(itemId);
  }

  /**
   * Synchronously write an idempotent operator grant for an item already loaded
   * during a boot migration's async prepare step. Keeps the in-memory index,
   * active use sessions, and audit log consistent with `grantItem`.
   */
  grantPreparedItemSync(
    context: VaultAuthorizationContext,
    item: VaultStoredItem,
    input: {
      principalType: VaultPrincipalType;
      principalId?: string;
      projectId?: string | null;
      effect?: "allow" | "deny";
      actions: VaultAction[];
      expiresAt?: number;
    },
  ): VaultGrant {
    this.#requireOperator(context, "grant", item.id);
    const principalId = input.principalId?.trim() || undefined;
    const resolvedId = this.#store.resolveItemId(item.id);
    if (!resolvedId || resolvedId !== item.id) {
      this.#deny(context, "grant", item.id, "not_visible");
    }
    const effect = input.effect ?? "allow";
    const actions = [...new Set(input.actions)];
    if (input.principalType === "harness" && !actions.every((action) => HARNESS_GRANT_ACTIONS.has(action))) {
      throw new Error(
        "A harness is granted discover and use only: it is handed a file, and reads, manages and shares nothing",
      );
    }
    if (effect === "allow" && actions.includes("read") && !isModelReadableVaultItem(item.metadata)) {
      throw new Error("Only secure-note items that were not captured through user_prompt may receive a read grant");
    }
    const globalScope = input.projectId === null;
    let projectId = globalScope ? undefined : input.projectId?.trim() || undefined;
    if (input.principalType === "project") {
      projectId = principalId || projectId;
    } else if (
      input.principalType === "agent" ||
      input.principalType === "main-agent" ||
      input.principalType === "harness"
    ) {
      if (!globalScope) {
        projectId ??= item.projectId;
      }
    }
    const grants = this.#store.listGrants(item.id);
    const existing = grants.find(
      (grant) =>
        grant.principalType === input.principalType &&
        grant.principalId === principalId &&
        grant.projectId === projectId &&
        grant.effect === effect &&
        grant.expiresAt === input.expiresAt &&
        actions.every((action) => grant.actions.includes(action)),
    );
    if (existing) {
      return existing;
    }
    const grant = this.#store.addGrant({
      ...input,
      principalId,
      itemId: item.id,
      actions,
      projectId,
      effect,
      createdBy: actorFromContext(context),
    });
    this.#indexItem(item);
    this.#useSessions.invalidateItem(item.id);
    this.#audit(context, "grant", "allowed", item.id);
    return grant;
  }

  async revokeGrant(context: VaultAuthorizationContext, grantId: string): Promise<void> {
    const grant = this.#store.getGrant(grantId);
    if (!grant) {
      this.#deny(context, "revoke", undefined, "not_visible");
    }
    const item = await this.#managedItemOrDeny(grant.itemId, context, "revoke");
    if (!this.#canSelfRevokeAllowGrant(context, grant)) {
      this.#requireManagement(context, "share", this.#store.listGrants(grant.itemId), grant.itemId);
      if (!isOperatorContext(context)) {
        if (item.accessMode !== "owner-managed" || isOperatorManagedOAuthItem(item.metadata)) {
          this.#deny(
            context,
            "revoke",
            item.id,
            "operator_controlled",
            "Operator approval is required to revoke another recipient's grant on this item; you can still revoke your own allow grant.",
          );
        }
        if (!item.projectId || item.projectId !== context.projectId || grant.projectId !== item.projectId) {
          this.#deny(context, "revoke", item.id, "cross_project_operator_required");
        }
      }
    }
    this.#store.removeGrant(grant.id, actorFromContext(context));
    await this.#refreshIndexedItem(grant.itemId);
    this.#leases.invalidateItem(grant.itemId);
    this.#useSessions.invalidateItem(grant.itemId);
    this.#audit(context, "revoke", "allowed", grant.itemId);
  }

  /**
   * An agent may revoke an allow grant made to it (as its sole recipient) or
   * a single-agent allow grant produced by its own approved access request.
   * Revoking a single-agent allow grant only narrows access, so it needs
   * neither `share` authority nor operator confirmation even on
   * operator-managed or cross-project items.
   *
   * Deny grants are excluded because revoking a deny widens access. Broad
   * grants (`project`, `trusted-agents`) are excluded on both paths so one
   * agent cannot strip access from sibling agents. Sandboxed, passthrough,
   * harness and integration contexts are excluded.
   */
  #canSelfRevokeAllowGrant(context: VaultAuthorizationContext, grant: VaultGrant): boolean {
    if (grant.effect !== "allow") {
      return false;
    }
    if (context.principalType !== "agent" || context.sandboxed === true || context.passthrough === true) {
      return false;
    }
    const agentId = context.agentId?.trim() || context.principalId?.trim();
    if (!agentId) {
      return false;
    }
    const projectMatches = (projectId: string | undefined): boolean =>
      projectId === undefined || projectId === context.projectId;
    const isOwnRecipient =
      projectMatches(grant.projectId) &&
      ((grant.principalType === "agent" && Boolean(grant.principalId) && grant.principalId === agentId) ||
        (grant.principalType === "main-agent" && context.mainAgent === true));
    if (isOwnRecipient) {
      return true;
    }
    if (grant.principalType !== "agent" || !grant.principalId) {
      return false;
    }
    return this.#store
      .listApprovedAccessRequestsForGrant(grant.id)
      .some(
        (request) =>
          request.itemId === grant.itemId &&
          request.effect === "allow" &&
          request.requester.principalType === "agent" &&
          Boolean(request.requester.principalId) &&
          request.requester.principalId === agentId &&
          Boolean(request.requester.projectId) &&
          request.requester.projectId === context.projectId &&
          request.target.principalType === grant.principalType &&
          request.target.principalId === grant.principalId &&
          request.target.projectId === grant.projectId,
      );
  }

  /**
   * Remove every grant to a harness agent as a recipient, when the agent of that id is deleted, so a new agent
   * made under the same id never inherits them (security review of arc/ha-int, L15). The deletion is the
   * operator's act (`agents/agent-record/remove.ts`), so the record names the operator. Answers how many went.
   */
  async forgetHarnessRecipient(recipientId: string): Promise<number> {
    const id = recipientId.trim().toLowerCase();
    if (!id) {
      return 0;
    }
    const grants = this.#store.listGrantsForPrincipal("harness", id);
    for (const grant of grants) {
      this.#store.removeGrant(grant.id, {
        principalType: "operator",
        principalId: "agent-removal",
      });
      await this.#refreshIndexedItem(grant.itemId);
      this.#leases.invalidateItem(grant.itemId);
      this.#useSessions.invalidateItem(grant.itemId);
    }
    this.invalidateAgentSessions(id);
    return grants.length;
  }

  invalidateAgentSessions(agentId: string): number {
    const id = agentId.trim().toLowerCase();
    return id ? this.#useSessions.invalidateMatching((entry) => sessionOwnerId(entry) === id) : 0;
  }

  invalidateProjectSessions(scope: {
    projectIds?: readonly string[];
    agentId?: string;
    allProjects?: boolean;
  }): number {
    const agentId = scope.agentId?.trim().toLowerCase();
    const projects = new Set((scope.projectIds ?? []).map((id) => id.trim()).filter(Boolean));
    if ((scope.agentId !== undefined && !agentId) || (scope.allProjects ? !agentId : projects.size === 0)) {
      return 0;
    }
    return this.#useSessions.invalidateMatching((entry) => {
      const { session } = entry;
      if (
        !session.projectId ||
        (!scope.allProjects && !projects.has(session.projectId)) ||
        (agentId && sessionOwnerId(entry) !== agentId)
      ) {
        return false;
      }
      return !authorizeVaultAction(this.#store.listGrants(session.itemId), "use", {
        ...session,
        projectId: undefined,
        principalType: entry.principalType ?? (session.agentId ? "agent" : "harness"),
        mainAgent: entry.mainAgent,
        sandboxed: false,
        passthrough: false,
      });
    });
  }

  /**
   * Remove grants, active use bindings, and pending access requests for a deleted
   * flow principal (or all flows in a deleted workspace).
   */
  async forgetFlowPrincipals(input: {
    workspaceId: string;
    flowName?: string;
  }): Promise<{ grantsRemoved: number; bindingsRevoked: number; requestsCancelled: number }> {
    const result = this.#store.forgetFlowPrincipals(input);
    for (const itemId of result.touchedItemIds) {
      this.#leases.invalidateItem(itemId);
      this.#useSessions.invalidateItem(itemId);
      try {
        await this.#refreshIndexedItem(itemId);
      } catch {
        // Index refreshes on unlock; SQLite cleanup and in-memory invalidation already completed.
      }
    }
    for (const requestId of result.cancelledRequestIds) {
      await notifyVaultRequestEnded({ kind: "access", requestId, status: "cancelled" });
    }
    return {
      grantsRemoved: result.grantsRemoved,
      bindingsRevoked: result.bindingsRevoked,
      requestsCancelled: result.requestsCancelled,
    };
  }

  async listItemGrants(context: VaultAuthorizationContext, itemId: string): Promise<VaultGrant[]> {
    const item = await this.#managedItemOrDeny(itemId, context, "grant_list");
    const grants = this.#store.listGrants(item.id);
    this.#requireManagement(context, "share", grants, item.id);
    this.#audit(context, "grant_list", "allowed", item.id);
    return grants;
  }

  async setItemAccessMode(
    context: VaultAuthorizationContext,
    itemId: string,
    accessMode: VaultAccessMode,
  ): Promise<VaultStoredItem> {
    this.#requireOperator(context, "access_mode", itemId);
    const item = await this.#managedItemOrDeny(itemId, context, "access_mode");
    if (isPlatformSignInCustodyVaultItem(item.metadata) && accessMode !== "operator-managed") {
      this.#deny(context, "access_mode", item.id, "operator_controlled");
    }
    const updated = await this.#store.setItemAccessMode(item.id, accessMode, actorFromContext(context));
    this.#indexItem(updated);
    this.#leases.invalidateItem(item.id);
    this.#useSessions.invalidateItem(item.id);
    this.#audit(context, "access_mode", "allowed", item.id, accessMode);
    return updated;
  }

  async requestAccess(
    context: VaultAuthorizationContext,
    input: {
      itemId: string;
      target?: VaultActorRef;
      effect?: "allow" | "deny";
      actions: VaultAction[];
      reason?: string;
    },
  ): Promise<VaultAccessRequestResult> {
    this.#requireAgentSurface(context);
    // Share the visibility gate with every other agent surface. Checking only
    // `status` here let an expired item keep answering `already-granted` off its
    // surviving grant rows, while search hid it and exec refused it (#316).
    const item = await this.#itemOrDeny(input.itemId, context, "access_request");
    if (!context.projectId) {
      this.#deny(context, "access_request", item.id, "project_required");
    }
    const requester = concreteAccessRequestActor(actorFromContext(context), "requester");
    const target = concreteAccessRequestActor(
      input.target
        ? {
            ...input.target,
            projectId: input.target.projectId ?? context.projectId,
          }
        : {
            principalType: "agent",
            principalId: context.agentId ?? context.principalId,
            projectId: context.projectId,
          },
      "target",
    );
    if (
      !(["agent", "project", "trusted-agents", "harness", "integration"] as VaultPrincipalType[]).includes(
        target.principalType,
      )
    ) {
      this.#deny(context, "access_request", item.id, "principal_operator_required");
    }
    const grants = this.#store.listGrants(item.id);
    const targetsFlowConnection =
      target.principalType === "agent" && parseFlowConnectionPrincipalId(target.principalId) !== null;
    if (!context.mainAgent) {
      const ownAgentId = context.agentId ?? context.principalId;
      const targetsSelf =
        target.principalType === "agent" && target.principalId === ownAgentId && target.projectId === context.projectId;
      const targetsOwnProject =
        target.principalType === "project" &&
        target.principalId === context.projectId &&
        target.projectId === context.projectId;
      // A flow webhook in the asker's own project; `#requireFlowWebhookGrant`
      // below checks it is that project's webhook, signed with this item.
      const targetsOwnFlowWebhook = target.principalType === "integration" && target.projectId === context.projectId;
      // A flow in the asker's own project; `#requireFlowConnectionGrant` below
      // checks the live build declares this connected account in that project.
      const targetsOwnFlowConnection = targetsFlowConnection && target.projectId === context.projectId;
      const ownsSharing = authorizeVaultAction(grants, "share", context);
      if (!targetsSelf && !targetsOwnProject && !targetsOwnFlowWebhook && !targetsOwnFlowConnection && !ownsSharing) {
        this.#deny(context, "access_request", item.id, "request_target_denied");
      }
    }
    if (input.actions.length === 0) {
      throw new Error("Vault access request requires an action");
    }
    if (target.principalType === "harness" && !input.actions.every((action) => HARNESS_GRANT_ACTIONS.has(action))) {
      throw new Error(
        "A harness is granted discover and use only: it is handed a file, and reads, manages and shares nothing",
      );
    }
    if (target.principalType === "integration") {
      await this.#requireFlowWebhookGrant(context, "access_request", item, {
        target,
        effect: input.effect ?? "allow",
        actions: input.actions,
      });
    }
    let flowConnectionAccess: FlowConnectionAccessLevel | undefined;
    if (targetsFlowConnection) {
      flowConnectionAccess = await this.#requireFlowConnectionGrant(context, "access_request", item, {
        target,
        effect: input.effect ?? "allow",
        actions: input.actions,
      });
      if (flowConnectionAccess === "readonly" || flowConnectionAccess === "readwrite") {
        this.#cacheFlowConnectionAccess(item.id, item.currentVersion, flowConnectionAccess);
      }
    }
    if (input.actions.includes("read") && !isModelReadableVaultItem(item.metadata)) {
      throw new Error("Only secure-note items that were not captured through user_prompt may receive a read grant");
    }
    const effect = input.effect ?? "allow";
    const existing = grants.find(
      (grant) =>
        grant.principalType === target.principalType &&
        grant.principalId === target.principalId &&
        grant.projectId === target.projectId &&
        grant.effect === effect &&
        input.actions.every((action) => grant.actions.includes(action)) &&
        (grant.expiresAt === undefined || grant.expiresAt > Date.now()),
    );
    if (existing) {
      return { status: "already-granted", grant: existing };
    }
    const pending = this.#store
      .listAccessRequests({ itemId: item.id, status: "pending" })
      .find(
        (request) =>
          (targetsFlowConnection ||
            (request.requester.principalType === requester.principalType &&
              request.requester.principalId === requester.principalId &&
              request.requester.projectId === requester.projectId)) &&
          request.target.principalType === target.principalType &&
          request.target.principalId === target.principalId &&
          request.target.projectId === target.projectId &&
          request.effect === effect &&
          JSON.stringify(request.actions) === JSON.stringify([...new Set(input.actions)]),
      );
    const request =
      pending ??
      this.#store.addAccessRequest({
        itemId: item.id,
        requester,
        target,
        effect,
        actions: input.actions,
        reason: input.reason,
        expiresAt: Date.now() + DEFAULT_ACCESS_REQUEST_TTL_MS,
        ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
      });
    if (pending && context.sessionKey) {
      // Latest chat wins. Deduplication merges an identical repeat onto the
      // existing pending row, so without this the decision would resume
      // whichever chat happened to ask first rather than the one now waiting.
      this.#store.setAccessRequestSessionKey(pending.id, context.sessionKey);
    }
    this.#audit(context, "access_request", "allowed", item.id, pending ? "pending" : request.id);
    this.#notifyApproval({
      event: "requested",
      sessionKey: context.sessionKey,
      item,
      request,
      ...(flowConnectionAccess ? { flowConnectionAccess } : {}),
    });
    return { status: "pending", request };
  }

  /**
   * The operator's request queue, each row carrying its item's title so the
   * Requests page can say what a request is for without opening the item
   * (#753 C). Read from the metadata index; a row whose item is not indexed
   * carries no title and the page falls back to the id.
   */
  async listAccessRequests(
    context: VaultAuthorizationContext,
    input: { itemId?: string; projectId?: string; status?: VaultAccessRequestStatus } = {},
  ): Promise<
    Array<
      VaultAccessRequest & {
        itemTitle?: string;
        itemProjectId?: string;
        canBill?: true;
        flowConnection?: { flow: string; access: FlowConnectionAccessLevel };
      }
    >
  > {
    this.#requireOperator(context, "access_request_list");
    const requests = this.#store.listAccessRequests({
      itemId: input.itemId,
      requesterProjectId: input.projectId,
      status: input.status,
    });
    this.#audit(context, "access_request_list", "allowed");
    return await Promise.all(
      requests.map(async (request) => {
        const indexedItem = this.#index.get(request.itemId)?.item;
        const metadata = indexedItem?.metadata;
        const itemProjectId = indexedItem?.projectId?.trim() || undefined;
        // A waiting request to use a provider API key says it can bill, as its
        // chat card does; a decided one carries no such note.
        const canBill =
          request.status === "pending" && metadata && accessRequestCanBill(request, isProviderApiKeyItem(metadata));
        const flowConnection = await this.#lookupFlowConnectionAccess(request.target, request.itemId, {
          allowRemoteLookup: request.status === "pending",
        });
        return {
          ...request,
          ...(metadata?.title ? { itemTitle: metadata.title } : {}),
          ...(itemProjectId ? { itemProjectId } : {}),
          ...(canBill ? { canBill: true as const } : {}),
          ...(flowConnection ? { flowConnection } : {}),
        };
      }),
    );
  }

  async listOwnAccessRequests(
    context: VaultAuthorizationContext,
    options?: VaultAccessRequestStatus | { status?: VaultAccessRequestStatus; itemId?: string },
  ): Promise<VaultAccessRequest[]> {
    this.#requireAgentSurface(context);
    const actor = actorFromContext(context);
    const filter = typeof options === "string" ? { status: options } : (options ?? {});
    const rawItemId = filter.itemId?.trim();
    const itemId = rawItemId ? (this.#store.resolveItemId(rawItemId) ?? rawItemId) : undefined;
    const requests = this.#store
      .listAccessRequests({ itemId, requesterProjectId: actor.projectId, status: filter.status })
      .filter(
        (request) =>
          request.requester.principalType === actor.principalType &&
          request.requester.principalId === actor.principalId &&
          request.requester.projectId === actor.projectId,
      );
    this.#audit(context, "access_request_own_list", "allowed", itemId);
    return requests;
  }

  /**
   * Cancel a pending access request on behalf of the agent that raised it.
   *
   * Matches the requester by the same `(principalType, principalId, projectId)`
   * tuple as `listOwnAccessRequests` and fails closed with `not_visible` for
   * unknown or non-owned requests. Never modifies an already-decided or expired
   * request.
   */
  async cancelAccessRequest(
    context: VaultAuthorizationContext,
    requestId: string,
    input: { reason?: string } = {},
  ): Promise<VaultAccessRequest> {
    this.#requireAgentSurface(context);
    if (context.principalType !== "agent") {
      this.#deny(context, "access_request_cancel", undefined, "role_excluded");
    }
    const actor = actorFromContext(context);
    const request = this.#store.getAccessRequest(requestId);
    const isRequester =
      request !== undefined &&
      request.requester.principalType === actor.principalType &&
      Boolean(actor.principalId) &&
      request.requester.principalId === actor.principalId &&
      Boolean(actor.projectId) &&
      request.requester.projectId === actor.projectId;
    if (!isRequester) {
      this.#deny(context, "access_request_cancel", undefined, "not_visible");
    }
    if (request.status !== "pending") {
      this.#audit(
        context,
        "access_request_cancel",
        request.status === "cancelled" ? "allowed" : "denied",
        request.itemId,
        request.status === "cancelled" ? request.id : `already_${request.status}`,
      );
      await notifyVaultRequestEnded({ kind: "access", requestId: request.id, status: request.status });
      return request;
    }
    const cancelled = this.#store.decideAccessRequest({
      id: request.id,
      status: "cancelled",
      decidedBy: actor,
      decisionReason: input.reason,
    });
    if (!cancelled) {
      this.#deny(context, "access_request_cancel", undefined, "not_visible");
    }
    this.#audit(
      context,
      "access_request_cancel",
      cancelled.status === "cancelled" ? "allowed" : "denied",
      request.itemId,
      cancelled.status === "cancelled" ? cancelled.id : `already_${cancelled.status}`,
    );
    await notifyVaultRequestEnded({ kind: "access", requestId: cancelled.id, status: cancelled.status });
    return cancelled;
  }

  async decideAccessRequest(
    context: VaultAuthorizationContext,
    requestId: string,
    input: { decision: "approve" | "deny"; reason?: string },
  ): Promise<VaultAccessRequest> {
    this.#requireOperator(context, "access_request_decide");
    const request = this.#store.getAccessRequest(requestId);
    if (!request) {
      this.#deny(context, "access_request_decide", undefined, "not_visible");
    }
    if (request.status !== "pending") {
      await notifyVaultRequestEnded({ kind: "access", requestId: request.id, status: request.status });
      return request;
    }
    const item = await this.#store.getItem(request.itemId);
    if (!item || item.status !== "active") {
      this.#deny(context, "access_request_decide", request.itemId, "item_inactive");
    }
    if (input.decision === "deny") {
      const denied = this.#store.decideAccessRequest({
        id: request.id,
        status: "denied",
        decidedBy: actorFromContext(context),
        decisionReason: input.reason,
      });
      if (!denied) {
        this.#deny(context, "access_request_decide", item.id, "not_visible");
      }
      const deniedFlowConnection = await this.#lookupFlowConnectionAccess(denied.target, item.id, {
        allowRemoteLookup: true,
      });
      this.#audit(context, "access_request_deny", "allowed", item.id, request.id);
      this.#notifyApproval({
        event: "resolved",
        sessionKey: this.#store.getAccessRequestSessionKey(request.id),
        item,
        request: denied,
        decision: "deny",
        ...(deniedFlowConnection ? { flowConnectionAccess: deniedFlowConnection.access } : {}),
      });
      await notifyVaultRequestEnded({ kind: "access", requestId: denied.id, status: denied.status });
      return denied;
    }
    concreteAccessRequestActor(request.requester, "requester");
    const target = concreteAccessRequestActor(request.target, "target");
    if (target.principalType === "integration") {
      // Checked again against the flow as it is now: it may have been edited,
      // rebuilt or deleted since the request was raised.
      await this.#requireFlowWebhookGrant(context, "access_request_decide", item, {
        target,
        effect: request.effect,
        actions: request.actions,
      });
    }
    let flowConnectionAccess: FlowConnectionAccessLevel | undefined;
    if (target.principalType === "agent" && parseFlowConnectionPrincipalId(target.principalId)) {
      flowConnectionAccess = await this.#requireFlowConnectionGrant(context, "access_request_decide", item, {
        target,
        effect: request.effect,
        actions: request.actions,
      });
    }
    // The grant and the decision commit together (#603). Previously the grant
    // was written first and the decision second, so a failure between them left
    // a live grant attached to a row the Vault UI still showed as pending --
    // the two halves disagreeing in the direction that hands out access.
    //
    // `grantItem` still owns every authorisation check, the normalisation, the
    // reuse short-circuit and the cache invalidation; only the storage write is
    // swapped. When it reuses an existing grant it never calls the writer, so
    // `decidedInGrantWrite` stays unset and the decision is written on its own
    // below -- correct, because no new authority was created in that case.
    let decidedInGrantWrite: VaultAccessRequest | undefined;
    const grant = await this.grantItem(
      context,
      {
        itemId: item.id,
        principalType: target.principalType,
        principalId: target.principalId,
        projectId: target.projectId,
        effect: request.effect,
        actions: request.actions,
      },
      (plan) => {
        const result = this.#store.approveAccessRequest({
          id: request.id,
          decidedBy: actorFromContext(context),
          decisionReason: input.reason,
          grant: plan,
        });
        if (!result) {
          this.#deny(context, "access_request_decide", item.id, "not_visible");
        }
        decidedInGrantWrite = result.request;
        return result.grant;
      },
    );
    const approved =
      decidedInGrantWrite ??
      this.#store.decideAccessRequest({
        id: request.id,
        status: "approved",
        decidedBy: actorFromContext(context),
        decisionReason: input.reason,
        grantId: grant.id,
      });
    if (!approved) {
      this.#deny(context, "access_request_decide", item.id, "not_visible");
    }
    this.#audit(context, "access_request_approve", "allowed", item.id, request.id);
    // After the grant and the decision are durable, never inside them: a queue
    // write must not hold a Vault write open, and a delivery failure must not
    // undo an approval the operator has already made.
    this.#notifyApproval({
      event: "resolved",
      sessionKey: this.#store.getAccessRequestSessionKey(request.id),
      item,
      request: approved,
      decision: "approve",
      ...(flowConnectionAccess ? { flowConnectionAccess } : {}),
    });
    await notifyVaultRequestEnded({ kind: "access", requestId: approved.id, status: approved.status });
    return approved;
  }

  async listAccessEvents(
    context: VaultAuthorizationContext,
    input: { itemId?: string; limit?: number } = {},
  ): Promise<VaultAccessEvent[]> {
    if (!isOperatorContext(context)) {
      if (!input.itemId) {
        this.#deny(context, "access_history", undefined, "item_required");
      }
      const item = await this.#managedItemOrDeny(input.itemId, context, "access_history");
      this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    }
    const events = this.#store.listAccessEvents(input);
    this.#audit(context, "access_history", "allowed", input.itemId);
    return events;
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
    if (isPlatformSignInCustodyVaultItem(item.metadata)) {
      this.#deny(context, "binding_create", item.id, "platform_sign_in_custody_fixed");
    }
    const binding = this.#store.addUseBinding({ ...input, itemId: item.id });
    await this.#refreshIndexedItem(item.id);
    this.#audit(context, "binding_create", "allowed", item.id, binding.id);
    return binding;
  }

  async listItemUseBindings(context: VaultAuthorizationContext, itemId: string): Promise<VaultUseBinding[]> {
    const item = await this.#managedItemOrDeny(itemId, context, "binding_list");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const bindings = this.#store.listUseBindings({ itemId: item.id });
    this.#audit(context, "binding_list", "allowed", item.id);
    return bindings;
  }

  async listAvailableUseBindings(context: VaultAuthorizationContext, itemId: string): Promise<VaultUseBinding[]> {
    this.#requireAgentSurface(context);
    const item = await this.#itemOrDeny(itemId, context, "binding_available");
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, "discover", context)) {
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

  async getAvailableUseBinding(context: VaultAuthorizationContext, bindingId: string): Promise<VaultUseBinding> {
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
    if (!authorizeVaultAction(grants, "discover", context) || !authorizeVaultAction(grants, "use", context)) {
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
    if (!authorizeVaultAction(grants, "discover", context)) {
      this.#deny(context, "use_request", undefined, "not_visible");
    }
    if (!authorizeVaultAction(grants, "use", context)) {
      this.#deny(context, "use_request", item.id, "policy_denied");
    }
    const policy = normalizeVaultUsePolicy(input.policy);
    const limits = normalizeVaultUseLimits(input.limits);
    const timeouts = normalizeVaultUseTimeouts(input);
    // A harness's use binding is its own, so an agent that shares the harness's
    // name never matches it (`vaultPrincipalMatches`).
    const principalType = context.principalType === "harness" ? ("harness" as const) : ("agent" as const);
    const principalId = context.agentId ?? context.principalId;
    const candidate = this.#store.listUseBindings({ itemId: item.id, activeOnly: true }).find(
      (binding) =>
        vaultPrincipalMatches(binding, context) &&
        binding.projectId === context.projectId &&
        binding.consumer === context.consumer &&
        binding.purpose === context.purpose &&
        samePolicy(binding.policy, policy) &&
        sameLimits(binding.limits, limits) &&
        binding.idleTimeoutMs === timeouts.idleTimeoutMs &&
        binding.absoluteTimeoutMs === timeouts.absoluteTimeoutMs &&
        // A binding that can no longer grant the full absolute timeout is not
        // reused: `openUseSession` clamps the session by the binding's
        // remaining life, so reusing an aged one would hand a long background
        // command a session shorter than the one it gets today. Minting is a
        // single row, and the caller cannot tell the difference. Bindings with
        // no expiry (every shape but `command`) are unaffected and still reuse.
        (binding.expiresAt === undefined || binding.expiresAt - Date.now() >= timeouts.absoluteTimeoutMs),
    );
    if (candidate) {
      this.#audit(context, "use_request", "allowed", item.id, "already_granted");
      return { status: "already-granted", binding: candidate };
    }
    const binding = this.#store.addUseBinding({
      itemId: item.id,
      projectId: context.projectId,
      principalType,
      principalId,
      consumer: context.consumer,
      purpose: context.purpose,
      policy,
      limits,
      ...timeouts,
    });
    await this.#refreshIndexedItem(item.id);
    this.#audit(context, "use_request", "allowed", item.id, "auto_bound");
    return { status: "already-granted", binding };
  }

  async revokeUseBinding(context: VaultAuthorizationContext, bindingId: string): Promise<VaultUseBinding> {
    const existing = this.#store.getUseBinding(bindingId);
    if (!existing) {
      this.#deny(context, "binding_revoke", undefined, "not_visible");
    }
    const item = await this.#managedItemOrDeny(existing.itemId, context, "binding_revoke");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const binding = this.#store.revokeUseBinding(bindingId);
    if (!binding) {
      this.#deny(context, "binding_revoke", undefined, "not_visible");
    }
    await this.#refreshIndexedItem(item.id);
    this.#useSessions.invalidateBinding(binding.id);
    this.#audit(context, "binding_revoke", "allowed", item.id, binding.id);
    return binding;
  }

  /**
   * Revoke every active use binding on an item that no live session is holding.
   *
   * The one step between "I want this item gone" and a delete that succeeds.
   * A binding whose session is still open is never revoked here -- that would
   * pull a credential out from under a running command -- so it survives, is
   * returned, and the delete that follows still refuses and names it.
   */
  async revokeIdleUseBindings(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<{ revoked: VaultUseBinding[]; keptForLiveSessions: VaultUseBinding[] }> {
    const item = await this.#managedItemOrDeny(itemId, context, "binding_revoke");
    this.#requireManagement(context, "share", this.#store.listGrants(item.id), item.id);
    const liveBindingIds = new Set(this.#useSessions.list().map((session) => session.bindingId));
    const revoked: VaultUseBinding[] = [];
    const keptForLiveSessions: VaultUseBinding[] = [];
    for (const binding of this.#store.listUseBindings({ itemId: item.id, activeOnly: true })) {
      if (liveBindingIds.has(binding.id)) {
        keptForLiveSessions.push(binding);
        continue;
      }
      const result = this.#store.revokeUseBinding(binding.id);
      if (!result) {
        continue;
      }
      this.#useSessions.invalidateBinding(binding.id);
      this.#audit(context, "binding_revoke", "allowed", item.id, binding.id);
      revoked.push(result);
    }
    if (revoked.length > 0) {
      await this.#refreshIndexedItem(item.id);
    }
    return { revoked, keptForLiveSessions };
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
      principalType: context.principalType,
      mainAgent: context.mainAgent,
      bindingId: binding.id,
      itemId: item.id,
      itemVersion: item.currentVersion,
      policyEpoch: item.policyEpoch,
      bindingRevision: binding.revision,
      absoluteTimeoutMs,
      idleTimeoutMs,
      // The TTL above is measured against the clock read on the line that
      // computed it; the binding's expiry goes down as well so the session is
      // stamped against the store's own, later read and cannot land past it.
      bindingExpiresAt: binding.expiresAt,
    });
    // Opening a session is the broker taking up the binding: it restarts the
    // binding's idle clock, exactly as each later authorization does.
    this.#store.touchUseBinding(binding.id);
    this.#audit(context, "session_open", "allowed", item.id, opened.session.id);
    return { ...opened, binding };
  }

  async authorizeUseSession(
    capability: string,
    context: VaultAuthorizationContext,
  ): Promise<VaultAuthorizedUseSession> {
    this.#requireAgentSurface(context);
    const session = this.#useSessions.authorize(capability, this.#sessionBinding(context));
    const binding = await this.#activeUseBindingOrDeny(session.bindingId, context, "session_authorize");
    const item = await this.#itemOrDeny(session.itemId, context, "session_authorize");
    if (
      binding.itemId !== item.id ||
      item.currentVersion !== session.itemVersion ||
      item.policyEpoch !== session.policyEpoch ||
      binding.revision !== session.bindingRevision ||
      !authorizeVaultAction(this.#store.listGrants(item.id), "use", context)
    ) {
      this.#useSessions.invalidateSession(session.id);
      this.#deny(context, "session_authorize", item.id, "session_stale");
    }
    const material = await this.#readMaterial(item, session.itemVersion);
    // The broker authorizing a request is the binding's use: stamp it after the
    // checks above have already found the binding active, never before.
    this.#store.touchUseBinding(binding.id);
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
    if (!session) {
      return false;
    }
    const released = this.#useSessions.release(sessionId, {
      principalId: context.principalId,
      sessionKey: context.sessionKey,
      agentId: context.agentId,
      projectId: context.projectId,
      runtimeIdentity: context.runtimeIdentity,
      consumer: session.consumer,
      purpose: session.purpose,
    });
    this.#audit(context, "session_release", released ? "allowed" : "denied", session.itemId, session.id);
    return released;
  }

  async listUseSessions(context: VaultAuthorizationContext): Promise<VaultUseSession[]> {
    this.#requireManagement(context, "manage", []);
    const sessions = this.#useSessions.list();
    this.#audit(context, "session_list", "allowed");
    return sessions;
  }

  async revokeUseSession(context: VaultAuthorizationContext, sessionId: string): Promise<VaultUseSession | undefined> {
    this.#requireManagement(context, "manage", []);
    const normalizedId = sessionId.trim();
    if (!normalizedId) {
      this.#deny(context, "session_revoke", undefined, "session_required");
    }
    const session = this.#useSessions.list().find((candidate) => candidate.id === normalizedId);
    if (!session) {
      return undefined;
    }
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

  async getManagedItem(context: VaultAuthorizationContext, itemId: string): Promise<VaultStoredItem> {
    const item = await this.#managedItemOrDeny(itemId, context, "item_get");
    this.#requireManagement(context, "manage", this.#store.listGrants(item.id), item.id);
    this.#audit(context, "item_get", "allowed", item.id);
    return item;
  }

  /**
   * Read one exact operator-managed credential for a server-owned validation
   * step before an integration grant exists. This is deliberately narrower
   * than the agent/use surfaces: it requires management authority, returns no
   * metadata discovery surface, and records the validation read in the audit.
   */
  async readManagedMaterialForValidation(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    this.#requireOperator(context, "credential_validation_read", itemId);
    const item = await this.#managedItemOrDeny(itemId, context, "credential_validation_read");
    this.#requireManagement(context, "manage", this.#store.listGrants(item.id), item.id);
    const value = await this.#readMaterial(item);
    this.#audit(context, "credential_validation_read", "allowed", item.id);
    return value;
  }

  /**
   * Adopt provider metadata only if the exact material version validated by the
   * caller is still current. `replaceItem` performs the version compare in its
   * transaction, closing the validation/link rotation race.
   */
  async updateItemMetadataIfVersion(
    context: VaultAuthorizationContext,
    itemId: string,
    expectedVersion: number,
    metadata: VaultItemMetadata,
  ): Promise<VaultStoredItem> {
    this.#requireOperator(context, "credential_validation_link", itemId);
    const current = await this.#managedItemOrDeny(itemId, context, "credential_validation_link");
    this.#requireManagement(context, "manage", this.#store.listGrants(current.id), current.id);
    this.#requireMetadataTransition(context, "credential_validation_link", current, metadata);
    if (current.currentVersion !== expectedVersion) {
      throw new Error("Vault item changed during provider credential validation");
    }
    const material = await this.#store.getMaterial(current.id);
    let item: VaultStoredItem;
    try {
      const normalizedMaterial =
        metadata.kind !== current.metadata.kind ? normalizeVaultMaterialForKind(metadata.kind, material) : material;
      item = await this.#store.replaceItem(current.id, {
        metadata,
        material: normalizedMaterial,
        expiresAt: current.expiresAt,
        expectedCurrentVersion: expectedVersion,
      });
    } finally {
      material.fill(0);
    }
    this.#indexItem(item);
    this.#leases.invalidateItem(current.id);
    this.#useSessions.invalidateItem(current.id);
    this.#audit(context, "credential_validation_link", "allowed", current.id);
    return item;
  }

  async listItemsPage(context: VaultAuthorizationContext, input: VaultItemListInput = {}): Promise<VaultItemListPage> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const queryTokens = normalizedText(input.query ?? "") // secret-scan-ok
      .split(/\s+/u)
      .filter(Boolean);
    const limit = Math.max(
      1,
      Math.min(Math.trunc(input.limit ?? DEFAULT_MANAGEMENT_LIST_LIMIT), MAX_MANAGEMENT_LIST_LIMIT),
    );
    const onlyIds = input.ids ? new Set(input.ids) : undefined;
    const matches: VaultStoredItem[] = [];
    for (const indexed of this.#index.values()) {
      if (input.kind && indexed.item.metadata.kind !== input.kind) {
        continue;
      }
      if (onlyIds && !onlyIds.has(indexed.item.id)) {
        continue;
      }
      if (queryTokens.some((token) => !indexed.searchableText.includes(token))) {
        continue;
      }
      matches.push(indexed.item);
    }
    matches.sort(compareItemsNewestFirst);

    const cursor = input.cursor ? decodeItemListCursor(input.cursor) : undefined;
    const remaining = cursor ? matches.filter((item) => isItemAfterCursor(item, cursor)) : matches;
    const items = remaining.slice(0, limit);
    const nextCursor =
      remaining.length > items.length && items.length > 0 ? encodeItemListCursor(items.at(-1)!) : undefined;
    this.#audit(context, "item_list", "allowed");
    return { items, total: matches.length, nextCursor };
  }

  async updateItemMetadata(
    context: VaultAuthorizationContext,
    itemId: string,
    metadata: VaultItemMetadata,
  ): Promise<VaultStoredItem> {
    const current = await this.#itemOrDeny(itemId, context, "metadata_update");
    const canonicalItemId = current.id;
    this.#requireManagement(context, "manage", this.#store.listGrants(canonicalItemId), canonicalItemId);
    this.#requireMetadataTransition(context, "metadata_update", current, metadata);
    const material = await this.#store.getMaterial(canonicalItemId);
    let item: VaultStoredItem;
    try {
      const normalizedMaterial =
        metadata.kind !== current.metadata.kind ? normalizeVaultMaterialForKind(metadata.kind, material) : material;
      item = await this.#store.replaceItem(canonicalItemId, {
        metadata,
        material: normalizedMaterial,
        expiresAt: current.expiresAt,
      });
    } finally {
      material.fill(0);
    }
    this.#indexItem(item);
    this.#leases.invalidateItem(canonicalItemId);
    this.#useSessions.invalidateItem(canonicalItemId);
    this.#audit(context, "metadata_update", "allowed", canonicalItemId);
    return item;
  }

  async rewrapDataKeys(context: VaultAuthorizationContext): Promise<number> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const count = await this.#store.rewrapDataKeys();
    this.#audit(context, "key_rewrap", "allowed", undefined, `records:${count}`);
    return count;
  }

  async mergeImportedDuplicateItem(
    context: VaultAuthorizationContext,
    input: { sourceItemId: string; targetItemId: string; targetMetadata: VaultItemMetadata },
  ): Promise<VaultStoredItem> {
    const source = await this.#managedItemOrDeny(input.sourceItemId, context, "migration_deduplicate");
    const target = await this.#managedItemOrDeny(input.targetItemId, context, "migration_deduplicate");
    if (source.id === target.id) {
      return target;
    }
    const sourceGrants = this.#store.listGrants(source.id);
    const targetGrants = this.#store.listGrants(target.id);
    this.#requireManagement(context, "manage", sourceGrants, source.id);
    this.#requireManagement(context, "manage", targetGrants, target.id);
    const compatible =
      source.status === "active" &&
      target.status === "active" &&
      source.materialFingerprint === target.materialFingerprint &&
      source.projectId === target.projectId &&
      source.accessMode === target.accessMode &&
      source.metadata.kind === target.metadata.kind &&
      source.metadata.exposure === "legacy-exposed" &&
      target.metadata.exposure === "legacy-exposed" &&
      source.expiresAt === target.expiresAt &&
      source.policyEpoch === target.policyEpoch &&
      actorSignature(source.creator) === actorSignature(target.creator) &&
      grantPolicySignature(sourceGrants) === grantPolicySignature(targetGrants);
    if (!compatible) {
      throw new Error("Vault migration duplicates do not have identical access policy");
    }
    const updatedTarget = await this.updateItemMetadata(context, target.id, input.targetMetadata);
    if (!this.#store.mergeItemInto(source.id, updatedTarget.id)) {
      throw new Error("Vault migration duplicate could not be retired");
    }
    this.#index.delete(source.id);
    this.#evictFlowConnectionAccessCache(source.id);
    this.#generation += 1;
    this.#leases.invalidateItem(source.id);
    this.#leases.invalidateItem(updatedTarget.id);
    this.#useSessions.invalidateItem(source.id);
    this.#useSessions.invalidateItem(updatedTarget.id);
    this.#audit(context, "migration_deduplicate", "allowed", source.id, updatedTarget.id);
    return updatedTarget;
  }

  async findImportedItem(context: VaultAuthorizationContext, sourceId: string): Promise<VaultStoredItem | undefined> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const normalizedSourceId = sourceId.trim();
    if (!normalizedSourceId) {
      return undefined;
    }
    for (const indexed of this.#index.values()) {
      if (hasVaultProvenanceSource(indexed.item.metadata, normalizedSourceId)) {
        return indexed.item;
      }
    }
    return undefined;
  }

  async findItemsWithMaterial(context: VaultAuthorizationContext, material: Uint8Array): Promise<VaultStoredItem[]> {
    this.#requireManagement(context, "manage", []);
    await this.#ensureInitialized();
    const fingerprint = await this.#store.fingerprintMaterial(material);
    const items: VaultStoredItem[] = [];
    for (const itemId of this.#store.findCurrentItemIdsByFingerprint(fingerprint)) {
      const indexed = this.#index.get(itemId);
      if (indexed) {
        items.push(indexed.item);
      }
    }
    return items;
  }

  async search(
    context: VaultAuthorizationContext,
    input: Omit<VaultSearchInput, "cursor">,
  ): Promise<VaultSearchResult[]> {
    return (await this.searchPage(context, input)).items;
  }

  async searchPage(context: VaultAuthorizationContext, input: VaultSearchInput = {}): Promise<VaultSearchPage> {
    this.#requireAgentSurface(context);
    await this.#ensureInitialized();
    const query = normalizeVaultSearchText(input.query ?? ""); // secret-scan-ok
    const pattern = normalizeVaultSearchPattern(input.pattern);
    const requiredTags = (input.tags ?? []).map(normalizedText);
    const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT));
    const matches: RankedVaultSearchResult[] = [];
    for (const indexed of this.#index.values()) {
      if (
        indexed.item.status !== "active" ||
        (indexed.item.expiresAt !== undefined && indexed.item.expiresAt <= Date.now())
      ) {
        continue;
      }
      if (!isOperatorContext(context) && isPlatformSignInCustodyVaultItem(indexed.item.metadata)) {
        continue;
      }
      const grants = this.#store.listGrants(indexed.item.id);
      if (!authorizeVaultAction(grants, "discover", context)) {
        continue;
      }
      if (input.kind && indexed.item.metadata.kind !== input.kind) {
        continue;
      }
      const itemTags = new Set(indexed.item.metadata.tags.map(normalizedText));
      if (requiredTags.some((tag) => !itemTags.has(tag))) {
        continue;
      }
      if (pattern && !matchesVaultSearchPattern(indexed.item.metadata, pattern)) {
        continue;
      }
      const match = query ? rankVaultMetadataSearch(indexed.searchIndex, query, input.match) : undefined;
      if (match === null) {
        continue;
      }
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
    const remaining = cursor ? matches.filter((match) => isVaultSearchResultAfterCursor(match, cursor)) : matches;
    const page = remaining.slice(0, limit);
    const nextCursor =
      remaining.length > page.length && page.length > 0 ? encodeVaultSearchCursor(searchKey, page.at(-1)!) : undefined;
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
    if (input.mode === "read" && !isModelReadableVaultItem(item.metadata)) {
      this.#deny(context, "get_read", item.id, readDenialReason(item.metadata));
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
    const value = await this.#readMaterial(item);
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
    if (input.mode === "read" && !isModelReadableVaultItem(item.metadata)) {
      this.#deny(context, "access_check_read", item.id, readDenialReason(item.metadata));
    }
    const grants = this.#store.listGrants(item.id);
    if (!authorizeVaultAction(grants, "discover", context)) {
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
    const value = await this.#readMaterial(item, lease.itemVersion);
    this.#audit(context, "lease_consume", "allowed", item.id);
    return value;
  }

  /**
   * Read-only internal inspection of an active connected account's
   * `oauth-bundle` material and authoritative `provenance.provider` to
   * classify its account-level access label (`View only` vs `Can view and
   * change`) for an approval card without writing `integration_use` audit
   * rows. Callers must zero the returned buffer immediately after parsing.
   */
  async inspectConnectedAccountMaterial(
    context: VaultAuthorizationContext,
    itemId: string,
  ): Promise<{ provider: string; material: Buffer }> {
    if (context.principalType !== "integration" && !isOperatorContext(context)) {
      this.#deny(context, "integration_use", undefined, "integration_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "integration_use");
    const provider = item.metadata.provenance?.provider?.trim().toLowerCase();
    if (!this.#isActiveConnectedAccountItem(item) || !provider) {
      this.#deny(context, "integration_use", item.id, "policy_denied");
    }
    if (
      !isOperatorContext(context) &&
      (context.principalId?.trim().toLowerCase() !== provider ||
        !authorizeVaultAction(this.#store.listGrants(item.id), "use", context))
    ) {
      this.#deny(context, "integration_use", item.id, "policy_denied");
    }
    return {
      provider,
      material: await this.#readMaterial(item),
    };
  }

  async resolveForIntegration(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    if (context.principalType !== "integration") {
      this.#deny(context, "integration_use", undefined, "integration_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "integration_use");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "integration_use", item.id, "policy_denied");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "integration_use", "allowed", item.id);
    // A key the gateway made for a router goes to its bound address alone, whichever path sends it
    // (infra/net/bound-credential-guard.ts). The binding is read from the item as it is handed out.
    const boundEndpoint = routerMintedEndpoint(item);
    if (boundEndpoint) {
      bindCredential({
        value: value.toString("utf8"),
        label: `Vault item ${item.id}`,
        source: "vault-binding",
        scope: `vault:${item.id}`,
        origins: () => [boundEndpoint],
      });
    }
    return value;
  }

  /**
   * A value a harness agent's own MCP server is given at its session's start
   * (`acp/control-plane/harness-mcp-servers.ts`): the harness agent is the
   * recipient, as itself (`harness` principal), and it must hold `use` on the
   * item. The gateway hands the value to that session's `session/new` and
   * nowhere else; it is never in a result, a log or the harness's own config.
   */
  async resolveForHarnessMcp(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    if (context.principalType !== "harness") {
      this.#deny(context, "harness_mcp_value", undefined, "harness_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "harness_mcp_value");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "harness_mcp_value", item.id, "policy_denied");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "harness_mcp_value", "allowed", item.id);
    return value;
  }

  /**
   * Mints a fresh backup unlock passphrase using the Vault's own generator and
   * stores it as an operator-owned item with no agent or harness grants
   * (`backup/agent-tools/export-vault.ts`, D-1207). Neither the agent nor the
   * user picks the value; the returned `material` Buffer goes straight into
   * `BackupPassphrase` in memory and is zeroed immediately by the caller.
   */
  async mintBackupPassphrase(
    context: VaultAuthorizationContext,
    input: {
      title: string;
      description?: string;
      projectId?: string;
      exportId?: string;
      tags?: string[];
    },
  ): Promise<{ item: VaultStoredItem; ref: VaultRef; commandRef: string; material: Buffer }> {
    this.#requireOperator(context, "backup_export_passphrase");
    await this.#ensureInitialized();
    const projectId = input.projectId?.trim() || context.projectId?.trim() || undefined;
    const generated = generateVaultSecretValue({ length: 32, format: "base64url" });
    const material = Buffer.from(generated, "utf8");
    const storeCopy = Buffer.from(material);
    try {
      const created = await this.#store.createItem({
        metadata: {
          kind: "password",
          exposure: "secure-only",
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
          tags: [BACKUP_UNLOCK_CODE_TAG, ...(input.tags ?? [])],
          aliases: [],
          provenance: {
            sourceType: BACKUP_EXPORT_SOURCE_TYPE,
            ...(input.exportId ? { sourceId: input.exportId } : {}),
          },
        },
        material: storeCopy,
        projectId,
        accessMode: "operator-managed",
        creator: {
          principalType: "operator",
          principalId: context.principalId || "backup-export",
          ...(projectId ? { projectId } : {}),
        },
      });
      const item = (await this.#store.getItem(created.id)) ?? created;
      this.#indexItem(item);
      this.#audit(context, "backup_export_passphrase", "allowed", item.id);
      return {
        item,
        ref: { source: "vault", provider: "player-one", id: item.id },
        commandRef: `vault:{${item.id}}`,
        material,
      };
    } catch (error) {
      material.fill(0);
      throw error;
    } finally {
      storeCopy.fill(0);
    }
  }

  /**
   * Stores a freshly issued backup move code as an operator-owned Vault item
   * with no agent or harness grants, expiring with the code (`MOVE_CODE_TTL_MS`).
   * Returns only the Vault reference; the value is never echoed back.
   */
  async storeBackupMoveCode(
    context: VaultAuthorizationContext,
    input: {
      code: string;
      title: string;
      description?: string;
      projectId?: string;
      exportId: string;
      expiresAt: number;
      tags?: string[];
    },
  ): Promise<{ item: VaultStoredItem; ref: VaultRef; commandRef: string }> {
    this.#requireOperator(context, "backup_move_code_mint");
    await this.#ensureInitialized();
    if (typeof input.code !== "string" || input.code.length === 0) {
      this.#deny(context, "backup_move_code_mint", undefined, "invalid_move_code");
    }
    const projectId = input.projectId?.trim() || context.projectId?.trim() || undefined;
    const material = Buffer.from(input.code, "utf8");
    try {
      const created = await this.#store.createItem({
        metadata: {
          kind: "secret-text",
          exposure: "secure-only",
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
          tags: [BACKUP_MOVE_CODE_TAG, ...(input.tags ?? [])],
          aliases: [],
          provenance: {
            sourceType: BACKUP_MOVE_SOURCE_TYPE,
            sourceId: input.exportId,
          },
        },
        material,
        expiresAt: input.expiresAt,
        projectId,
        accessMode: "operator-managed",
        creator: {
          principalType: "operator",
          principalId: context.principalId || "backup-export",
          ...(projectId ? { projectId } : {}),
        },
      });
      const item = (await this.#store.getItem(created.id)) ?? created;
      this.#indexItem(item);
      this.#audit(context, "backup_move_code_mint", "allowed", item.id);
      return {
        item,
        ref: { source: "vault", provider: "player-one", id: item.id },
        commandRef: `vault:{${item.id}}`,
      };
    } finally {
      material.fill(0);
    }
  }

  /**
   * Reveals a minted backup unlock code or live move code exclusively to a
   * signed-in administrator's browser session (`verifySignedInAdminBrowser`,
   * called by `backup.export.revealCode`). Refuses every non-operator caller,
   * every non-backup Vault item, inactive items, and expired move codes.
   * Never reachable from agent tools or `oc_vault_manage`.
   */
  async readBackupCodeForOperator(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    this.#requireOperator(context, "backup_code_reveal", itemId);
    await this.#ensureInitialized();
    const item = await this.#store.getItem(itemId);
    if (!item || item.status !== "active") {
      this.#deny(context, "backup_code_reveal", undefined, "not_found");
    }
    if (!isBackupCodeVaultItem(item.metadata)) {
      this.#deny(context, "backup_code_reveal", item.id, "not_backup_code");
    }
    if (item.expiresAt !== undefined && item.expiresAt <= Date.now()) {
      this.#deny(context, "backup_code_reveal", item.id, "expired");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "backup_code_reveal", "allowed", item.id);
    return value;
  }

  /**
   * Records a refused `backup.export.revealCode` call that stopped before
   * reaching `readBackupCodeForOperator` (missing admin scope, non-browser or
   * internal connection, missing sign-in, missing item id, or gateway refusal).
   * Writes to `vault_audit` beside the allowed and Vault-denied reveal rows,
   * validating the item id so hostile or secret-like inputs are never echoed.
   */
  recordBackupCodeRevealRefusal(
    context: VaultAuthorizationContext,
    input: { detailCode: string; itemId?: string },
  ): void {
    const detailCode = normalizeRevealRefusalDetailCode(input.detailCode);
    const itemId = sanitizeRevealAuditItemId(input.itemId, (candidate) => this.#store.resolveItemId(candidate));
    this.#audit(context, "backup_code_reveal", "denied", itemId, detailCode);
  }

  /**
   * Resolves a backup move code named as a Vault item by an agent pulling a
   * backup (`backup/agent-tools/import-pull*`, decision D-1207). Mirrors
   * `resolveForBackupUnlock`: agent or harness principal only, refuses operator
   * contexts, requires a `use` grant, and audits every outcome under its own
   * `backup_move_code` action.
   */
  async resolveForBackupMoveCode(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    if ((context.principalType !== "agent" && context.principalType !== "harness") || context.operator === true) {
      this.#deny(context, "backup_move_code", undefined, "agent_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "backup_move_code");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "backup_move_code", item.id, "policy_denied");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "backup_move_code", "allowed", item.id);
    return value;
  }

  /**
   * The unlock code of an encrypted backup import, named by the agent that
   * imports it (`backup/agent-tools/import-unlock-run.ts`, decision D-1207:
   * the user gives the code as a Vault item). The agent (or a coding harness,
   * as itself) must hold `use` on the item, as for any reference it runs. The
   * gateway hands the value to the import's unlock in memory and nowhere
   * else: it is never in the tool's answer, a log or the import's audit.
   */
  async resolveForBackupUnlock(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    // Never an operator context: the policy lets one through before it reads a
    // grant (policy.ts), and this resolve is the agent's own `use` or nothing.
    if ((context.principalType !== "agent" && context.principalType !== "harness") || context.operator === true) {
      this.#deny(context, "backup_unlock", undefined, "agent_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "backup_unlock");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "backup_unlock", item.id, "policy_denied");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "backup_unlock", "allowed", item.id);
    return value;
  }

  /**
   * A key a harness on a paired computer reads as a file: the same check, and
   * the value handed to that session's Sidekick stream, which writes it
   * owner-only on the computer (`harness-key-files-remote.ts`). On this
   * machine the Vault's own launcher writes the file and the gateway never
   * holds the value (`harness-key-files.ts`). Each action is written out
   * literally, so the audit trim's census reads it (`audit-retention.test.ts`).
   */
  async resolveForRemoteHarnessKeyFile(context: VaultAuthorizationContext, itemId: string): Promise<Buffer> {
    if (context.principalType !== "harness") {
      this.#deny(context, "harness_key_file", undefined, "harness_required");
    }
    const item = await this.#itemOrDeny(itemId, context, "harness_key_file");
    if (!authorizeVaultAction(this.#store.listGrants(item.id), "use", context)) {
      this.#deny(context, "harness_key_file", item.id, "policy_denied");
    }
    const value = await this.#readMaterial(item);
    this.#audit(context, "harness_key_file", "allowed", item.id, "remote");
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
    if (!normalizedSourceId) {
      return undefined;
    }
    const item = [...this.#index.values()].find((entry) =>
      hasVaultProvenanceSource(entry.item.metadata, normalizedSourceId),
    )?.item;
    if (!item) {
      return undefined;
    }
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
    if (!sourceId || !sourceType) {
      return undefined;
    }
    const item = [...this.#index.values()].find(
      (entry) => entry.item.status === "active" && hasVaultProvenanceSource(entry.item.metadata, sourceId, sourceType),
    )?.item;
    if (!item) {
      return undefined;
    }
    const value = await this.#readMaterial(item);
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
    const canonicalItemId = current.id;
    if (!authorizeVaultAction(this.#store.listGrants(canonicalItemId), "use", context)) {
      this.#deny(context, "integration_replace", canonicalItemId, "policy_denied");
    }
    const normalizedMaterial = normalizeVaultMaterialForKind(current.metadata.kind, material);
    const item = await this.#store.replaceItem(canonicalItemId, {
      metadata: current.metadata,
      material: normalizedMaterial,
      expiresAt: current.expiresAt,
    });
    this.#indexItem(item);
    this.#leases.invalidateItem(canonicalItemId);
    this.#useSessions.invalidateItem(canonicalItemId);
    this.#audit(context, "integration_replace", "allowed", canonicalItemId);
    notifyVaultItemChanged(canonicalItemId);
    return item;
  }

  /**
   * Read material for a consumer, trimming at most one legacy trailing CR, LF,
   * or CRLF on single-line kinds without modifying stored bytes. Raw storage
   * paths (`exportItemsForBackup`, `updateItemMetadata`,
   * `updateItemMetadataIfVersion`) call `this.#store.getMaterial` directly so
   * stored bytes are preserved untouched.
   */
  async #readMaterial(item: VaultStoredItem, version?: number): Promise<Buffer> {
    const raw = await this.#store.getMaterial(item.id, version);
    return trimSingleLineVaultMaterialOnRead(item.metadata.kind, raw);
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
      this.#deny(context, action, binding.itemId, "binding_mismatch", describeBindingMismatch(binding, context));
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

  async #itemOrDeny(itemId: string, context: VaultAuthorizationContext, action: string): Promise<VaultStoredItem> {
    const item = await this.#store.getItem(itemId);
    if (!item || item.status !== "active") {
      this.#deny(context, action, undefined, "not_visible");
    }
    if (
      !isOperatorContext(context) &&
      context.principalType !== "integration" &&
      isPlatformSignInCustodyVaultItem(item.metadata)
    ) {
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

  /**
   * Does this agent hold a gateway capability in the project it is running in?
   *
   * No operator bypass and no Main shortcut: `authorizeVaultCapability` owns
   * that rule, and the answer for a principal with no grant is false whoever
   * it is.
   */
  async authorizeCapability(context: VaultAuthorizationContext, capabilityId: VaultCapabilityId): Promise<boolean> {
    await this.#ensureInitialized();
    const allowed = authorizeVaultCapability(this.#store.listCapabilityGrants(capabilityId), capabilityId, context);
    this.#audit(context, `capability_use:${capabilityId}`, allowed ? "allowed" : "denied");
    return allowed;
  }

  /**
   * Ask the operator for a capability, for the calling agent, in the project it
   * is running in.
   *
   * Deduplicating on the pending row is what makes "exactly one request" true
   * for an agent that keeps trying the same command: a repeat returns the row
   * that is already waiting and moves the resume key onto the chat now asking,
   * exactly as the item path does.
   */
  async requestCapabilityAccess(
    context: VaultAuthorizationContext,
    input: { capabilityId: VaultCapabilityId; reason?: string },
  ): Promise<{ status: "already-granted" | "pending"; request?: VaultCapabilityRequest }> {
    await this.#ensureInitialized();
    this.#requireAgentSurface(context);
    if (context.principalType !== "agent") {
      this.#deny(context, "capability_request", undefined, "principal_agent_required");
    }
    if (!context.projectId) {
      this.#deny(context, "capability_request", undefined, "project_required");
    }
    const capabilityId = input.capabilityId;
    if (authorizeVaultCapability(this.#store.listCapabilityGrants(capabilityId), capabilityId, context)) {
      return { status: "already-granted" };
    }
    const requester: VaultActorRef = {
      principalType: "agent",
      principalId: context.agentId ?? context.principalId,
      projectId: context.projectId,
    };
    const pending = this.#store
      .listCapabilityRequests({ capabilityId, status: "pending" })
      .find(
        (request) =>
          request.target.principalType === "agent" &&
          request.target.principalId === requester.principalId &&
          request.target.projectId === requester.projectId,
      );
    if (pending) {
      if (context.sessionKey) {
        // Latest chat wins, for the reason the item path gives: the decision
        // must resume whoever is waiting now, not whoever asked first.
        this.#store.setCapabilityRequestSessionKey(pending.id, context.sessionKey);
      }
      this.#audit(context, "capability_request", "allowed", undefined, "pending");
      return { status: "pending", request: pending };
    }
    const request = this.#store.addCapabilityRequest({
      capabilityId,
      requester,
      target: requester,
      reason: input.reason,
      expiresAt: Date.now() + DEFAULT_ACCESS_REQUEST_TTL_MS,
      ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
    });
    this.#audit(context, "capability_request", "allowed", undefined, request.id);
    return { status: "pending", request };
  }

  async listCapabilityGrants(
    context: VaultAuthorizationContext,
    capabilityId?: VaultCapabilityId,
  ): Promise<VaultCapabilityGrant[]> {
    await this.#ensureInitialized();
    this.#requireOperator(context, "capability_grant_list");
    return this.#store.listCapabilityGrants(capabilityId);
  }

  async listCapabilityRequests(
    context: VaultAuthorizationContext,
    input: { capabilityId?: VaultCapabilityId; status?: VaultAccessRequestStatus } = {},
  ): Promise<VaultCapabilityRequest[]> {
    await this.#ensureInitialized();
    this.#requireOperator(context, "capability_request_list");
    return this.#store.listCapabilityRequests(input);
  }

  /** Grant or block a capability. Operator only, in every project and always. */
  async grantCapability(
    context: VaultAuthorizationContext,
    input: {
      capabilityId: VaultCapabilityId;
      principalType: VaultPrincipalType;
      principalId?: string;
      projectId?: string;
      effect?: "allow" | "deny";
      expiresAt?: number;
    },
  ): Promise<VaultCapabilityGrant> {
    await this.#ensureInitialized();
    this.#requireOperator(context, "capability_grant");
    const grant = this.#store.addCapabilityGrant({ ...input, createdBy: actorFromContext(context) });
    this.#audit(context, "capability_grant", "allowed", undefined, grant.capabilityId);
    return grant;
  }

  async revokeCapabilityGrant(context: VaultAuthorizationContext, grantId: string): Promise<void> {
    await this.#ensureInitialized();
    this.#requireOperator(context, "capability_grant_revoke");
    const removed = this.#store.removeCapabilityGrant(grantId);
    this.#audit(context, "capability_grant_revoke", removed ? "allowed" : "denied", undefined, grantId);
  }

  async decideCapabilityRequest(
    context: VaultAuthorizationContext,
    input: { requestId: string; decision: "approve" | "deny"; reason?: string },
  ): Promise<VaultCapabilityRequest | undefined> {
    await this.#ensureInitialized();
    this.#requireOperator(context, "capability_request_decide");
    const actor = actorFromContext(context);
    if (input.decision === "deny") {
      const denied = this.#store.decideCapabilityRequest({
        id: input.requestId,
        status: "denied",
        decidedBy: actor,
        decisionReason: input.reason,
      });
      this.#audit(context, "capability_request_decide", "allowed", undefined, "denied");
      if (denied && denied.status !== "pending") {
        await notifyVaultRequestEnded({ kind: "capability", requestId: denied.id, status: denied.status });
      }
      return denied;
    }
    const approved = this.#store.approveCapabilityRequest({
      id: input.requestId,
      decidedBy: actor,
      decisionReason: input.reason,
    });
    this.#audit(context, "capability_request_decide", approved ? "allowed" : "denied", undefined, "approved");
    if (approved?.request) {
      await notifyVaultRequestEnded({
        kind: "capability",
        requestId: approved.request.id,
        status: approved.request.status,
      });
    } else {
      const current = this.#store.getCapabilityRequest(input.requestId);
      if (current && current.status !== "pending") {
        await notifyVaultRequestEnded({ kind: "capability", requestId: current.id, status: current.status });
      }
    }
    return approved?.request;
  }

  #requireAgentSurface(context: VaultAuthorizationContext): void {
    if (context.principalType === "integration" || context.sandboxed === true || context.passthrough === true) {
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

  /**
   * What a replace or a metadata update may change about an item it keeps.
   *
   * The kind decides how every consumer treats the item (model-readable note or
   * use-only credential), so `manage` does not include retyping it: a kind
   * change is a delete and a create by the owner. The operator keeps the
   * authority because the connection flows turn a credential bundle into an
   * OAuth bundle in place and back, under the same item id that config refers to.
   *
   * The user_prompt capture marker is for life, for everyone: it is what makes
   * a captured item write-only for the model, and an edit that dropped it
   * would make the note readable by the next grant.
   */
  #requireMetadataTransition(
    context: VaultAuthorizationContext,
    action: string,
    current: VaultStoredItem,
    next: VaultItemMetadata,
  ): void {
    if (next.kind !== current.metadata.kind && !isOperatorContext(context)) {
      this.#deny(context, action, current.id, "kind_change_denied");
    }
    if (isUserPromptCapturedVaultItem(current.metadata) && !isUserPromptCapturedVaultItem(next)) {
      this.#deny(context, action, current.id, "capture_marker_required");
    }
    // No caller (operator included) may turn an ordinary item into a minted backup code,
    // or alter the provenance sourceType of a minted backup code after creation.
    const wasBackupCode = hasBackupCodeSourceType(current.metadata);
    const nextBackupCode = hasBackupCodeSourceType(next);
    if (
      nextBackupCode !== wasBackupCode ||
      (wasBackupCode && next.provenance?.sourceType.trim() !== current.metadata.provenance?.sourceType.trim())
    ) {
      this.#deny(context, action, current.id, "provenance_source_fixed");
    }
    // No caller (operator included) may turn an item into or out of platform sign-in
    // custody or alter its kind, exposure, source identity, or integration consumers.
    const wasSignInCustody = isPlatformSignInCustodyVaultItem(current.metadata);
    const nextSignInCustody = isPlatformSignInCustodyVaultItem(next);
    if (nextSignInCustody !== wasSignInCustody) {
      this.#deny(context, action, current.id, "provenance_source_fixed");
    }
    if (wasSignInCustody) {
      if (next.kind !== current.metadata.kind) {
        this.#deny(context, action, current.id, "kind_change_denied");
      }
      const nextExposure = next.exposure ?? "secure-only";
      const currentExposure = current.metadata.exposure ?? "secure-only";
      if (nextExposure !== currentExposure) {
        this.#deny(context, action, current.id, "provenance_exposure_fixed");
      }
      const isCustodySystem = PLATFORM_SIGN_IN_CUSTODY_MANAGEMENT_CONSUMERS.has(context.consumer);
      const scopeChanged =
        (next.provenance?.boundEndpoint ?? "").trim() !== (current.metadata.provenance?.boundEndpoint ?? "").trim() ||
        (next.provenance?.accountHint ?? "").trim() !== (current.metadata.provenance?.accountHint ?? "").trim();
      if (
        (next.provenance?.sourceType ?? "").trim() !== (current.metadata.provenance?.sourceType ?? "").trim() ||
        (next.provenance?.sourceId ?? "").trim() !== (current.metadata.provenance?.sourceId ?? "").trim() ||
        (next.provenance?.sourceName ?? "").trim() !== (current.metadata.provenance?.sourceName ?? "").trim() ||
        JSON.stringify(next.provenance?.consumers ?? []) !==
          JSON.stringify(current.metadata.provenance?.consumers ?? []) ||
        (scopeChanged && !isCustodySystem)
      ) {
        this.#deny(context, action, current.id, "provenance_source_fixed");
      }
    }
    // Only the operator names an item's provider, says it was typed or linked on Accounts, or changes its exposure
    // (`operatorOnlyMetadataChange`). `oc_vault_manage` runs as the operator in the operator's own turn, so it holds
    // the same rule itself.
    const operatorOnly = operatorOnlyMetadataChange(current.metadata, next);
    if (operatorOnly && !isOperatorContext(context)) {
      this.#deny(context, action, current.id, `provenance_${operatorOnly}_fixed`);
    }
  }

  #requireOperator(context: VaultAuthorizationContext, action: string, itemId?: string): void {
    if (!isOperatorContext(context)) {
      this.#deny(context, action, itemId, "operator_required");
    }
  }

  async #ensureInitialized(): Promise<void> {
    if (!this.#initialized) {
      await this.initialize();
    }
  }

  #indexItem(item: VaultStoredItem): void {
    this.#generation += 1;
    if (isPlatformSignInCustodyVaultItem(item.metadata)) {
      bumpVaultManagedOidcClientSecretRevision();
    }
    const searchIndex = buildVaultMetadataSearchIndex(item.metadata);
    this.#index.set(item.id, {
      item,
      searchableText: searchIndex.searchableText,
      searchIndex,
    });
    if (this.#isActiveConnectedAccountItem(item)) {
      this.#evictFlowConnectionAccessCache(item.id, item.currentVersion);
    } else {
      this.#evictFlowConnectionAccessCache(item.id);
    }
  }

  async #refreshIndexedItem(itemId: string): Promise<void> {
    const item = await this.#store.getItem(itemId);
    if (item) {
      this.#indexItem(item);
    }
  }

  async #collectItemReferences(item: VaultStoredItem): Promise<VaultItemReference[]> {
    const references: VaultItemReference[] = [];
    const itemIds = [item.id, ...this.#store.listRedirectSourceIds(item.id)];
    if (this.#referenceResolver) {
      for (const itemId of itemIds) {
        references.push(...(await this.#referenceResolver({ ...item, id: itemId })));
      }
    }
    for (const itemId of itemIds) {
      references.push(...this.#useBindingReferences(itemId));
    }
    const unique = new Map<string, VaultItemReference>();
    for (const reference of references) {
      unique.set(`${reference.source}:${reference.referenceId}`, reference);
    }
    return [...unique.values()].toSorted(
      (left, right) =>
        left.source.localeCompare(right.source) ||
        left.location.localeCompare(right.location) ||
        left.referenceId.localeCompare(right.referenceId),
    );
  }

  #useBindingReferences(itemId: string): VaultItemReference[] {
    return this.#store.listUseBindings({ itemId, activeOnly: true }).map((binding) => {
      const expiry = resolveVaultUseBindingExpiry(binding);
      return {
        referenceId: `use-binding:${binding.id}`,
        kind: "use-binding" as const,
        source: "vault-broker",
        location: binding.id,
        consumer: binding.consumer,
        purpose: binding.purpose,
        projectId: binding.projectId,
        idleExpiresAt: expiry.idleAt,
        absoluteExpiresAt: Number.isFinite(expiry.absoluteAt) ? expiry.absoluteAt : undefined,
        clearedBy: `oc_vault_manage {"action":"binding_revoke","bindingId":"${binding.id}"}`,
      };
    });
  }

  #searchResult(item: VaultStoredItem, match?: { score: number; fields: VaultSearchMatchField[] }): VaultSearchResult {
    return {
      id: item.id,
      projectId: item.projectId,
      accessMode: item.accessMode,
      creator: { ...item.creator },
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
            sources: item.metadata.provenance.sources?.map((source) => ({ ...source })),
            consumers: item.metadata.provenance.consumers ? [...item.metadata.provenance.consumers] : undefined,
          }
        : undefined,
      match: match ? { score: match.score, fields: [...match.fields] } : undefined,
      materialFingerprint: item.materialFingerprint,
    };
  }

  /**
   * Whether a harness still holds `use` on an item, as the periodic check of a
   * live key file asks: the same answer as `checkItemAccess`, with no audit
   * row, since it runs every minute for as long as a session lasts. A missing,
   * disabled or expired item is no.
   */
  async harnessHoldsUse(context: VaultAuthorizationContext, itemId: string): Promise<boolean> {
    if (context.principalType !== "harness") {
      return false;
    }
    const item = await this.#store.getItem(itemId);
    if (!item || item.status !== "active" || (item.expiresAt !== undefined && item.expiresAt <= Date.now())) {
      return false;
    }
    const grants = this.#store.listGrants(item.id);
    return authorizeVaultAction(grants, "discover", context) && authorizeVaultAction(grants, "use", context);
  }

  /**
   * Who took a harness's file away, for the line that tells the harness it has
   * none now: whoever made the newest revoke of an allow grant the harness held
   * on the item, in its project or in every project, the operator or an agent
   * that may share the item. Undefined while an allow grant of the harness is
   * still there, since then the file went another way (an expiry, a block, a
   * disabled item), and when there is no revoke to name (an item removed takes
   * its history with it): nobody is named for those. It reads the grants as
   * they are, not which grant was created last, so a grant and its revoke in one
   * millisecond cannot be read the wrong way round. No audit row, as for
   * `harnessHoldsUse`.
   */
  harnessGrantRevokedBy(context: VaultAuthorizationContext, itemId: string): VaultActorRef | undefined {
    if (context.principalType !== "harness") {
      return undefined;
    }
    const resolvedItemId = this.#store.resolveItemId(itemId);
    if (!resolvedItemId) {
      return undefined;
    }
    const heldByThisHarness = (principal: Pick<VaultActorRef, "principalType" | "principalId" | "projectId">) =>
      principal.principalType === "harness" &&
      principal.principalId === context.principalId &&
      (principal.projectId === undefined || principal.projectId === context.projectId);
    if (this.#store.listGrants(resolvedItemId).some((grant) => grant.effect === "allow" && heldByThisHarness(grant))) {
      return undefined;
    }
    return this.#store
      .listAccessEvents({ itemId: resolvedItemId, limit: 1000 })
      .find(
        (event) =>
          event.type === "grant-revoked" &&
          event.effect !== "deny" &&
          event.target !== undefined &&
          heldByThisHarness(event.target),
      )?.actor;
  }

  /**
   * One audit row for a key a coding harness is handed as a file, with the
   * folder it works in: the last part of the path, the one place the folder is
   * recorded (it is not on the grant or the card, since one grant covers every
   * folder the harness is started in). With `startedBy` it is the durable row
   * for a harness started with the key, naming the agent that started it; without,
   * it is the row for a file written for a session, a read kept for 72 hours.
   * Never a value and never a session key.
   */
  recordHarnessKeyFile(
    context: VaultAuthorizationContext,
    input: { itemId: string; folder: string; startedBy?: string },
  ): void {
    if (context.principalType !== "harness") {
      this.#deny(context, "harness_key_file", input.itemId, "harness_required");
    }
    const folder = harnessAuditFolder(input.folder);
    if (input.startedBy) {
      this.#audit(
        context,
        "harness_key_file_start",
        "allowed",
        input.itemId,
        `folder:${folder} by:${harnessAuditFolder(input.startedBy)}`,
      );
      return;
    }
    this.#audit(context, "harness_key_file", "allowed", input.itemId, `folder:${folder}`);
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
    detail?: string,
  ): never {
    this.#audit(context, action, "denied", itemId, detailCode);
    // The code travels with the error, not just into the audit log, so the
    // caller can tell the agent WHY rather than only THAT (#608).
    throw new VaultAccessDeniedError(detailCode, detail);
  }
}

/**
 * Name what disagreed between a use binding and its caller, in terms an agent
 * can act on. One line of this identifies a binding minted for the wrong
 * principal immediately, instead of after a transcript read (#607).
 *
 * Principals, projects and consumers are already visible in the Vault UI and
 * on the approval card, so they are safe to state. The purpose is agent-authored
 * free text and is reported as differing rather than echoed.
 */
/** Exported for tests: the wording is the whole point of #608. */
export function describeBindingMismatch(binding: VaultUseBinding, context: VaultAuthorizationContext): string {
  const who = (type: string, id: string | undefined, project: string | undefined) => {
    // A principal id that already carries its own namespace -- a flow run is
    // `flow:<workspace>:<name>` -- must not be prefixed again. `agent:flow:x`
    // and `flow:x` in one message read as two different principals, and the
    // first live reader of this message said exactly that.
    const name = id ?? "-";
    const label = name.includes(":") ? name : `${type}:${name}`;
    return `${label}${project ? ` in ${project}` : " (no project)"}`;
  };
  const parts: string[] = [];
  if (!vaultPrincipalMatches(binding, context)) {
    parts.push(
      `binding belongs to ${who(binding.principalType, binding.principalId, binding.projectId)} but the caller is ${who(
        context.principalType,
        context.agentId ?? context.principalId,
        context.projectId,
      )}`,
    );
  } else if (binding.projectId !== undefined && binding.projectId !== context.projectId) {
    parts.push(
      `binding is scoped to project ${binding.projectId} but the caller is ${context.projectId ? `in ${context.projectId}` : "in no project"}`,
    );
  }
  if (binding.consumer !== context.consumer) {
    parts.push(`binding is for consumer ${binding.consumer} but the caller is ${context.consumer}`);
  }
  // Purpose only when nothing more concrete disagreed. A principal mismatch
  // almost always drags a purpose mismatch with it, and listing both buries
  // the cause under a consequence. When it IS the only disagreement it is the
  // whole answer, so name the CALLER's purpose -- the caller's own text, which
  // it can compare against. The binding's purpose belongs to another principal
  // and is never echoed.
  if (parts.length === 0 && binding.purpose !== context.purpose) {
    const own = context.purpose.length > 120 ? `${context.purpose.slice(0, 119)}…` : context.purpose;
    parts.push(`the binding's purpose does not match this run's purpose "${own}"`);
  }
  return parts.join("; ");
}

function actorSignature(actor: VaultActorRef): string {
  return JSON.stringify([actor.principalType, actor.principalId ?? "", actor.projectId ?? ""]);
}

function grantPolicySignature(grants: readonly VaultGrant[]): string {
  return JSON.stringify(
    grants
      .map((grant) => [
        grant.principalType,
        grant.principalId ?? "",
        grant.projectId ?? "",
        grant.effect,
        [...grant.actions].toSorted(),
        grant.expiresAt ?? null,
      ])
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  );
}

function hasVaultProvenanceSource(metadata: VaultItemMetadata, sourceId: string, sourceType?: string): boolean {
  const provenance = metadata.provenance;
  if (!provenance) {
    return false;
  }
  const sources = [
    ...(provenance.sourceId
      ? [
          {
            sourceId: provenance.sourceId,
            sourceType: provenance.sourceType,
          },
        ]
      : []),
    ...(provenance.sources ?? []),
  ];
  return sources.some(
    (source) => source.sourceId === sourceId && (sourceType === undefined || source.sourceType === sourceType),
  );
}
