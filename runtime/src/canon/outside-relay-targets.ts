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

import { isDeepStrictEqual } from "node:util";
import { normalizeAgentId } from "../routing/session-key.js";
import { isWellFormedSessionKey, normalizeSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";

/** Upper bound on entries in one agent's `outsideRelayTargets` list. */
export const OUTSIDE_RELAY_TARGETS_MAX = 50;

/** Upper bound on entries in one agent's `trustedRelayHooks` list. */
export const TRUSTED_RELAY_HOOKS_MAX = 50;

export const TRUSTED_WEBHOOK_HOOK_PREFIX = "webhook:";
export const TRUSTED_MAPPING_HOOK_PREFIX = "mapping:";

const WEBHOOK_ENDPOINT_ID_RE = /^whk_[A-Za-z0-9_-]{1,64}$/u;
const EXPLICIT_MAPPING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const AUTO_MAPPING_ID_RE = /^mapping-\d+$/iu;

/** Format a server-side `webhook_endpoints.id` (`whk_...`) into its namespaced trusted hook ID. */
export function formatTrustedWebhookHookId(endpointId: string | undefined | null): string | undefined {
  if (typeof endpointId !== "string") {
    return undefined;
  }
  const trimmed = endpointId.trim();
  if (!WEBHOOK_ENDPOINT_ID_RE.test(trimmed)) {
    return undefined;
  }
  return `${TRUSTED_WEBHOOK_HOOK_PREFIX}${trimmed}`;
}

/**
 * Format an explicit `hooks.mappings[].id` into its namespaced trusted hook ID.
 * Rejects positional auto-generated IDs (`mapping-1`, `mapping-2`, ...) and `whk_...` IDs
 * so registry endpoints and config mappings never share a namespace (T-1210 D1).
 */
export function formatTrustedMappingHookId(mappingId: string | undefined | null): string | undefined {
  if (typeof mappingId !== "string") {
    return undefined;
  }
  const trimmed = mappingId.trim();
  if (
    !EXPLICIT_MAPPING_ID_RE.test(trimmed) ||
    AUTO_MAPPING_ID_RE.test(trimmed) ||
    WEBHOOK_ENDPOINT_ID_RE.test(trimmed)
  ) {
    return undefined;
  }
  return `${TRUSTED_MAPPING_HOOK_PREFIX}${trimmed}`;
}

/**
 * Normalize one `trustedRelayHooks` entry into its canonical namespaced form:
 * - `webhook:whk_<id>` (or bare `whk_<id>`, normalized to `webhook:whk_<id>`)
 * - `mapping:<explicitId>` (rejects positional `mapping-N` and `whk_...` IDs)
 * Returns `null` for anything malformed, un-namespaced, positional, or wildcarded.
 */
export function normalizeTrustedRelayHookId(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith(TRUSTED_WEBHOOK_HOOK_PREFIX)) {
    return formatTrustedWebhookHookId(trimmed.slice(TRUSTED_WEBHOOK_HOOK_PREFIX.length)) ?? null;
  }
  if (trimmed.startsWith(TRUSTED_MAPPING_HOOK_PREFIX)) {
    return formatTrustedMappingHookId(trimmed.slice(TRUSTED_MAPPING_HOOK_PREFIX.length)) ?? null;
  }
  if (WEBHOOK_ENDPOINT_ID_RE.test(trimmed)) {
    return `${TRUSTED_WEBHOOK_HOOK_PREFIX}${trimmed}`;
  }
  return null;
}

/** True only for a valid namespaced trusted relay hook ID (`webhook:whk_...`, bare `whk_...`, or `mapping:<explicitId>`). */
export function isValidTrustedRelayHookId(raw: string | undefined | null): boolean {
  return normalizeTrustedRelayHookId(raw) !== null;
}

export type NormalizedTrustedRelayHooksResult = { ok: true; hooks: string[] } | { ok: false; reason: string };

/** Validate and normalize a list of concrete namespaced webhook/mapping IDs (deduplicated, sorted). */
export function normalizeTrustedRelayHooksList(raw: unknown): NormalizedTrustedRelayHooksResult {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      reason:
        "trustedRelayHooks must be an array of namespaced hook IDs (webhook:whk_... or mapping:<id>) or null to clear",
    };
  }
  if (raw.length > TRUSTED_RELAY_HOOKS_MAX) {
    return {
      ok: false,
      reason: `trustedRelayHooks may list at most ${TRUSTED_RELAY_HOOKS_MAX} hook IDs`,
    };
  }
  const normalized = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return {
        ok: false,
        reason: "every trustedRelayHooks entry must be a webhook:whk_... or mapping:<id> string",
      };
    }
    const canonical = normalizeTrustedRelayHookId(entry);
    if (!canonical) {
      return {
        ok: false,
        reason: `invalid trusted relay hook ID ${JSON.stringify(entry)}: use webhook:whk_... (or whk_...) for a registry webhook, or mapping:<explicit-id> for an explicit hooks.mappings entry (auto mapping-N IDs and wildcards are not allowed)`,
      };
    }
    normalized.add(canonical);
  }
  return { ok: true, hooks: Array.from(normalized).toSorted() };
}

/** Validate a per-agent `trustedRelayHooks` write value: a normalized list, or `null` to clear. */
export function normalizeTrustedRelayHooksValue(
  raw: unknown,
): { ok: true; hooks: string[] | null } | { ok: false; reason: string } {
  if (raw === null) {
    return { ok: true, hooks: null };
  }
  return normalizeTrustedRelayHooksList(raw);
}

/** Normalize an already-stored `trustedRelayHooks` array into its effective canonical set, or `null` when absent. */
export function readCanonicalTrustedRelayHooks(raw: readonly unknown[] | undefined): string[] | null {
  if (raw === undefined) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized = new Set<string>();
  for (const entry of raw) {
    const canonical = typeof entry === "string" ? normalizeTrustedRelayHookId(entry) : null;
    if (canonical) {
      normalized.add(canonical);
    }
  }
  return Array.from(normalized).toSorted();
}

/** True when two per-agent `trustedRelayHooks` values (`string[] | null`) represent the same setting. */
export function sameTrustedRelayHooks(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  return sameOutsideRelayTargets(a, b);
}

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

function ownProperty(container: unknown, key: string): unknown {
  if (container === null || typeof container !== "object" || Array.isArray(container)) {
    return undefined;
  }
  return Object.hasOwn(container, key) ? (container as Record<string, unknown>)[key] : undefined;
}

function agentPropertyMap(config: unknown, field: string): Map<string, unknown[]> {
  const map = new Map<string, unknown[]>();
  const list = ownProperty(ownProperty(config, "agents"), "list");
  if (!Array.isArray(list)) {
    return map;
  }
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const value = ownProperty(entry, field);
    if (value === undefined || value === null) {
      continue;
    }
    const rawId = ownProperty(entry, "id");
    const key = typeof rawId === "string" && rawId.trim() ? normalizeAgentId(rawId) : `#${i}`;
    const existing = map.get(key);
    if (existing) {
      existing.push(value);
    } else {
      map.set(key, [value]);
    }
  }
  return map;
}

function collectTrustedMappingIds(config: unknown): Set<string> {
  const ids = new Set<string>();
  const list = ownProperty(ownProperty(config, "agents"), "list");
  if (!Array.isArray(list)) {
    return ids;
  }
  for (const entry of list) {
    const rawHooks = ownProperty(entry, "trustedRelayHooks");
    if (!Array.isArray(rawHooks)) {
      continue;
    }
    for (const rawHook of rawHooks) {
      const normalized = typeof rawHook === "string" ? normalizeTrustedRelayHookId(rawHook) : null;
      if (normalized?.startsWith(TRUSTED_MAPPING_HOOK_PREFIX)) {
        ids.add(normalized.slice(TRUSTED_MAPPING_HOOK_PREFIX.length));
      }
    }
  }
  return ids;
}

function hookMappingsMatchingId(config: unknown, mappingId: string): unknown[] {
  const mappings = ownProperty(ownProperty(config, "hooks"), "mappings");
  if (!Array.isArray(mappings)) {
    return [];
  }
  const matched: unknown[] = [];
  for (const entry of mappings) {
    const rawId = ownProperty(entry, "id");
    if (typeof rawId === "string" && rawId.trim() === mappingId) {
      matched.push(entry);
    }
  }
  return matched;
}

/**
 * The `outsideRelayTargets`, `trustedRelayHooks`, and trusted `hooks.mappings`
 * paths that an agent config write would set, change, or remove.
 * Empty when none changed. Used by `requireAgentLeavesOperatorOnlyConfig` and
 * `site_admin update_config` so `config.patch`, `config.apply`, `config.set`,
 * and `site_admin` can never bypass the operator confirm card or silently
 * rewrite/collide a trusted hook mapping (T-1210 D1).
 */
export function changedOperatorOnlyOutsideRelayPaths(before: unknown, after: unknown): string[] {
  const changed: string[] = [];
  for (const field of ["outsideRelayTargets", "trustedRelayHooks"] as const) {
    const beforeDefaults = ownProperty(ownProperty(ownProperty(before, "agents"), "defaults"), field);
    const afterDefaults = ownProperty(ownProperty(ownProperty(after, "agents"), "defaults"), field);
    if (!isDeepStrictEqual(beforeDefaults ?? null, afterDefaults ?? null)) {
      changed.push(`agents.defaults.${field}`);
    }
    const beforeAgents = agentPropertyMap(before, field);
    const afterAgents = agentPropertyMap(after, field);
    const agentKeys = [...new Set([...beforeAgents.keys(), ...afterAgents.keys()])].toSorted();
    for (const key of agentKeys) {
      if (!isDeepStrictEqual(beforeAgents.get(key) ?? null, afterAgents.get(key) ?? null)) {
        changed.push(`agents.list[${key}].${field}`);
      }
    }
  }
  const trustedMappingIds = new Set([...collectTrustedMappingIds(before), ...collectTrustedMappingIds(after)]);
  if (trustedMappingIds.size > 0) {
    for (const mappingId of [...trustedMappingIds].toSorted()) {
      const beforeEntries = hookMappingsMatchingId(before, mappingId);
      const afterEntries = hookMappingsMatchingId(after, mappingId);
      if (!isDeepStrictEqual(beforeEntries, afterEntries)) {
        changed.push(`hooks.mappings[${mappingId}]`);
      }
    }
    const beforeTransformsDir = ownProperty(ownProperty(before, "hooks"), "transformsDir");
    const afterTransformsDir = ownProperty(ownProperty(after, "hooks"), "transformsDir");
    if (!isDeepStrictEqual(beforeTransformsDir ?? null, afterTransformsDir ?? null)) {
      changed.push("hooks.transformsDir");
    }
    if (trustedMappingIds.has("gmail")) {
      const beforePresets = ownProperty(ownProperty(before, "hooks"), "presets");
      const afterPresets = ownProperty(ownProperty(after, "hooks"), "presets");
      if (!isDeepStrictEqual(beforePresets ?? null, afterPresets ?? null)) {
        changed.push("hooks.presets");
      }
      const beforeGmail = ownProperty(ownProperty(before, "hooks"), "gmail");
      const afterGmail = ownProperty(ownProperty(after, "hooks"), "gmail");
      if (!isDeepStrictEqual(beforeGmail ?? null, afterGmail ?? null)) {
        changed.push("hooks.gmail");
      }
    }
  }
  return changed;
}

export const OUTSIDE_RELAY_AGENT_WRITE_REFUSAL =
  "outsideRelayTargets, trustedRelayHooks, and trusted hooks.mappings entries are operator-only; an agent cannot set, change or remove them through config writes. Use site_admin update_agent to ask the operator on a confirm card (or let the operator edit them directly)";
