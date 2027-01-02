/**
 * Canonical unified inbox entry fields.
 *
 * One place declares every optional unified-inbox field on `operator_requests`,
 * its SQLite column spec, its runtime type, its write-boundary validation, and
 * its serialization/hydration. Adding or dropping a field is one change here
 * (plus its schema/tool surface if user-facing).
 *
 * Pure leaf module: imports no store, registry, or gateway stack so
 * `orchestration-schema.ts`, `registry.ts`, tools, and RPC handlers can all
 * share it without cycles.
 */

import { isAllowedChoiceIcon, normaliseChoiceColour } from "../../canon/lucide-icons.js";
import type {
  InboxConversationState,
  InboxEntryChatBody,
  InboxOptionColour,
  InboxOptionFromCard,
  InboxThreadPointer,
} from "./inbox-conversation-contract.js";

export type { InboxConversationState, InboxEntryChatBody, InboxOptionColour, InboxOptionFromCard, InboxThreadPointer };

export const INBOX_ENTRY_PRIORITIES = ["high", "normal", "low"] as const;
export type InboxEntryPriority = (typeof INBOX_ENTRY_PRIORITIES)[number];

/** Legacy step 1 body union kinds (kept readable for old rows; refused on new writes). */
export const INBOX_ENTRY_BODY_KINDS = ["cards", "html", "url", "mockup"] as const;
export type InboxEntryBodyKind = (typeof INBOX_ENTRY_BODY_KINDS)[number];

/** Maximum serialized UTF-8 JSON size for `operator_requests.body` (64 KB). */
export const MAX_INBOX_ENTRY_BODY_BYTES = 64 * 1024;
/** Maximum number of `ui_show` cards attached to one entry body. */
export const MAX_INBOX_ENTRY_BODY_CARDS = 10;
export const MAX_INBOX_ENTRY_TAGLINE_LENGTH = 280;
export const MAX_INBOX_ENTRY_PEOPLE = 50;
export const MAX_INBOX_ENTRY_PERSON_ID_LENGTH = 128;
export const MAX_INBOX_ENTRY_REPLY_TO_LENGTH = 256;
export const MAX_INBOX_OPTION_EFFECT_LENGTH = 200;
export const MAX_INBOX_OUTCOME_LENGTH = 4_000;
/** Maximum number of prior revisions kept on an entry (newest first; older ones dropped). */
export const MAX_INBOX_ENTRY_REVISIONS = 5;
/** Maximum number of thread reply pointers kept on one entry (oldest dropped past cap). */
export const MAX_INBOX_THREAD_POINTERS = 50;
/** Default undo window for `operator.dismissRequest` (10 seconds). */
export const DEFAULT_DISMISS_UNDO_WINDOW_MS = 10_000;
/** Maximum undo window accepted by `operator.dismissRequest` (30 seconds). */
export const MAX_DISMISS_UNDO_WINDOW_MS = 30_000;
/** Time after an operator reply turn with no assistant output before state becomes `no_reply_yet` (10 minutes). */
export const INBOX_NO_REPLY_YET_MS = 10 * 60_000;

/** Canonical `ui_show` card id format (`ui-cards/ids.ts`). */
const UI_CARD_ID_RE = /^ui_[a-z2-7]{20}$/;

/**
 * Legacy step 1 body block shapes, retained only so rows written before step 2b
 * continue to hydrate and render cleanly without breaking list or thread reads.
 */
export type InboxEntryLegacyCardsBodyBlock = {
  kind: "cards";
  recipe: string;
  data: Record<string, unknown>;
  title?: string;
};

export type InboxEntryLegacyHtmlBodyBlock = {
  kind: "html";
  workspacePath: string;
  title?: string;
};

export type InboxEntryLegacyUrlBodyBlock = {
  kind: "url";
  href: string;
  title?: string;
};

export type InboxEntryLegacyMockupBodyBlock = {
  kind: "mockup";
  workspacePath: string;
  title?: string;
};

export type InboxEntryBodyBlock =
  | InboxEntryLegacyCardsBodyBlock
  | InboxEntryLegacyHtmlBodyBlock
  | InboxEntryLegacyUrlBodyBlock
  | InboxEntryLegacyMockupBodyBlock;

export type InboxEntryLegacyBody = InboxEntryBodyBlock | InboxEntryBodyBlock[];

/**
 * Entry body as stored/read: new rows use `InboxEntryChatBody` (`{ markdown?, uiIds? }`);
 * legacy pre-2b rows may still hold `InboxEntryLegacyBody` and remain readable.
 */
export type InboxEntryBody = InboxEntryChatBody | InboxEntryLegacyBody;

/**
 * Snapshot of an entry before an in-place `update` or `replace`.
 * Stored newest-first in `operator_requests.revisions` (capped at `MAX_INBOX_ENTRY_REVISIONS`).
 */
export type InboxEntryRevision = {
  revision: number;
  updatedAt: string;
  question: string;
  tagline?: string;
  context?: string;
  options?: string[];
  optionEffects?: Record<string, string>;
  optionMeta?: Record<string, { icon?: string; colour?: InboxOptionColour }>;
  optionFromCard?: Record<string, InboxOptionFromCard>;
  recommendation?: string;
  body?: InboxEntryBody;
  /** Card revisions shown at this entry revision, keyed by `uiId`. */
  cardRevisions?: Record<string, number>;
  priority?: InboxEntryPriority;
  deadline?: string;
};

export function isInboxChatBody(body: unknown): body is InboxEntryChatBody {
  if (!isPlainObject(body) || "kind" in body) {
    return false;
  }
  const hasMarkdown = typeof body.markdown === "string" && body.markdown.trim().length > 0;
  const hasUiIds = Array.isArray(body.uiIds) && body.uiIds.some((id) => typeof id === "string" && id.trim().length > 0);
  return hasMarkdown || hasUiIds;
}

/** Return the `ui_show` card ids referenced by an entry body, or empty when none. */
export function extractInboxBodyUiIds(body: InboxEntryBody | undefined): string[] {
  if (!body || !isInboxChatBody(body) || !Array.isArray(body.uiIds)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of body.uiIds) {
    if (typeof raw !== "string") {
      continue;
    }
    const id = raw.trim();
    if (UI_CARD_ID_RE.test(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Normalise any stored body (current chat-message shape or legacy `{kind}` row)
 * to `InboxEntryChatBody | null` for `operator.inboxThread`.
 */
export function normalizeInboxBodyForWire(body: InboxEntryBody | undefined): InboxEntryChatBody | null {
  if (!body) {
    return null;
  }
  if (isInboxChatBody(body)) {
    const markdown = typeof body.markdown === "string" && body.markdown.trim() ? body.markdown : undefined;
    const uiIds = extractInboxBodyUiIds(body);
    if (!markdown && uiIds.length === 0) {
      return null;
    }
    return {
      ...(markdown ? { markdown } : {}),
      ...(uiIds.length > 0 ? { uiIds } : {}),
    };
  }
  // Legacy pre-2b `{kind}` union fallback: project into readable markdown so old rows still display.
  const blocks = Array.isArray(body) ? body : [body];
  const lines: string[] = [];
  for (const block of blocks) {
    if (!isPlainObject(block) || typeof block.kind !== "string") {
      continue;
    }
    const title = typeof block.title === "string" && block.title.trim() ? block.title.trim() : undefined;
    if (block.kind === "url" && typeof block.href === "string" && block.href.trim()) {
      lines.push(title ? `[${title}](${block.href.trim()})` : block.href.trim());
    } else if ((block.kind === "html" || block.kind === "mockup") && typeof block.workspacePath === "string") {
      const rawPath = block.workspacePath.trim();
      const href = rawPath.startsWith("workspace://") ? rawPath : `workspace://${rawPath}`;
      lines.push(title ? `[${title}](${href})` : href);
    } else if (block.kind === "cards" && typeof block.recipe === "string") {
      lines.push(title ? `${title} (${block.recipe})` : `Card: ${block.recipe}`);
    }
  }
  const markdown = lines.join("\n\n").trim();
  return markdown ? { markdown } : null;
}

/** Parse stored `operator_requests.revisions` JSON safely, returning undefined when absent/empty. */
export function parseInboxEntryRevisions(raw: string | null | undefined): InboxEntryRevision[] | undefined {
  if (typeof raw !== "string" || !raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return undefined;
    }
    const out: InboxEntryRevision[] = [];
    for (const item of parsed) {
      if (!isPlainObject(item)) {
        continue;
      }
      const revision =
        typeof item.revision === "number" && Number.isInteger(item.revision) && item.revision >= 1
          ? item.revision
          : undefined;
      const updatedAt = typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : undefined;
      const question = typeof item.question === "string" && item.question ? item.question : undefined;
      if (!revision || !updatedAt || !question) {
        continue;
      }
      const entry: InboxEntryRevision = { revision, updatedAt, question };
      if (typeof item.tagline === "string" && item.tagline) {
        entry.tagline = item.tagline;
      }
      if (typeof item.context === "string" && item.context) {
        entry.context = item.context;
      }
      if (Array.isArray(item.options)) {
        const opts = item.options.filter((v): v is string => typeof v === "string" && v.length > 0);
        if (opts.length > 0) {
          entry.options = opts;
        }
      }
      if (isPlainObject(item.optionEffects)) {
        const effects: Record<string, string> = {};
        for (const [k, v] of Object.entries(item.optionEffects)) {
          if (typeof v === "string" && v) {
            effects[k] = v;
          }
        }
        if (Object.keys(effects).length > 0) {
          entry.optionEffects = effects;
        }
      }
      if (isPlainObject(item.optionMeta)) {
        const meta: Record<string, { icon?: string; colour?: InboxOptionColour }> = {};
        for (const [k, v] of Object.entries(item.optionMeta)) {
          if (!isPlainObject(v)) {
            continue;
          }
          const iconRaw = typeof v.icon === "string" ? v.icon.trim().toLowerCase() : undefined;
          const icon = iconRaw && isAllowedChoiceIcon(iconRaw) ? iconRaw : undefined;
          const colourCheck = v.colour !== undefined ? normaliseChoiceColour(v.colour) : {};
          const colour = colourCheck.warning ? undefined : colourCheck.colour;
          if (icon || colour) {
            meta[k] = {
              ...(icon ? { icon } : {}),
              ...(colour ? { colour } : {}),
            };
          }
        }
        if (Object.keys(meta).length > 0) {
          entry.optionMeta = meta;
        }
      }
      const fromCard = parseInboxOptionFromCardObject(item.optionFromCard);
      if (fromCard) {
        entry.optionFromCard = fromCard;
      }
      if (typeof item.recommendation === "string" && item.recommendation) {
        entry.recommendation = item.recommendation;
      }
      if (item.body !== undefined && item.body !== null) {
        entry.body = item.body as InboxEntryBody;
      }
      if (isPlainObject(item.cardRevisions)) {
        const revs: Record<string, number> = {};
        for (const [uiId, rev] of Object.entries(item.cardRevisions)) {
          if (UI_CARD_ID_RE.test(uiId) && typeof rev === "number" && Number.isInteger(rev) && rev >= 1) {
            revs[uiId] = rev;
          }
        }
        if (Object.keys(revs).length > 0) {
          entry.cardRevisions = revs;
        }
      }
      if (typeof item.priority === "string" && PRIORITY_SET.has(item.priority)) {
        entry.priority = item.priority as InboxEntryPriority;
      }
      if (typeof item.deadline === "string" && item.deadline) {
        entry.deadline = item.deadline;
      }
      out.push(entry);
      if (out.length >= MAX_INBOX_ENTRY_REVISIONS) {
        break;
      }
    }
    return out.length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Parse stored `operator_requests.thread` JSON safely, returning undefined when absent/empty. */
export function parseInboxThreadPointers(raw: string | null | undefined): InboxThreadPointer[] | undefined {
  if (typeof raw !== "string" || !raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return undefined;
    }
    const out: InboxThreadPointer[] = [];
    for (const item of parsed) {
      if (!isPlainObject(item)) {
        continue;
      }
      const sessionKey = typeof item.sessionKey === "string" ? item.sessionKey.trim() : "";
      const sessionId = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
      const runId = typeof item.runId === "string" ? item.runId.trim() : "";
      const userMessageId = typeof item.userMessageId === "string" ? item.userMessageId.trim() : "";
      const at = typeof item.at === "string" ? item.at.trim() : "";
      if (!sessionKey || !runId || !userMessageId || !at) {
        continue;
      }
      out.push({ sessionKey, sessionId, runId, userMessageId, at });
    }
    if (out.length === 0) {
      return undefined;
    }
    return out.slice(-MAX_INBOX_THREAD_POINTERS);
  } catch {
    return undefined;
  }
}

/**
 * Optional unified inbox fields stored alongside the existing `operator_requests`
 * columns. Every field is optional so pre-existing rows and callers keep working
 * unchanged.
 */
export type InboxEntryFields = {
  /** One-liner shown in the inbox list and used as notification text; falls back to `question`. */
  tagline?: string;
  /** Opening chat message: markdown plus `ui_show` card ids (`{ markdown?, uiIds? }`). Legacy `{kind}` rows stay readable. */
  body?: InboxEntryBody;
  /** Short fixed priority list (`high`, `normal`, `low`), distinct from notification urgency. */
  priority?: InboxEntryPriority;
  /** Session key outcomes and entry chat route to; defaults to the creating `source.sessionKey`. */
  replyTo?: string;
  /** Optional contact ids involved in this entry. */
  people?: string[];
  /** Optional one-line effect ("what it will do") keyed by normalized option label. */
  optionEffects?: Record<string, string>;
  /** Lifted body-card choice origins keyed by normalized option label. */
  optionFromCard?: Record<string, InboxOptionFromCard>;
};

export type InboxEntryFieldKey = keyof InboxEntryFields;

export type InboxEntryColumnSpec = {
  readonly key: InboxEntryFieldKey;
  readonly column: InboxEntryFieldKey;
  readonly sqlType: "TEXT";
  readonly json: boolean;
};

/**
 * Declarative column specification for `operator_requests`.
 * Used by `orchestration-schema.ts` for additive migrations and by `registry.ts`
 * for serialization/hydration.
 */
export const INBOX_ENTRY_FIELD_SPECS: readonly InboxEntryColumnSpec[] = [
  { key: "tagline", column: "tagline", sqlType: "TEXT", json: false },
  { key: "body", column: "body", sqlType: "TEXT", json: true },
  { key: "priority", column: "priority", sqlType: "TEXT", json: false },
  { key: "replyTo", column: "replyTo", sqlType: "TEXT", json: false },
  { key: "people", column: "people", sqlType: "TEXT", json: true },
  { key: "optionEffects", column: "optionEffects", sqlType: "TEXT", json: true },
  { key: "optionFromCard", column: "optionFromCard", sqlType: "TEXT", json: true },
] as const;

export type InboxEntryColumnsRow = {
  tagline?: string | null;
  body?: string | null;
  priority?: string | null;
  replyTo?: string | null;
  people?: string | null;
  optionEffects?: string | null;
  optionFromCard?: string | null;
};

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string; message: string };

const PRIORITY_SET: ReadonlySet<string> = new Set(INBOX_ENTRY_PRIORITIES);
const ALLOWED_CHAT_BODY_KEYS: ReadonlySet<string> = new Set(["markdown", "uiIds"]);
const FORBIDDEN_INLINE_HTML_KEYS: ReadonlySet<string> = new Set([
  "html",
  "content",
  "markup",
  "srcdoc",
  "inlineHtml",
  "rawHtml",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function collapseSingleLine(raw: string, literal = false): string {
  return (literal ? raw : raw.replace(/\\r\\n|\\n|\\r|\\t/g, " ")).replace(/\s+/g, " ").trim();
}

export function validateInboxTagline(raw: unknown, opts?: { literal?: boolean }): ValidationResult<string | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_tagline", message: "tagline must be a single-line string." };
  }
  const normalized = collapseSingleLine(raw, opts?.literal);
  if (!normalized) {
    return { ok: true, value: undefined };
  }
  if (normalized.length > MAX_INBOX_ENTRY_TAGLINE_LENGTH) {
    return {
      ok: false,
      error: "tagline_too_long",
      message: `tagline must be at most ${MAX_INBOX_ENTRY_TAGLINE_LENGTH} characters.`,
    };
  }
  return { ok: true, value: normalized };
}

export function validateInboxPriority(raw: unknown): ValidationResult<InboxEntryPriority | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: "invalid_priority",
      message: `priority must be one of: ${INBOX_ENTRY_PRIORITIES.join(", ")}.`,
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { ok: true, value: undefined };
  }
  if (!PRIORITY_SET.has(normalized)) {
    return {
      ok: false,
      error: "invalid_priority",
      message: `priority must be one of: ${INBOX_ENTRY_PRIORITIES.join(", ")}.`,
    };
  }
  return { ok: true, value: normalized as InboxEntryPriority };
}

export function validateInboxReplyTo(raw: unknown): ValidationResult<string | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_reply_to", message: "replyTo must be a session key string." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_INBOX_ENTRY_REPLY_TO_LENGTH || /\s/.test(trimmed) || trimmed.includes("\0")) {
    return {
      ok: false,
      error: "invalid_reply_to",
      message: "replyTo must be a valid session key without whitespace.",
    };
  }
  return { ok: true, value: trimmed };
}

export function validateInboxPeople(raw: unknown): ValidationResult<string[] | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "invalid_people", message: "people must be an array of contact ids." };
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, error: "invalid_people", message: "each entry in people must be a contact id string." };
    }
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.length > MAX_INBOX_ENTRY_PERSON_ID_LENGTH ||
      /[\r\n]/.test(trimmed) ||
      trimmed.includes("\0")
    ) {
      return { ok: false, error: "invalid_people", message: "each contact id in people must be a non-empty string." };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length > MAX_INBOX_ENTRY_PEOPLE) {
        return {
          ok: false,
          error: "too_many_people",
          message: `people accepts at most ${MAX_INBOX_ENTRY_PEOPLE} contact ids.`,
        };
      }
    }
  }
  return { ok: true, value: out.length > 0 ? out : undefined };
}

/**
 * Validate `body` as a chat message: `{ markdown?: string, uiIds?: string[] }`.
 * Replaces step 1's `{ kind: cards | html | url | mockup }` union on writes while
 * keeping legacy rows readable on hydration.
 */
export function validateInboxBody(raw: unknown): ValidationResult<InboxEntryChatBody | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: "invalid_body",
      message: "body must be an object with markdown and/or uiIds.",
    };
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_INLINE_HTML_KEYS.has(key)) {
      return {
        ok: false,
        error: "inline_html_not_allowed",
        message: `body must be a chat message ({ markdown?, uiIds? }), never inline HTML (${key} is not allowed).`,
      };
    }
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CHAT_BODY_KEYS.has(key)) {
      return {
        ok: false,
        error: "invalid_body",
        message: `unsupported body field "${key}". body accepts only markdown and uiIds.`,
      };
    }
  }
  let markdown: string | undefined;
  if (raw.markdown !== undefined) {
    if (typeof raw.markdown !== "string") {
      return { ok: false, error: "invalid_body", message: "body.markdown must be a string." };
    }
    if (raw.markdown.includes("\0")) {
      return { ok: false, error: "invalid_body", message: "body.markdown must not contain NUL bytes." };
    }
    const trimmed = raw.markdown.trim();
    if (trimmed) {
      markdown = trimmed;
    }
  }
  let uiIds: string[] | undefined;
  if (raw.uiIds !== undefined) {
    if (!Array.isArray(raw.uiIds)) {
      return { ok: false, error: "invalid_body", message: "body.uiIds must be an array of ui_show card ids." };
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw.uiIds) {
      if (typeof item !== "string") {
        return { ok: false, error: "invalid_body", message: "each entry in body.uiIds must be a ui_show card id." };
      }
      const id = item.trim();
      if (!UI_CARD_ID_RE.test(id)) {
        return {
          ok: false,
          error: "invalid_body_card",
          message: `body.uiIds entry "${id}" is not a valid ui_show card id (expected ui_<20 base32 chars>).`,
        };
      }
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
        if (out.length > MAX_INBOX_ENTRY_BODY_CARDS) {
          return {
            ok: false,
            error: "invalid_body",
            message: `body.uiIds accepts at most ${MAX_INBOX_ENTRY_BODY_CARDS} card ids.`,
          };
        }
      }
    }
    if (out.length > 0) {
      uiIds = out;
    }
  }
  if (!markdown && !uiIds) {
    return {
      ok: false,
      error: "invalid_body",
      message: "body must provide non-empty markdown, uiIds, or both.",
    };
  }
  const normalized: InboxEntryChatBody = {
    ...(markdown ? { markdown } : {}),
    ...(uiIds ? { uiIds } : {}),
  };
  let serialized: string;
  try {
    serialized = JSON.stringify(normalized);
  } catch {
    return { ok: false, error: "invalid_body", message: "body must be JSON-serializable." };
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_INBOX_ENTRY_BODY_BYTES) {
    return {
      ok: false,
      error: "body_too_large",
      message: `body exceeds the ${MAX_INBOX_ENTRY_BODY_BYTES} byte (64 KB) JSON limit.`,
    };
  }
  return { ok: true, value: normalized };
}

export function validateInboxOptionEffects(raw: unknown): ValidationResult<Record<string, string> | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: "invalid_option_effect",
      message: "optionEffects must be an object mapping option text to a one-line effect.",
    };
  }
  const out: Record<string, string> = {};
  for (const [label, value] of Object.entries(raw)) {
    const key = label.trim();
    if (!key) {
      continue;
    }
    if (typeof value !== "string") {
      return {
        ok: false,
        error: "invalid_option_effect",
        message: `effect for option "${key}" must be a string.`,
      };
    }
    const effect = collapseSingleLine(value);
    if (!effect) {
      continue;
    }
    if (effect.length > MAX_INBOX_OPTION_EFFECT_LENGTH) {
      return {
        ok: false,
        error: "option_effect_too_long",
        message: `option effect must be at most ${MAX_INBOX_OPTION_EFFECT_LENGTH} characters.`,
      };
    }
    out[key] = effect;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

function parseInboxOptionFromCardObject(raw: unknown): Record<string, InboxOptionFromCard> | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  const out: Record<string, InboxOptionFromCard> = {};
  for (const [label, value] of Object.entries(raw)) {
    const key = label.trim();
    if (!key || !isPlainObject(value)) {
      continue;
    }
    const uiId = typeof value.uiId === "string" ? value.uiId.trim() : "";
    const action = typeof value.action === "string" ? value.action.trim() : "";
    if (UI_CARD_ID_RE.test(uiId) && action && action.length <= 80) {
      const cardRevision =
        typeof value.cardRevision === "number" && Number.isInteger(value.cardRevision) && value.cardRevision >= 1
          ? value.cardRevision
          : undefined;
      out[key] = { uiId, action, ...(cardRevision !== undefined ? { cardRevision } : {}) };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateInboxOptionFromCard(
  raw: unknown,
): ValidationResult<Record<string, InboxOptionFromCard> | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: "invalid_option_from_card",
      message: "optionFromCard must be an object mapping option label to { uiId, action }.",
    };
  }
  const out: Record<string, InboxOptionFromCard> = {};
  for (const [label, value] of Object.entries(raw)) {
    const key = label.trim();
    if (!key) {
      continue;
    }
    if (!isPlainObject(value)) {
      return {
        ok: false,
        error: "invalid_option_from_card",
        message: `optionFromCard entry for "${key}" must be { uiId, action }.`,
      };
    }
    const uiId = typeof value.uiId === "string" ? value.uiId.trim() : "";
    const action = typeof value.action === "string" ? value.action.trim() : "";
    if (!UI_CARD_ID_RE.test(uiId) || !action || action.length > 80) {
      return {
        ok: false,
        error: "invalid_option_from_card",
        message: `optionFromCard entry for "${key}" requires a valid uiId and action.`,
      };
    }
    const cardRevision =
      typeof value.cardRevision === "number" && Number.isInteger(value.cardRevision) && value.cardRevision >= 1
        ? value.cardRevision
        : undefined;
    out[key] = { uiId, action, ...(cardRevision !== undefined ? { cardRevision } : {}) };
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

export function validateInboxEntryFields(input: {
  tagline?: unknown;
  literalTagline?: boolean;
  body?: unknown;
  priority?: unknown;
  replyTo?: unknown;
  people?: unknown;
  optionEffects?: unknown;
  optionFromCard?: unknown;
}): ValidationResult<InboxEntryFields> {
  const tagline = validateInboxTagline(input.tagline, { literal: input.literalTagline });
  if (!tagline.ok) {
    return tagline;
  }
  const body = validateInboxBody(input.body);
  if (!body.ok) {
    return body;
  }
  const priority = validateInboxPriority(input.priority);
  if (!priority.ok) {
    return priority;
  }
  const replyTo = validateInboxReplyTo(input.replyTo);
  if (!replyTo.ok) {
    return replyTo;
  }
  const people = validateInboxPeople(input.people);
  if (!people.ok) {
    return people;
  }
  const optionEffects = validateInboxOptionEffects(input.optionEffects);
  if (!optionEffects.ok) {
    return optionEffects;
  }
  const optionFromCard = validateInboxOptionFromCard(input.optionFromCard);
  if (!optionFromCard.ok) {
    return optionFromCard;
  }
  return {
    ok: true,
    value: {
      ...(tagline.value !== undefined ? { tagline: tagline.value } : {}),
      ...(body.value !== undefined ? { body: body.value } : {}),
      ...(priority.value !== undefined ? { priority: priority.value } : {}),
      ...(replyTo.value !== undefined ? { replyTo: replyTo.value } : {}),
      ...(people.value !== undefined ? { people: people.value } : {}),
      ...(optionEffects.value !== undefined ? { optionEffects: optionEffects.value } : {}),
      ...(optionFromCard.value !== undefined ? { optionFromCard: optionFromCard.value } : {}),
    },
  };
}

/**
 * Extract all `workspace://...` hrefs referenced by a body (either chat-message
 * `markdown` or legacy `{kind}` blocks) so `checkOperatorTextWorkspaceLinksAccess`
 * prevents referencing files in workspaces the agent cannot reach.
 */
export function extractInboxBodyWorkspaceHrefs(body: InboxEntryBody | undefined): string[] {
  if (!body) {
    return [];
  }
  if (isInboxChatBody(body)) {
    return body.markdown && /workspace:\/\//i.test(body.markdown) ? [body.markdown] : [];
  }
  const blocks = Array.isArray(body) ? body : [body];
  const texts: string[] = [];
  const walkData = (value: unknown, depth: number) => {
    if (depth > 16 || value === null || value === undefined) {
      return;
    }
    if (typeof value === "string") {
      if (/workspace:\/\//i.test(value)) {
        texts.push(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walkData(item, depth + 1);
      }
      return;
    }
    if (typeof value === "object") {
      for (const entry of Object.values(value as Record<string, unknown>)) {
        walkData(entry, depth + 1);
      }
    }
  };

  for (const block of blocks) {
    if (block.kind === "html" || block.kind === "mockup") {
      const href = block.workspacePath.startsWith("workspace://")
        ? block.workspacePath
        : `workspace://${block.workspacePath}`;
      texts.push(href);
    } else if (block.kind === "cards") {
      walkData(block.data, 0);
    }
  }
  return texts;
}

/** Serialize validated entry fields into SQLite column values (NULL when absent). */
export function serializeInboxEntryColumns(fields: InboxEntryFields): Record<InboxEntryFieldKey, string | null> {
  const out = {} as Record<InboxEntryFieldKey, string | null>;
  for (const spec of INBOX_ENTRY_FIELD_SPECS) {
    const value = fields[spec.key];
    if (value === undefined) {
      out[spec.key] = null;
    } else {
      out[spec.key] = spec.json ? JSON.stringify(value) : (value as string);
    }
  }
  return out;
}

/** Hydrate optional unified inbox entry fields from a raw SQLite row (omits absent/NULL columns). */
export function hydrateInboxEntryFields(row: InboxEntryColumnsRow): InboxEntryFields {
  const out: InboxEntryFields = {};
  if (typeof row.tagline === "string" && row.tagline) {
    out.tagline = row.tagline;
  }
  if (typeof row.body === "string" && row.body) {
    try {
      out.body = JSON.parse(row.body) as InboxEntryBody;
    } catch {
      // Ignore corrupt JSON on read rather than breaking list reads.
    }
  }
  if (typeof row.priority === "string" && PRIORITY_SET.has(row.priority)) {
    out.priority = row.priority as InboxEntryPriority;
  }
  if (typeof row.replyTo === "string" && row.replyTo) {
    out.replyTo = row.replyTo;
  }
  if (typeof row.people === "string" && row.people) {
    try {
      const parsed = JSON.parse(row.people) as unknown;
      if (Array.isArray(parsed)) {
        const people = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (people.length > 0) {
          out.people = people;
        }
      }
    } catch {
      // Ignore corrupt JSON on read.
    }
  }
  if (typeof row.optionEffects === "string" && row.optionEffects) {
    try {
      const parsed = JSON.parse(row.optionEffects) as unknown;
      if (isPlainObject(parsed)) {
        const effects: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v) {
            effects[k] = v;
          }
        }
        if (Object.keys(effects).length > 0) {
          out.optionEffects = effects;
        }
      }
    } catch {
      // Ignore corrupt JSON on read.
    }
  }
  if (typeof row.optionFromCard === "string" && row.optionFromCard) {
    try {
      const parsed = JSON.parse(row.optionFromCard) as unknown;
      const fromCard = parseInboxOptionFromCardObject(parsed);
      if (fromCard) {
        out.optionFromCard = fromCard;
      }
    } catch {
      // Ignore corrupt JSON on read.
    }
  }
  return out;
}
