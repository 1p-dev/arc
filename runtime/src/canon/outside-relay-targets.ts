/**
 * Canonical validation and comparison for per-agent `outsideRelayTargets`
 * (T-1209 #1160, T-1210): the exact `agent:<id>:subagent:<id>` session keys
 * that an agent's outside turns (webhooks, cron, email, contacts) may message
 * across the outside team-chat fence.
 *
 * One owner for every reader and writer: `team-chat/target.ts`,
 * `permission-requests`, `site_admin update_agent`, and the operator's Agents
 * page RPC all validate and normalize through here so a card, a save, and the
 * runtime fence can never disagree.
 */

import { isWellFormedSessionKey, normalizeSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

/** Upper bound on entries in one agent's `outsideRelayTargets` list. */
export const OUTSIDE_RELAY_TARGETS_MAX = 50;

/**
 * True only for a canonical, well-formed `agent:<id>:subagent:<id>` key with no
 * wildcards or whitespace. Non-subagent keys (operator `main`, `dashboard:*`,
 * `aa:*`, `webchat:*`, channel DMs, `:acp:`, bare `subagent:*`, or `*`) are
 * never valid outside relay targets.
 */
export function isCanonicalSubagentKey(sessionKey: string | undefined | null): boolean {
  const folded = normalizeSessionKey(sessionKey);
  if (!folded || /\s/u.test(folded) || !isWellFormedSessionKey(folded) || folded.includes("*")) {
    return false;
  }
  const parsed = parseAgentSessionKey(folded);
  return Boolean(parsed && parsed.rest.startsWith("subagent:"));
}

export type NormalizedOutsideRelayTargetsResult = { ok: true; targets: string[] } | { ok: false; reason: string };

/** Validate and normalize a list of canonical `agent:<id>:subagent:<id>` targets (deduplicated, sorted). */
export function normalizeOutsideRelayTargetsList(raw: unknown): NormalizedOutsideRelayTargetsResult {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      reason:
        "outsideRelayTargets must be an array of canonical agent:<id>:subagent:<id> session keys (or null to clear)",
    };
  }
  if (raw.length > OUTSIDE_RELAY_TARGETS_MAX) {
    return {
      ok: false,
      reason: `outsideRelayTargets may list at most ${OUTSIDE_RELAY_TARGETS_MAX} session keys`,
    };
  }
  const normalized = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return {
        ok: false,
        reason: "every outsideRelayTargets entry must be a canonical agent:<id>:subagent:<id> session key string",
      };
    }
    if (!isCanonicalSubagentKey(entry)) {
      return {
        ok: false,
        reason: `invalid outside relay target ${JSON.stringify(entry)}: only canonical agent:<id>:subagent:<id> session keys (no wildcards or operator chats) are allowed`,
      };
    }
    normalized.add(normalizeSessionKey(entry));
  }
  return { ok: true, targets: Array.from(normalized).toSorted() };
}

/** Validate a per-agent `outsideRelayTargets` write value: a canonical list, or `null` to clear the override. */
export function normalizeOutsideRelayTargetsValue(
  raw: unknown,
): { ok: true; targets: string[] | null } | { ok: false; reason: string } {
  if (raw === null) {
    return { ok: true, targets: null };
  }
  return normalizeOutsideRelayTargetsList(raw);
}

/**
 * Normalize an already-stored config array into its effective canonical set
 * (the exact entries the runtime fence honours), or `null` when absent.
 */
export function readCanonicalOutsideRelayTargets(raw: readonly unknown[] | undefined): string[] | null {
  if (raw === undefined) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === "string" && isCanonicalSubagentKey(entry)) {
      normalized.add(normalizeSessionKey(entry));
    }
  }
  return Array.from(normalized).toSorted();
}

/** True when two per-agent `outsideRelayTargets` values (`string[] | null`) represent the same setting. */
export function sameOutsideRelayTargets(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === null || right === null) {
    return left === right;
  }
  if (left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}
