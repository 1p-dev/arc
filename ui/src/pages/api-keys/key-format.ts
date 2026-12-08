import { isMcpScope, mcpScopeLabel } from "@/lib/apiKeyScopes";
import type { SeatKeyView } from "@/lib/seatKeys";

/**
 * The API keys page's records and the words and dates it shows them in.
 * Pure, so the rows and the page only draw.
 */

export type ApiKeyRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  useCount: number;
  /** The contact a harness key speaks as; null on every other key. */
  contactId?: string | null;
  /** Present on a seat key an agent had made: which machine, whose seat, why it ended. */
  seat?: SeatKeyView;
};

export type KeyStatus = "active" | "revoked" | "expired";

export function keyStatus(k: Pick<ApiKeyRecord, "revokedAt" | "expiresAt">, nowMs = Date.now()): KeyStatus {
  if (k.revokedAt) return "revoked";
  if (k.expiresAt !== null && k.expiresAt <= nowMs) return "expired";
  return "active";
}

/**
 * The two kinds of key the page lists. A model key calls models through the
 * LLM endpoints; a harness key lets a coding harness (Claude Code, Codex,
 * Cursor) connect to Player One over MCP, as its own contact.
 */
export function isHarnessKey(k: Pick<ApiKeyRecord, "scopes">): boolean {
  return k.scopes.some(isMcpScope);
}

/** Active keys first, then expired, then revoked; newest first within each. */
export function sortKeys<T extends ApiKeyRecord>(keys: readonly T[], nowMs = Date.now()): T[] {
  const order: Record<KeyStatus, number> = { active: 0, expired: 1, revoked: 2 };
  return [...keys].sort((a, b) => order[keyStatus(a, nowMs)] - order[keyStatus(b, nowMs)] || b.createdAt - a.createdAt);
}

/** A past moment, short: "just now", "12m ago", "3d ago", then the date. */
export function relTime(ms: number, nowMs = Date.now()): string {
  const diff = nowMs - ms;
  if (diff < 60_000) return "just now";
  const m = Math.floor(diff / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return formatDate(ms);
}

/** A day, in the reader's own order with the month in words, so it never reads as the wrong date. */
export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** A moment ahead: "in 21h" within two days, otherwise the day. */
export function formatAhead(ms: number, nowMs = Date.now()): string {
  const diff = ms - nowMs;
  if (diff <= 0) return formatDate(ms);
  if (diff < 60 * 60_000) return `in ${Math.max(1, Math.round(diff / 60_000))}m`;
  if (diff < 48 * 60 * 60_000) return `in ${Math.round(diff / (60 * 60_000))}h`;
  return formatDate(ms);
}

/** A full timestamp for a hover title. */
export function fullTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

/**
 * What a model key may call, in the operator's words. The runtime's own names
 * (`completions`, `history.read`, `phone-line`) mean nothing to someone
 * reading a list of keys; an unknown one shows as it is.
 */
const SERVICE_SCOPE_LABELS: Record<string, string> = {
  completions: "Calls models",
  "completions.owner": "Owner",
  "history.read": "Reads chat history",
  "phone-line": "Phone line",
};

/** Whether a key is a plain LLM-endpoint (`completions`) key that may carry the owner switch. */
export function isPlainCompletionsKey(k: Pick<ApiKeyRecord, "scopes" | "seat">): boolean {
  return (
    k.seat === undefined &&
    k.scopes.includes("completions") &&
    k.scopes.every((scope) => scope === "completions" || scope === "completions.owner")
  );
}

/** Whether a plain LLM-endpoint key currently carries the owner switch. */
export function hasCompletionsOwner(k: Pick<ApiKeyRecord, "scopes">): boolean {
  return k.scopes.includes("completions.owner");
}

export function keyScopeLabel(scope: string): string {
  return isMcpScope(scope) ? mcpScopeLabel(scope) : SERVICE_SCOPE_LABELS[scope] ?? scope;
}

/** What the header's filter matches a key on: its name, its prefix and what it may do. */
export function keyMatches(k: Pick<ApiKeyRecord, "name" | "keyPrefix" | "scopes" | "seat">, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return true;
  const seat = k.seat ? [k.seat.machine, k.seat.agentId, k.seat.task ?? "", k.seat.division ?? ""] : [];
  return [k.name, k.keyPrefix, ...k.scopes.map(keyScopeLabel), ...seat].join(" ").toLocaleLowerCase().includes(q);
}

/**
 * A key section's count, as `SectionCount` draws it: "5 keys", or "2 of 5 keys"
 * while the filter narrows the list; nothing before the keys are read or when
 * there are none, since the empty state says that.
 */
export function keysCount(
  loaded: boolean,
  query: string,
  total: number,
  shown: number,
  noun: readonly [string, string],
): { value: number; total?: number; label: string } | undefined {
  if (!loaded || total === 0) return undefined;
  const label = total === 1 ? noun[0] : noun[1];
  return query ? { value: shown, total, label } : { value: total, label };
}
