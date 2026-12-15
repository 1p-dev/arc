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

export const INBOX_ENTRY_PRIORITIES = ["high", "normal", "low"] as const;
export type InboxEntryPriority = (typeof INBOX_ENTRY_PRIORITIES)[number];

export const INBOX_ENTRY_BODY_KINDS = ["cards", "html", "url", "mockup"] as const;
export type InboxEntryBodyKind = (typeof INBOX_ENTRY_BODY_KINDS)[number];

/** Maximum serialized UTF-8 JSON size for `operator_requests.body` (64 KB). */
export const MAX_INBOX_ENTRY_BODY_BYTES = 64 * 1024;
export const MAX_INBOX_ENTRY_BODY_BLOCKS = 20;
export const MAX_INBOX_ENTRY_TAGLINE_LENGTH = 280;
export const MAX_INBOX_ENTRY_PEOPLE = 50;
export const MAX_INBOX_ENTRY_PERSON_ID_LENGTH = 128;
export const MAX_INBOX_ENTRY_REPLY_TO_LENGTH = 256;
export const MAX_INBOX_OPTION_EFFECT_LENGTH = 200;
export const MAX_INBOX_BODY_TITLE_LENGTH = 200;
export const MAX_INBOX_BODY_RECIPE_LENGTH = 128;
export const MAX_INBOX_BODY_WORKSPACE_PATH_LENGTH = 512;
export const MAX_INBOX_OUTCOME_LENGTH = 4_000;
/** Maximum number of prior revisions kept on an entry (newest first; older ones dropped). */
export const MAX_INBOX_ENTRY_REVISIONS = 5;
/** Default undo window for `operator.dismissRequest` (10 seconds). */
export const DEFAULT_DISMISS_UNDO_WINDOW_MS = 10_000;
/** Maximum undo window accepted by `operator.dismissRequest` (30 seconds). */
export const MAX_DISMISS_UNDO_WINDOW_MS = 30_000;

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
  recommendation?: string;
  body?: InboxEntryBody;
  priority?: InboxEntryPriority;
  deadline?: string;
};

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
      if (typeof item.recommendation === "string" && item.recommendation) {
        entry.recommendation = item.recommendation;
      }
      if (item.body !== undefined && item.body !== null) {
        entry.body = item.body as InboxEntryBody;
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

export type InboxEntryCardsBodyBlock = {
  kind: "cards";
  recipe: string;
  data: Record<string, unknown>;
  title?: string;
};

export type InboxEntryHtmlBodyBlock = {
  kind: "html";
  workspacePath: string;
  title?: string;
};

export type InboxEntryUrlBodyBlock = {
  kind: "url";
  href: string;
  title?: string;
};

export type InboxEntryMockupBodyBlock = {
  kind: "mockup";
  workspacePath: string;
  title?: string;
};

export type InboxEntryBodyBlock =
  | InboxEntryCardsBodyBlock
  | InboxEntryHtmlBodyBlock
  | InboxEntryUrlBodyBlock
  | InboxEntryMockupBodyBlock;

export type InboxEntryBody = InboxEntryBodyBlock | InboxEntryBodyBlock[];

/**
 * Optional unified inbox fields stored alongside the existing `operator_requests`
 * columns. Every field is optional so pre-existing rows and callers keep working
 * unchanged.
 */
export type InboxEntryFields = {
  /** One-liner shown in the inbox list and used as notification text; falls back to `question`. */
  tagline?: string;
  /** Structured body: cards recipe, workspace-backed html/mockup, url, or a list of them (<= 64 KB JSON). */
  body?: InboxEntryBody;
  /** Short fixed priority list (`high`, `normal`, `low`), distinct from notification urgency. */
  priority?: InboxEntryPriority;
  /** Session key outcomes and entry chat route to; defaults to the creating `source.sessionKey`. */
  replyTo?: string;
  /** Optional contact ids involved in this entry. */
  people?: string[];
  /** Optional one-line effect ("what it will do") keyed by normalized option label. */
  optionEffects?: Record<string, string>;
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
] as const;

export type InboxEntryColumnsRow = {
  tagline?: string | null;
  body?: string | null;
  priority?: string | null;
  replyTo?: string | null;
  people?: string | null;
  optionEffects?: string | null;
};

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string; message: string };

const PRIORITY_SET: ReadonlySet<string> = new Set(INBOX_ENTRY_PRIORITIES);
const FORBIDDEN_INLINE_HTML_KEYS: ReadonlySet<string> = new Set([
  "html",
  "content",
  "markup",
  "srcdoc",
  "inlineHtml",
  "rawHtml",
]);
const ALLOWED_URL_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function collapseSingleLine(raw: string): string {
  return raw
    .replace(/\\r\\n|\\n|\\r|\\t/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function validateInboxTagline(raw: unknown): ValidationResult<string | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_tagline", message: "tagline must be a single-line string." };
  }
  const normalized = collapseSingleLine(raw);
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

function validateOptionalTitle(raw: unknown): ValidationResult<string | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_body", message: "body block title must be a string." };
  }
  const trimmed = collapseSingleLine(raw);
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_INBOX_BODY_TITLE_LENGTH) {
    return {
      ok: false,
      error: "invalid_body",
      message: `body block title must be at most ${MAX_INBOX_BODY_TITLE_LENGTH} characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateBodyWorkspacePath(raw: unknown): ValidationResult<string> {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: "invalid_workspace_path",
      message: "html and mockup body blocks require a workspacePath string (inline HTML is not allowed).",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "invalid_workspace_path",
      message: "workspacePath must be a non-empty workspace file path.",
    };
  }
  // Reject inline HTML or data/javascript URIs smuggled into workspacePath.
  if (/[<>\r\n]/.test(trimmed) || trimmed.includes("\0") || /^(?:data|javascript|vbscript):/i.test(trimmed)) {
    return {
      ok: false,
      error: "inline_html_not_allowed",
      message: "html and mockup body blocks must reference a workspacePath, never inline HTML.",
    };
  }
  if (trimmed.length > MAX_INBOX_BODY_WORKSPACE_PATH_LENGTH) {
    return {
      ok: false,
      error: "invalid_workspace_path",
      message: `workspacePath must be at most ${MAX_INBOX_BODY_WORKSPACE_PATH_LENGTH} characters.`,
    };
  }
  const withoutScheme = trimmed.startsWith("workspace://") ? trimmed.slice("workspace://".length) : trimmed;
  if (
    !withoutScheme ||
    withoutScheme.startsWith("/") ||
    withoutScheme.includes("\\") ||
    /^[a-zA-Z]:/.test(withoutScheme)
  ) {
    return {
      ok: false,
      error: "invalid_workspace_path",
      message:
        "workspacePath must be a relative workspace path (<workspaceId>/<path> or workspace://<workspaceId>/<path>).",
    };
  }
  const queryAt = withoutScheme.indexOf("?");
  const pathPart = queryAt === -1 ? withoutScheme : withoutScheme.slice(0, queryAt);
  const segments = pathPart.split("/");
  if (segments.length < 2 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return {
      ok: false,
      error: "invalid_workspace_path",
      message: "workspacePath must name a workspace and file path without empty or traversal segments.",
    };
  }
  return { ok: true, value: trimmed };
}

function validateBodyBlock(raw: unknown): ValidationResult<InboxEntryBodyBlock> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "invalid_body", message: "body must be a block object or a non-empty list of blocks." };
  }
  const kind = raw.kind;
  if (typeof kind !== "string") {
    return {
      ok: false,
      error: "invalid_body",
      message: `each body block requires kind (${INBOX_ENTRY_BODY_KINDS.join(", ")}).`,
    };
  }
  const titleCheck = validateOptionalTitle(raw.title);
  if (!titleCheck.ok) {
    return titleCheck;
  }
  const title = titleCheck.value;

  switch (kind) {
    case "cards": {
      const recipe = typeof raw.recipe === "string" ? raw.recipe.trim() : "";
      if (!recipe || recipe.length > MAX_INBOX_BODY_RECIPE_LENGTH) {
        return {
          ok: false,
          error: "invalid_body",
          message: "cards body block requires a non-empty recipe string.",
        };
      }
      if (!isPlainObject(raw.data)) {
        return {
          ok: false,
          error: "invalid_body",
          message: "cards body block requires a data object.",
        };
      }
      return {
        ok: true,
        value: {
          kind: "cards",
          recipe,
          data: raw.data,
          ...(title ? { title } : {}),
        },
      };
    }
    case "html":
    case "mockup": {
      for (const key of Object.keys(raw)) {
        if (FORBIDDEN_INLINE_HTML_KEYS.has(key)) {
          return {
            ok: false,
            error: "inline_html_not_allowed",
            message: `${kind} body blocks must reference a workspacePath, never inline HTML (${key} is not allowed).`,
          };
        }
      }
      const pathCheck = validateBodyWorkspacePath(raw.workspacePath);
      if (!pathCheck.ok) {
        return pathCheck;
      }
      return {
        ok: true,
        value: {
          kind,
          workspacePath: pathCheck.value,
          ...(title ? { title } : {}),
        },
      };
    }
    case "url": {
      const href = typeof raw.href === "string" ? raw.href.trim() : "";
      if (!href) {
        return { ok: false, error: "invalid_body_url", message: "url body block requires a valid http(s) href." };
      }
      let parsed: URL;
      try {
        parsed = new URL(href);
      } catch {
        return { ok: false, error: "invalid_body_url", message: "url body block requires a valid http(s) href." };
      }
      if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol)) {
        return {
          ok: false,
          error: "invalid_body_url",
          message: "url body block href must use http:// or https://.",
        };
      }
      return {
        ok: true,
        value: {
          kind: "url",
          href,
          ...(title ? { title } : {}),
        },
      };
    }
    default:
      return {
        ok: false,
        error: "invalid_body",
        message: `unsupported body kind "${kind}". Expected one of: ${INBOX_ENTRY_BODY_KINDS.join(", ")}.`,
      };
  }
}

export function validateInboxBody(raw: unknown): ValidationResult<InboxEntryBody | undefined> {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  let normalized: InboxEntryBody;
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { ok: false, error: "invalid_body", message: "body array must contain at least one block." };
    }
    if (raw.length > MAX_INBOX_ENTRY_BODY_BLOCKS) {
      return {
        ok: false,
        error: "invalid_body",
        message: `body array accepts at most ${MAX_INBOX_ENTRY_BODY_BLOCKS} blocks.`,
      };
    }
    const blocks: InboxEntryBodyBlock[] = [];
    for (const item of raw) {
      const check = validateBodyBlock(item);
      if (!check.ok) {
        return check;
      }
      blocks.push(check.value);
    }
    normalized = blocks;
  } else {
    const check = validateBodyBlock(raw);
    if (!check.ok) {
      return check;
    }
    normalized = check.value;
  }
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

export function validateInboxEntryFields(input: {
  tagline?: unknown;
  body?: unknown;
  priority?: unknown;
  replyTo?: unknown;
  people?: unknown;
  optionEffects?: unknown;
}): ValidationResult<InboxEntryFields> {
  const tagline = validateInboxTagline(input.tagline);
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
  return {
    ok: true,
    value: {
      ...(tagline.value !== undefined ? { tagline: tagline.value } : {}),
      ...(body.value !== undefined ? { body: body.value } : {}),
      ...(priority.value !== undefined ? { priority: priority.value } : {}),
      ...(replyTo.value !== undefined ? { replyTo: replyTo.value } : {}),
      ...(people.value !== undefined ? { people: people.value } : {}),
      ...(optionEffects.value !== undefined ? { optionEffects: optionEffects.value } : {}),
    },
  };
}

/**
 * Extract all `workspace://...` hrefs referenced by a validated `body`:
 * - every `html` and `mockup` block's `workspacePath` (normalized to `workspace://...`),
 * - any `workspace://` string embedded inside a `cards` block's `data` object.
 *
 * Callers feed these into `checkOperatorTextWorkspaceLinksAccess` so agents
 * cannot reference files in workspaces they cannot reach.
 */
export function extractInboxBodyWorkspaceHrefs(body: InboxEntryBody | undefined): string[] {
  if (!body) {
    return [];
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
  return out;
}
