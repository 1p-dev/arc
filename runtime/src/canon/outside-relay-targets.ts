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

const RESERVED_MAIL_MAPPING_IDS = new Set(["gmail"]);
const MAIL_SOURCE_EXACT = new Set([
  "gmail",
  "email",
  "mail",
  "imap",
  "smtp",
  "pop3",
  "gmail-watcher",
  "email-channel",
  "inbound-email",
  "inbound-mail",
]);
const MAIL_SOURCE_PREFIX_RE = /^(?:gmail|email|mail)[:_\-/]/u;
const MAIL_HOOK_SESSION_KEY_RE = /^(?:agent:[^:]+:)?hook:(?:gmail|email|mail)(?::|$)/u;
const MAIL_TEMPLATE_MESSAGES_RE = /\{\{\s*(?:payload\.)?messages(?:\s*\}\}|\[|\.)/iu;
const MAIL_TEMPLATE_OBJECT_RE = /\{\{\s*(?:payload\.)?(?:gmail|email|mail)(?:\s*\}\}|\[|\.)/iu;
const MAIL_TEMPLATE_SUBJECT_RE = /\{\{\s*(?:payload\.)?subject\s*\}\}/iu;
const MAIL_TEMPLATE_HEADER_OR_BODY_RE = /\{\{\s*(?:payload\.)?(?:from|sender|body|snippet|html|text)\s*\}\}/iu;

export const MAIL_HOOK_REFUSAL_DETAIL =
  "hooks carrying email (including the built-in Gmail preset and mail-carrying mappings) cannot be named in trustedRelayHooks";

/** True when a `hooks.mappings[].id` is a reserved mail preset ID (such as `gmail`). */
export function isReservedMailMappingId(mappingId: string | undefined | null): boolean {
  if (typeof mappingId !== "string") {
    return false;
  }
  return RESERVED_MAIL_MAPPING_IDS.has(mappingId.trim().toLowerCase());
}

function isMailSourceName(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return MAIL_SOURCE_EXACT.has(normalized) || MAIL_SOURCE_PREFIX_RE.test(normalized);
}

/** True when a session key belongs to a mail hook ingress namespace (`hook:gmail:*`, `hook:email:*`, `hook:mail:*`). */
export function isMailHookSessionKey(sessionKey: string | undefined | null): boolean {
  if (typeof sessionKey !== "string") {
    return false;
  }
  return MAIL_HOOK_SESSION_KEY_RE.test(sessionKey.trim().toLowerCase());
}

const MAIL_TOP_LEVEL_SENDER_KEYS = new Set(["from", "sender"]);
const MAIL_BODY_KEYS = new Set([
  "body",
  "snippet",
  "raw",
  "text",
  "html",
  "body-plain",
  "stripped-text",
  "body-html",
  "stripped-html",
  "textbody",
  "htmlbody",
]);

function hasMailObjectFields(
  obj: Record<string, unknown>,
  opts: { allowSenderAndBodyWithoutSubject: boolean },
): boolean {
  let hasFrom = false;
  let hasSubject = false;
  let hasMailBody = false;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "string") {
      continue;
    }
    const lower = key.toLowerCase();
    if (MAIL_TOP_LEVEL_SENDER_KEYS.has(lower) && value.trim().length > 0) {
      hasFrom = true;
    } else if (lower === "subject") {
      hasSubject = true;
    } else if (MAIL_BODY_KEYS.has(lower)) {
      hasMailBody = true;
    }
  }
  if (hasFrom && hasSubject) {
    return true;
  }
  if (hasSubject && hasMailBody) {
    return true;
  }
  return opts.allowSenderAndBodyWithoutSubject && hasFrom && hasMailBody;
}

/**
 * True when an inbound hook payload carries mail/Gmail watcher markers:
 * - `source: "gmail"|"email"|"mail"|...`
 * - Gmail watcher `messages: [{ from, subject, snippet/body/raw }]`
 * - Top-level email-to-webhook forwarder shapes (case-insensitive `from`/`sender` + `subject`,
 *   or `subject` + mail body key such as SendGrid, Mailgun, or Postmark).
 */
export function isMailHookPayload(payload: Record<string, unknown> | undefined | null): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return false;
  }
  for (const [key, value] of Object.entries(payload)) {
    if (key.toLowerCase() === "source" && typeof value === "string" && isMailSourceName(value)) {
      return true;
    }
  }
  if (hasMailObjectFields(payload, { allowSenderAndBodyWithoutSubject: false })) {
    return true;
  }
  const messages = payload.messages;
  if (Array.isArray(messages) && messages.length > 0) {
    for (const item of messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      if (hasMailObjectFields(item as Record<string, unknown>, { allowSenderAndBodyWithoutSubject: true })) {
        return true;
      }
    }
  }
  return false;
}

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
 * Rejects positional auto-generated IDs (`mapping-1`, `mapping-2`, ...), `whk_...` IDs
 * so registry endpoints and config mappings never share a namespace (T-1210 D1),
 * and reserved mail preset IDs (`gmail`, T-1211).
 */
export function formatTrustedMappingHookId(mappingId: string | undefined | null): string | undefined {
  if (typeof mappingId !== "string") {
    return undefined;
  }
  const trimmed = mappingId.trim();
  if (
    !EXPLICIT_MAPPING_ID_RE.test(trimmed) ||
    AUTO_MAPPING_ID_RE.test(trimmed) ||
    WEBHOOK_ENDPOINT_ID_RE.test(trimmed) ||
    isReservedMailMappingId(trimmed)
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
    const trimmedEntry = entry.trim();
    if (
      trimmedEntry.startsWith(TRUSTED_MAPPING_HOOK_PREFIX) &&
      isReservedMailMappingId(trimmedEntry.slice(TRUSTED_MAPPING_HOOK_PREFIX.length))
    ) {
      return {
        ok: false,
        reason: `trustedRelayHooks cannot name ${JSON.stringify(entry)}: ${MAIL_HOOK_REFUSAL_DETAIL}`,
      };
    }
    const canonical = normalizeTrustedRelayHookId(entry);
    if (!canonical) {
      return {
        ok: false,
        reason: `invalid trusted relay hook ID ${JSON.stringify(entry)}: use webhook:whk_... (or whk_...) for a registry webhook, or mapping:<explicit-id> for an explicit non-mail hooks.mappings entry (auto mapping-N IDs, wildcards, and mail hooks are not allowed)`,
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
        reason: `invalid chat ${JSON.stringify(entry)} for the list of chats that outside messages can reach: only a helper chat's full key, agent:<id>:subagent:<id>, is allowed (no wildcards or operator chats)`,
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

function normalizeHookSubPath(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim().replace(/^\/+/u, "").replace(/\/+$/u, "").toLowerCase();
}

function normalizeHooksBasePath(raw: unknown): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed === "/") {
    return "/hooks";
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.replace(/\/+$/u, "");
}

function extractGmailWatcherSubPath(
  hooks: unknown,
): { kind: "none" } | { kind: "path"; subPath: string } | { kind: "ambiguous" } {
  const rawUrl = ownProperty(ownProperty(hooks, "gmail"), "hookUrl");
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { kind: "none" };
  }
  const trimmed = rawUrl.trim();
  let pathname: string;
  try {
    if (trimmed.includes("://")) {
      pathname = new URL(trimmed).pathname;
    } else if (trimmed.startsWith("/")) {
      pathname = new URL(trimmed, "http://127.0.0.1").pathname;
    } else {
      return { kind: "ambiguous" };
    }
  } catch {
    return { kind: "ambiguous" };
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname when percent-decoding fails.
  }
  const loweredPath = pathname.toLowerCase();
  const basePath = normalizeHooksBasePath(ownProperty(hooks, "path")).toLowerCase();
  const prefixes = [`${basePath}/`, "/webhooks/", "/hooks/"];
  for (const prefix of prefixes) {
    if (loweredPath.startsWith(prefix)) {
      const subPath = normalizeHookSubPath(loweredPath.slice(prefix.length));
      return subPath ? { kind: "path", subPath } : { kind: "ambiguous" };
    }
  }
  return { kind: "ambiguous" };
}

function templateReferencesMailPayload(template: unknown): boolean {
  if (typeof template !== "string" || !template.includes("{{")) {
    return false;
  }
  if (MAIL_TEMPLATE_MESSAGES_RE.test(template) || MAIL_TEMPLATE_OBJECT_RE.test(template)) {
    return true;
  }
  return MAIL_TEMPLATE_SUBJECT_RE.test(template) && MAIL_TEMPLATE_HEADER_OR_BODY_RE.test(template);
}

/**
 * Inspect one `hooks.mappings` entry (with its enclosing `hooks` config) to decide
 * whether it carries mail or fails closed because it cannot be verified not to carry mail
 * (T-1211, Mai's (b) ruling). Returns a short refusal reason, or `null` when the mapping
 * is a concrete, declarative non-mail mapping.
 */
export function describeMailCarryingHookMapping(mapping: unknown, hooks?: unknown): string | null {
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    return "mapping entry is malformed (fails closed)";
  }
  const rawId = ownProperty(mapping, "id");
  if (typeof rawId === "string" && isReservedMailMappingId(rawId)) {
    return "uses the reserved built-in Gmail preset ID";
  }
  const transform = ownProperty(mapping, "transform");
  if (transform !== undefined && transform !== null) {
    return "uses a custom transform module, which cannot be verified not to carry email (fails closed)";
  }
  const match = ownProperty(mapping, "match");
  const matchSource = ownProperty(match, "source");
  if (typeof matchSource === "string" && isMailSourceName(matchSource)) {
    return `matches a mail source (${matchSource.trim()})`;
  }
  const matchPath = normalizeHookSubPath(ownProperty(match, "path"));
  if (!matchPath) {
    return "has no match.path (catch-all mappings can receive Gmail/email hooks and fail closed)";
  }
  if (matchPath === "gmail" || matchPath.startsWith("gmail/")) {
    return `matches the Gmail hook path (${matchPath})`;
  }
  const watcher = extractGmailWatcherSubPath(hooks);
  if (watcher.kind === "ambiguous") {
    return "hooks.gmail.hookUrl could not be resolved to a hook path (fails closed)";
  }
  if (watcher.kind === "path" && matchPath === watcher.subPath) {
    return `matches the Gmail watcher hookUrl target (${matchPath})`;
  }
  if (isMailHookSessionKey(ownProperty(mapping, "sessionKey") as string | undefined)) {
    return "targets a mail hook session key";
  }
  if (
    templateReferencesMailPayload(ownProperty(mapping, "messageTemplate")) ||
    templateReferencesMailPayload(ownProperty(mapping, "textTemplate"))
  ) {
    return "references email payload fields in its template";
  }
  return null;
}

/**
 * Check one `trustedRelayHooks` entry against the enclosing config (`hooks.mappings`,
 * `hooks.gmail`, `hooks.path`) to refuse `mapping:gmail` and any mapping that carries
 * mail or cannot be verified not to carry mail (fails closed). Registry webhooks
 * (`webhook:whk_...`) are allowed here (and checked at runtime if fed a mail payload).
 */
export function describeTrustedRelayHookPolicyRefusal(rawHookId: string, config: unknown): string | null {
  const trimmed = rawHookId.trim();
  if (
    trimmed.startsWith(TRUSTED_MAPPING_HOOK_PREFIX) &&
    isReservedMailMappingId(trimmed.slice(TRUSTED_MAPPING_HOOK_PREFIX.length))
  ) {
    return `${trimmed} cannot be named in trustedRelayHooks: ${MAIL_HOOK_REFUSAL_DETAIL}`;
  }
  const canonical = normalizeTrustedRelayHookId(trimmed);
  if (!canonical || canonical.startsWith(TRUSTED_WEBHOOK_HOOK_PREFIX)) {
    return null;
  }
  const mappingId = canonical.slice(TRUSTED_MAPPING_HOOK_PREFIX.length);
  const hooks = ownProperty(config, "hooks");
  const matchingEntries = hookMappingsMatchingId(config, mappingId);
  if (matchingEntries.length === 0) {
    return `${canonical} cannot be named in trustedRelayHooks: no hooks.mappings entry with id ${JSON.stringify(mappingId)} exists, so it cannot be verified not to carry email (fails closed)`;
  }
  for (const entry of matchingEntries) {
    const reason = describeMailCarryingHookMapping(entry, hooks);
    if (reason) {
      return `${canonical} cannot be named in trustedRelayHooks: ${reason}. Hooks carrying email are not allowed.`;
    }
  }
  return null;
}

/** Validate a normalized `trustedRelayHooks` value against live config to refuse mail hooks. */
export function validateTrustedRelayHooksAgainstConfig(
  hooks: readonly string[] | null,
  config: unknown,
): { ok: true } | { ok: false; reason: string } {
  if (!hooks || hooks.length === 0) {
    return { ok: true };
  }
  for (const hookId of hooks) {
    const refusal = describeTrustedRelayHookPolicyRefusal(hookId, config);
    if (refusal) {
      return { ok: false, reason: refusal };
    }
  }
  return { ok: true };
}

/**
 * Refusal lines for any `trustedRelayHooks` entry (under `agents.defaults` or
 * `agents.list[]`) that a config write introduces or turns into a mail-carrying
 * hook mapping (`mapping:gmail`, Gmail watcher path/source, mail template,
 * transform, catch-all, or undefined mapping). Runs for ALL callers (operator and
 * agent) on `config.patch`, `config.apply`, `config.set`, and `site_admin`.
 * An unchanged legacy entry on an unrelated config edit is not wedged here (and
 * remains blocked fail-closed at relay time).
 */
export function trustedRelayHooksMailConfigRefusals(before: unknown, after: unknown): string[] {
  const refusals: string[] = [];
  const seen = new Set<string>();
  const hooksChanged = !isDeepStrictEqual(ownProperty(before, "hooks") ?? null, ownProperty(after, "hooks") ?? null);

  const checkField = (pathLabel: string, beforeVal: unknown, afterVal: unknown) => {
    if (!Array.isArray(afterVal)) {
      return;
    }
    const fieldChanged = !isDeepStrictEqual(beforeVal ?? null, afterVal);
    const beforeEntries = Array.isArray(beforeVal) ? beforeVal : [];
    for (const entry of afterVal) {
      if (typeof entry !== "string") {
        continue;
      }
      const refusal = describeTrustedRelayHookPolicyRefusal(entry, after);
      if (!refusal) {
        continue;
      }
      const alreadyDisallowed =
        !fieldChanged &&
        !hooksChanged &&
        beforeEntries.includes(entry) &&
        describeTrustedRelayHookPolicyRefusal(entry, before) !== null;
      if (alreadyDisallowed) {
        continue;
      }
      const line = `${pathLabel}: ${refusal}`;
      if (!seen.has(line)) {
        seen.add(line);
        refusals.push(line);
      }
    }
  };

  checkField(
    "agents.defaults.trustedRelayHooks",
    ownProperty(ownProperty(ownProperty(before, "agents"), "defaults"), "trustedRelayHooks"),
    ownProperty(ownProperty(ownProperty(after, "agents"), "defaults"), "trustedRelayHooks"),
  );

  const beforeAgents = agentPropertyMap(before, "trustedRelayHooks");
  const afterAgents = agentPropertyMap(after, "trustedRelayHooks");
  for (const [key, afterValues] of afterAgents.entries()) {
    const beforeValues = beforeAgents.get(key) ?? [];
    for (let i = 0; i < afterValues.length; i++) {
      checkField(`agents.list[${key}].trustedRelayHooks`, beforeValues[i], afterValues[i]);
    }
  }

  return refusals;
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
  }
  return changed;
}

export const OUTSIDE_RELAY_AGENT_WRITE_REFUSAL =
  "outsideRelayTargets, trustedRelayHooks, and trusted hooks.mappings entries are operator-only; an agent cannot set, change or remove them through config writes. Use site_admin update_agent to ask the operator on a confirm card (or let the operator edit them directly)";
