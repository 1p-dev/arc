/**
 * Pure configuration and URL helpers for the gateway-proxied CLIProxyAPI
 * Management UI (A-1128-06 Step 4).
 */

import { normalizeCliProxyRootUrl } from "../../agents/providers/cliproxy-wire.js";
import type { ProviderRecord } from "../../agents/providers/store.js";

/** Safe single path segment for a router instance id in `/__router__/<instanceId>/`. */
export const ROUTER_INSTANCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Lowercase 64-hex SHA-256 digest shape. */
export const ROUTER_PANEL_SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * Known-good upstream `management.html` SHA-256 digests.
 * - `2f6cf57a8ca4ace1fadde0280cbd41084f56999738d0e692a30b135420f7fc30`:
 *   `router-for-me/Cli-Proxy-API-Management-Center@v1.27.2` release asset
 *   (matches `1p-provider/deploy/versions.env` `PANEL_SHA256`).
 */
export const DEFAULT_PINNED_MANAGEMENT_CENTER_SHA256: readonly string[] = [
  "2f6cf57a8ca4ace1fadde0280cbd41084f56999738d0e692a30b135420f7fc30",
];

/**
 * Operator consent for Arc to automatically name unnamed accounts behind this router (`a1`, `a2`…, T-cd04bbac9d57).
 * Bound to the router root and management key Vault item that were confirmed, so moving the router to another address
 * or replacing its management key never carries consent over without a new confirm.
 */
export interface RouterPanelNamingConsent {
  routerRoot: string;
  managementKeyVaultItemId: string;
}

/** Non-secret router management panel settings persisted in `providers.db` `meta.routerPanel`. */
export interface RouterPanelMeta {
  /** Vault item ID holding this router's operator-only management key (never the inference key). */
  managementKeyVaultItemId?: string;
  /** Optional operator-pinned SHA-256 hex digest for a verified custom `management.html` build. */
  pinnedSha256?: string;
  /**
   * The number the next account Arc names on this router takes (`a<n>`, A-1201-12). Only ever goes up, and survives
   * a key being cleared or relinked, so a name Arc gave is never given again.
   */
  nextAccountNumber?: number;
  /** Server-owned consent for automatic account naming on read (T-cd04bbac9d57). */
  namingConsent?: RouterPanelNamingConsent;
  /**
   * Set when a management key is cleared or replaced without a naming confirm, so an older monotonic
   * `nextAccountNumber` or leftover derived profiles can never silently carry consent onto another router or key.
   */
  namingConsentRevoked?: boolean;
}

/** The highest account number Arc keeps count of; beyond it naming stops. */
export const MAX_ROUTER_ACCOUNT_NUMBER = 9_999_999;

function accountNumberOf(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_ROUTER_ACCOUNT_NUMBER + 1
    ? value
    : undefined;
}

export function isValidRouterInstanceId(value: unknown): value is string {
  return typeof value === "string" && ROUTER_INSTANCE_ID_RE.test(value);
}

export function normalizePinnedSha256(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return ROUTER_PANEL_SHA256_RE.test(normalized) ? normalized : undefined;
}

/** True only for CLIProxyAPI provider rows (`id === "cliproxy"` or `type === "cliproxy"`). */
export function isCliProxyProviderRecord(record: ProviderRecord | undefined): boolean {
  if (!record) {
    return false;
  }
  return record.id.trim().toLowerCase() === "cliproxy" || record.type.trim().toLowerCase() === "cliproxy";
}

/** A path segment shown as typed: a word or a version (`v1`, `team`, `api-v2`), never anything that could be a token. */
const PLAIN_PATH_SEGMENT = /^(?:v\d{1,3}|[a-z]{1,24}(?:[-_.][a-z]{1,24}){0,3}(?:-v\d{1,3})?)$/iu;

/** True for a router address path segment Accounts may show as typed (`displayableRouterAddress`). */
export function isPlainRouterPathSegment(segment: string): boolean {
  return PLAIN_PATH_SEGMENT.test(segment);
}

/** Links to a CLIProxyAPI router's own Management Center, which the operator signs in to with the router's key. */
export type RouterManagementLinks = {
  /** `<router root>/management.html` */
  management: string;
  /** `<router root>/management.html#/routing`: the router's own priority list, which Arc never shows or edits. */
  priorityList: string;
};

/**
 * The two links to a router's own panel, from its stored address: its router root (the address without its wire
 * suffix such as `/v1`, as the management reads use), then `/management.html`. None when the address has no root, or
 * when any root path segment is one Accounts would mask (`isPlainRouterPathSegment`): a link must not carry what the
 * page hides. Never a key: the router's panel asks for it itself.
 */
export function routerManagementLinks(baseUrl: string | undefined): RouterManagementLinks | undefined {
  const root = normalizeRouterUpstreamRootUrl(baseUrl);
  if (!root) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(root);
  } catch {
    return undefined;
  }
  const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
  if (!segments.every(isPlainRouterPathSegment)) {
    return undefined;
  }
  const pathname = segments.length > 0 ? `/${segments.join("/")}` : "";
  const management = `${url.origin}${pathname}/management.html`;
  return { management, priorityList: `${management}#/routing` };
}

/**
 * Normalizes a CLIProxyAPI connection `baseUrl` down to its router root
 * (reusing `normalizeCliProxyRootUrl` from core while also refusing any query
 * or fragment on the management panel upstream anchor).
 */
export function normalizeRouterUpstreamRootUrl(baseUrl: string | undefined): string | undefined {
  if (typeof baseUrl !== "string") {
    return undefined;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.search || parsed.hash) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return normalizeCliProxyRootUrl(trimmed);
}

function readNamingConsent(raw: unknown): RouterPanelNamingConsent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const routerRoot = normalizeRouterUpstreamRootUrl(typeof rec.routerRoot === "string" ? rec.routerRoot : undefined);
  const managementKeyVaultItemId =
    typeof rec.managementKeyVaultItemId === "string" && rec.managementKeyVaultItemId.trim()
      ? rec.managementKeyVaultItemId.trim()
      : undefined;
  if (!routerRoot || !managementKeyVaultItemId) {
    return undefined;
  }
  return { routerRoot, managementKeyVaultItemId };
}

export function readRouterPanelMeta(meta: Record<string, unknown> | undefined): RouterPanelMeta | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const raw = meta.routerPanel;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const managementKeyVaultItemId =
    typeof rec.managementKeyVaultItemId === "string" && rec.managementKeyVaultItemId.trim()
      ? rec.managementKeyVaultItemId.trim()
      : undefined;
  const pinnedSha256 = normalizePinnedSha256(rec.pinnedSha256);
  const nextAccountNumber = accountNumberOf(rec.nextAccountNumber);
  const namingConsent = readNamingConsent(rec.namingConsent);
  const namingConsentRevoked = !namingConsent && rec.namingConsentRevoked === true ? true : undefined;
  if (!managementKeyVaultItemId && !pinnedSha256 && !nextAccountNumber && !namingConsent && !namingConsentRevoked) {
    return undefined;
  }
  return {
    ...(managementKeyVaultItemId ? { managementKeyVaultItemId } : {}),
    ...(pinnedSha256 ? { pinnedSha256 } : {}),
    ...(nextAccountNumber ? { nextAccountNumber } : {}),
    ...(namingConsent ? { namingConsent } : {}),
    ...(namingConsentRevoked ? { namingConsentRevoked } : {}),
  };
}

export function withRouterPanelMeta(
  meta: Record<string, unknown> | undefined,
  next: RouterPanelMeta | undefined,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> = meta && typeof meta === "object" && !Array.isArray(meta) ? { ...meta } : {};
  const prevMeta = readRouterPanelMeta(meta);
  // The account counter is kept whatever `next` says, and only goes up: a name Arc gave is never given again.
  const counter =
    Math.max(accountNumberOf(next?.nextAccountNumber) ?? 0, prevMeta?.nextAccountNumber ?? 0) || undefined;
  const managementKeyVaultItemId = next?.managementKeyVaultItemId;
  // Naming consent stays only while it is bound to the active linked management key.
  const parsedConsent = readNamingConsent(next?.namingConsent);
  const namingConsent =
    managementKeyVaultItemId && parsedConsent && parsedConsent.managementKeyVaultItemId === managementKeyVaultItemId
      ? parsedConsent
      : undefined;
  // Once cleared or replaced without a naming confirm, revocation persists until a fresh confirmed grant writes namingConsent.
  const revokedFromClearedConsent = Boolean(
    prevMeta?.namingConsent && managementKeyVaultItemId !== prevMeta.namingConsent.managementKeyVaultItemId,
  );
  const namingConsentRevoked =
    !namingConsent &&
    (next?.namingConsentRevoked === true || prevMeta?.namingConsentRevoked === true || revokedFromClearedConsent)
      ? true
      : undefined;
  const cleaned =
    managementKeyVaultItemId || next?.pinnedSha256 || counter || namingConsent || namingConsentRevoked
      ? {
          ...(managementKeyVaultItemId ? { managementKeyVaultItemId } : {}),
          ...(next?.pinnedSha256 ? { pinnedSha256: next.pinnedSha256 } : {}),
          ...(counter ? { nextAccountNumber: counter } : {}),
          ...(namingConsent ? { namingConsent } : {}),
          ...(namingConsentRevoked ? { namingConsentRevoked } : {}),
        }
      : undefined;
  if (cleaned) {
    base.routerPanel = cleaned;
  } else {
    delete base.routerPanel;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

export type RouterAutoNamingConsentState = "saved" | "carried" | "none";

/**
 * Resolves whether an enabled CLIProxyAPI router has automatic account naming consent (T-cd04bbac9d57, option a):
 * - `"saved"`: explicit server-owned `namingConsent` bound to both the current router root and linked management key;
 * - `"carried"`: pre-existing router with no explicit `namingConsent` and no revocation that already has Arc-assigned
 *   `aN` names (`nextAccountNumber > 1` or stored derived `<provider>:aN` profiles) on the same root and linked key;
 * - `"none"`: otherwise (fails closed on moved root, replaced/cleared key, disabled router, or never-named router).
 */
export function resolveRouterAutoNamingConsent(
  record: ProviderRecord | undefined,
  options?: { hasArcNamedDerivedProfiles?: boolean },
): RouterAutoNamingConsentState {
  if (!record || !record.enabled || !isCliProxyProviderRecord(record)) {
    return "none";
  }
  const meta = readRouterPanelMeta(record.meta);
  const root = normalizeRouterUpstreamRootUrl(record.baseUrl);
  if (!meta?.managementKeyVaultItemId || !root) {
    return "none";
  }
  if (meta.namingConsent) {
    return meta.namingConsent.routerRoot === root &&
      meta.namingConsent.managementKeyVaultItemId === meta.managementKeyVaultItemId
      ? "saved"
      : "none";
  }
  if (meta.namingConsentRevoked) {
    return "none";
  }
  const alreadyNamedByArc = (meta.nextAccountNumber ?? 0) > 1 || options?.hasArcNamedDerivedProfiles === true;
  return alreadyNamedByArc ? "carried" : "none";
}

/**
 * True only when `record` is an enabled CLIProxyAPI router with saved or carried automatic account naming consent
 * bound to its current router root and linked management key (T-cd04bbac9d57).
 */
export function hasRouterAutoNamingConsent(
  record: ProviderRecord | undefined,
  options?: { hasArcNamedDerivedProfiles?: boolean },
): boolean {
  return resolveRouterAutoNamingConsent(record, options) !== "none";
}

/** True when a caller-supplied provider `meta` object attempts to set or clear server-owned `routerPanel`. */
export function hasProtectedRouterPanelMetaKey(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(meta, "routerPanel");
}

/**
 * Preserves server-owned `meta.routerPanel` from `existingMeta` across routine general provider edits.
 * When `rootOrTypeChanged` is true (G29), unlinks `managementKeyVaultItemId` and clears `pinnedSha256`
 * so the old router's management key is never sent to a different router root, while keeping `nextAccountNumber`
 * (Arc's monotonic counter on this row).
 */
export function mergePreservingRouterPanelMeta(
  incomingMeta: Record<string, unknown> | undefined,
  existingMeta: Record<string, unknown> | undefined,
  opts?: { rootOrTypeChanged?: boolean },
): Record<string, unknown> | undefined {
  const existingPanel = readRouterPanelMeta(existingMeta);
  if (!existingPanel) {
    return incomingMeta;
  }
  if (opts?.rootOrTypeChanged) {
    const kept: RouterPanelMeta | undefined =
      existingPanel.nextAccountNumber !== undefined
        ? { nextAccountNumber: existingPanel.nextAccountNumber }
        : undefined;
    return withRouterPanelMeta(incomingMeta, kept);
  }
  return withRouterPanelMeta(incomingMeta, existingPanel);
}

/** True when `record` is a CLIProxyAPI router with a linked operator management key. */
export function isLinkedRouterProvider(record: ProviderRecord | undefined): boolean {
  if (!record || !isCliProxyProviderRecord(record)) {
    return false;
  }
  return Boolean(readRouterPanelMeta(record.meta)?.managementKeyVaultItemId);
}

/**
 * The linked router a management-key request may go to: an enabled CLIProxyAPI row with a usable root and a linked
 * management key. Shared by the panel proxy and the usage read (`usage-key.ts`), so both send the key only to the
 * root of the row it was linked on.
 */
export function resolveEnabledRouterTarget(
  instanceId: string,
  getProviderFn: (id: string) => ProviderRecord | undefined,
): { upstreamRoot: string; managementKeyVaultItemId: string; pinnedSha256?: string } | null {
  const record = getProviderFn(instanceId);
  if (!record || !isCliProxyProviderRecord(record) || !record.enabled) {
    return null;
  }
  const upstreamRoot = normalizeRouterUpstreamRootUrl(record.baseUrl);
  if (!upstreamRoot) {
    return null;
  }
  const meta = readRouterPanelMeta(record.meta);
  if (!meta?.managementKeyVaultItemId) {
    return null;
  }
  return {
    upstreamRoot,
    managementKeyVaultItemId: meta.managementKeyVaultItemId,
    pinnedSha256: meta.pinnedSha256,
  };
}
