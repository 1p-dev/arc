/**
 * Notification & inbox item tags (A1 confirmed by Frank, 30 Nov 2026).
 *
 * One inbox holds every item; tags let the UI and callers build separate lists
 * and filters from that single store.
 *
 * Fixed vs free-form:
 * - Fixed tags use a reserved `<namespace>:` prefix (`source:`, `kind:`,
 *   `recipient:`, `channel:`, `project:`, `scope:`) and are derived only by the
 *   system from authoritative fields.
 * - Free-form tags are plain lowercase slugs (`/^[a-z0-9][a-z0-9._-]{0,63}$/`)
 *   and may NEVER contain `:`, so callers cannot spoof system axes.
 */

import { NOTIFICATION_KINDS, type NotificationKind } from "./contract.js";

export const RESERVED_NOTIFICATION_TAG_PREFIXES = [
  "source:",
  "kind:",
  "recipient:",
  "channel:",
  "flow:",
  "project:",
  "scope:",
] as const;

/** On an entry about the whole installation: every real project's Inbox lists it beside the project's own. */
export const INSTALLATION_SCOPE_TAG = "scope:installation";

export type ReservedNotificationTagPrefix = (typeof RESERVED_NOTIFICATION_TAG_PREFIXES)[number];

export const NOTIFICATION_SOURCE_KINDS = [
  "agent",
  "flow",
  "job",
  "cron",
  "webhook",
  "harness",
  "contact",
  "system",
] as const;
export type NotificationSourceKind = (typeof NOTIFICATION_SOURCE_KINDS)[number];

export const NOTIFICATION_RECIPIENT_ROLES = ["operator", "other", "teammate", "external"] as const;
export type NotificationRecipientRole = (typeof NOTIFICATION_RECIPIENT_ROLES)[number];

export const MAX_FREE_FORM_NOTIFICATION_TAGS = 16;
export const MAX_NOTIFICATION_TAG_FILTER_TERMS = 64;

const KNOWN_SOURCE_KINDS = new Set<string>(NOTIFICATION_SOURCE_KINDS);
const KNOWN_NOTIFICATION_KINDS = new Set<string>(NOTIFICATION_KINDS);
const CHANNEL_ID_TAG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FREE_FORM_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILTER_TAG_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

export function isReservedNotificationTag(tag: string): boolean {
  const normalized = tag.trim().toLowerCase();
  return RESERVED_NOTIFICATION_TAG_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export type ParseFreeFormTagResult = { ok: true; tag: string } | { ok: false; error: string };

/** Validate and normalize one caller-supplied free-form tag (colons refused). */
export function parseFreeFormNotificationTag(raw: string): ParseFreeFormTagResult {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { ok: false, error: "tag_empty" };
  }
  if (normalized.includes(":")) {
    return { ok: false, error: "reserved_tag_prefix" };
  }
  if (!FREE_FORM_TAG_PATTERN.test(normalized)) {
    return { ok: false, error: "invalid_tag_format" };
  }
  return { ok: true, tag: normalized };
}

export type ParseFreeFormTagsResult = { ok: true; tags: string[] } | { ok: false; error: string };

/** Validate a caller-supplied list of free-form tags at write boundaries. */
export function parseFreeFormNotificationTags(raw: readonly string[] | undefined): ParseFreeFormTagsResult {
  if (!raw || raw.length === 0) {
    return { ok: true, tags: [] };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, error: "invalid_tag_type" };
    }
    const parsed = parseFreeFormNotificationTag(entry);
    if (!parsed.ok) {
      return parsed;
    }
    if (!seen.has(parsed.tag)) {
      seen.add(parsed.tag);
      out.push(parsed.tag);
      if (out.length > MAX_FREE_FORM_NOTIFICATION_TAGS) {
        return { ok: false, error: "too_many_tags" };
      }
    }
  }
  return { ok: true, tags: out };
}

/** Defensive normalizer: keeps valid free-form tags, drops reserved/invalid entries, caps count. */
export function sanitizeFreeFormNotificationTags(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      continue;
    }
    const parsed = parseFreeFormNotificationTag(entry);
    if (!parsed.ok || seen.has(parsed.tag)) {
      continue;
    }
    seen.add(parsed.tag);
    out.push(parsed.tag);
    if (out.length >= MAX_FREE_FORM_NOTIFICATION_TAGS) {
      break;
    }
  }
  return out;
}

/** Extract only the free-form (non-reserved) tags from an existing tag list. */
export function extractFreeFormNotificationTags(tags: readonly string[] | undefined): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  return sanitizeFreeFormNotificationTags(tags.filter((tag) => typeof tag === "string" && !tag.includes(":")));
}

/** Extract the system `kind:*` tag from an existing tag list, when valid. */
export function extractNotificationKindFromTags(tags: readonly string[] | undefined): NotificationKind | undefined {
  if (!tags || tags.length === 0) {
    return undefined;
  }
  for (const tag of tags) {
    if (typeof tag === "string" && tag.startsWith("kind:")) {
      const value = tag.slice("kind:".length);
      if (KNOWN_NOTIFICATION_KINDS.has(value)) {
        return value as NotificationKind;
      }
    }
  }
  return undefined;
}

function normalizeTagToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

export type BuildNotificationTagsParams = {
  sourceKind: string;
  kind: NotificationKind;
  recipientRole?: NotificationRecipientRole;
  /** When targeting a non-operator contact, also emits `recipient:contact:<id>`. */
  recipientContactId?: string;
  channels?: readonly string[];
  /** Flow name for flow-sourced items; emits `flow:<name>` when valid. */
  flowName?: string;
  projectId?: string;
  /** The entry is about the whole installation; emits `scope:installation`. */
  installationWide?: boolean;
  customTags?: readonly string[];
};

/**
 * Build the canonical, deduplicated tag list for an inbox item or delivery:
 * system-owned fixed tags first, followed by validated free-form tags.
 */
export function buildNotificationTags(params: BuildNotificationTagsParams): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (tag: string | undefined): void => {
    if (!tag || seen.has(tag)) {
      return;
    }
    seen.add(tag);
    out.push(tag);
  };

  const sourceKind = normalizeTagToken(params.sourceKind);
  if (sourceKind && KNOWN_SOURCE_KINDS.has(sourceKind)) {
    push(`source:${sourceKind}`);
  }
  push(`kind:${params.kind}`);
  const recipientRole = params.recipientRole ?? "operator";
  push(`recipient:${recipientRole}`);
  const recipientContactId = params.recipientContactId?.trim();
  if (recipientContactId && recipientRole !== "operator") {
    push(`recipient:contact:${recipientContactId}`);
  }
  for (const channel of params.channels ?? []) {
    const id = normalizeTagToken(channel);
    if (id && CHANNEL_ID_TAG_PATTERN.test(id)) {
      push(`channel:${id}`);
    }
  }
  const flowName = normalizeTagToken(params.flowName);
  if (flowName && FREE_FORM_TAG_PATTERN.test(flowName)) {
    push(`flow:${flowName}`);
  }
  const projectId = params.projectId?.trim();
  if (projectId) {
    push(`project:${projectId}`);
  }
  if (params.installationWide) {
    push(INSTALLATION_SCOPE_TAG);
  }
  for (const custom of sanitizeFreeFormNotificationTags(params.customTags)) {
    push(custom);
  }
  return out;
}

export type NotificationTagFilter = {
  /** Item must carry ALL of these tags (AND across axes). */
  readonly all?: readonly string[];
  /** Item must carry AT LEAST ONE of these tags (OR within an axis). */
  readonly any?: readonly string[];
  /** Item must carry NONE of these tags. */
  readonly exclude?: readonly string[];
};

function parseFilterTagList(raw: unknown): { ok: true; tags: string[] } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, tags: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "invalid_tag_filter" };
  }
  if (raw.length > MAX_NOTIFICATION_TAG_FILTER_TERMS) {
    return { ok: false, error: "tag_filter_too_large" };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, error: "invalid_tag_filter" };
    }
    const trimmed = item.trim();
    const isProject = trimmed.startsWith("project:");
    const isRecipientContact = trimmed.startsWith("recipient:contact:");
    const preserveCase = isProject || isRecipientContact;
    const normalized = preserveCase ? trimmed : trimmed.toLowerCase();
    const casePreservedSuffix = isProject
      ? normalized.slice("project:".length)
      : isRecipientContact
        ? normalized.slice("recipient:contact:".length)
        : "";
    if (
      !normalized ||
      (preserveCase && (!casePreservedSuffix || /\s/.test(casePreservedSuffix))) ||
      (!preserveCase && !FILTER_TAG_PATTERN.test(normalized))
    ) {
      return { ok: false, error: "invalid_tag_filter" };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return { ok: true, tags: out };
}

/**
 * Parse a tag filter from an RPC or API boundary. Accepts either a single tag
 * string shorthand (`"source:flow"`) or `{ all?, any?, exclude? }`.
 */
export function normalizeNotificationTagFilter(
  raw: unknown,
): { ok: true; filter: NotificationTagFilter | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, filter: undefined };
  }
  if (typeof raw === "string") {
    const list = parseFilterTagList([raw]);
    if (!list.ok) {
      return list;
    }
    return { ok: true, filter: list.tags.length > 0 ? { all: list.tags } : undefined };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_tag_filter" };
  }
  const record = raw as Record<string, unknown>;
  const all = parseFilterTagList(record.all);
  if (!all.ok) {
    return all;
  }
  const any = parseFilterTagList(record.any);
  if (!any.ok) {
    return any;
  }
  const exclude = parseFilterTagList(record.exclude);
  if (!exclude.ok) {
    return exclude;
  }
  const totalTerms = all.tags.length + any.tags.length + exclude.tags.length;
  if (totalTerms > MAX_NOTIFICATION_TAG_FILTER_TERMS) {
    return { ok: false, error: "tag_filter_too_large" };
  }
  if (totalTerms === 0) {
    return { ok: true, filter: undefined };
  }
  return {
    ok: true,
    filter: {
      ...(all.tags.length > 0 ? { all: all.tags } : {}),
      ...(any.tags.length > 0 ? { any: any.tags } : {}),
      ...(exclude.tags.length > 0 ? { exclude: exclude.tags } : {}),
    },
  };
}

/** Pure specification for tag-filter matching (mirrored by SQL `json_each` queries). */
export function matchesNotificationTagFilter(
  itemTags: readonly string[],
  filter: NotificationTagFilter | undefined,
): boolean {
  if (!filter) {
    return true;
  }
  const set = new Set(itemTags);
  if (filter.all && filter.all.length > 0) {
    for (const tag of filter.all) {
      if (!set.has(tag)) {
        return false;
      }
    }
  }
  if (filter.any && filter.any.length > 0) {
    if (!filter.any.some((tag) => set.has(tag))) {
      return false;
    }
  }
  if (filter.exclude && filter.exclude.length > 0) {
    for (const tag of filter.exclude) {
      if (set.has(tag)) {
        return false;
      }
    }
  }
  return true;
}
