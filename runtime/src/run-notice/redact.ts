/**
 * Narrow redaction for `run_notice` one-use callback URLs (`run-notice/mint.ts`).
 *
 * A `run_notice` URL is a path-authenticated one-use credential delivered to the
 * caller in the creating turn so it can pass the URL to a remote runner via its
 * environment (`RUN_ON_NOTIFY_URL` / `LOCK_NOTIFY_URL`). After that creating turn,
 * transcripts, history readers, search feeds, debug views, model-copy captures,
 * logs, and backup exports must retain redacted metadata only.
 *
 * Scope is deliberately narrow: newly minted `session_notice` endpoints carry the
 * `rn_` path prefix, env redaction matches only `RUN_ON_NOTIFY_URL` /
 * `LOCK_NOTIFY_URL`, and structured result redaction matches only `run_notice`
 * tool results (including historical pre-`rn_` transcripts). Generic `/webhooks/`
 * URLs used by named hooks, flow triggers, and telephony lines stay untouched.
 */

export const RUN_NOTICE_ENDPOINT_PREFIX = "rn_";

export const RUN_NOTICE_URL_REDACTED = "[run_notice callback URL redacted]";

/** Matches only `run_notice` path credentials (`/webhooks/rn_<16+ base64url chars>`). */
export const RUN_NOTICE_URL_PATTERN = String.raw`/webhooks/(rn_[A-Za-z0-9_-]{16,})`;

/** Matches runner-notice environment assignments holding an HTTP(S) URL (leaves `<url>` and `$VAR` docs intact). */
export const NOTIFY_URL_ENV_PATTERN = String.raw`\b(?:RUN_ON|LOCK)_NOTIFY_URL\b\s*[=:]\s*(["']?)(https?:\/\/[^\s"'\\]+)\1`;

const RUN_NOTICE_URL_RE = new RegExp(RUN_NOTICE_URL_PATTERN, "gi");
const NOTIFY_URL_ENV_RE = new RegExp(NOTIFY_URL_ENV_PATTERN, "gi");

/** Exact sentence from `run-notice-tool.ts` that identifies historical pre-`rn_` payloads even under ACP `harness_*` tool names. */
export const RUN_NOTICE_RESULT_MESSAGE_MARKER = "Give the URL to the run in its environment only";

const RUN_NOTICE_TOOL_NAME = "run_notice";
const MAX_WALK_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Redacted metadata projection persisted/returned in place of a live `run_notice` result. */
export function buildRedactedRunNoticeMetadata(params: { id?: string; expiresAt?: string }): Record<string, unknown> {
  return {
    status: "ok",
    ...(typeof params.id === "string" && params.id ? { id: params.id } : {}),
    ...(typeof params.expiresAt === "string" && params.expiresAt ? { expiresAt: params.expiresAt } : {}),
    url: RUN_NOTICE_URL_REDACTED,
    redacted: true,
  };
}

/**
 * Redacts `run_notice` callback URLs (`/webhooks/rn_...`) and
 * `RUN_ON_NOTIFY_URL` / `LOCK_NOTIFY_URL` assignments in arbitrary text.
 * Leaves generic `/webhooks/<name>` and telephony `/webhooks/line_*` URLs intact.
 */
export function redactRunNoticeUrlInText(text: string): string {
  if (!text) {
    return text;
  }
  if (!text.includes("/webhooks/") && !text.includes("NOTIFY_URL") && !text.includes("notify_url")) {
    return text;
  }
  let next = text.replace(NOTIFY_URL_ENV_RE, (match, _quote: string, url: string) => match.replace(url, "***"));
  next = next.replace(RUN_NOTICE_URL_RE, (match, token: string) => match.replace(token, "***"));
  return next;
}

function isRunNoticePayloadObject(obj: Record<string, unknown>, isRunNoticeTool: boolean): boolean {
  if (typeof obj.url !== "string" || !obj.url.includes("/webhooks/")) {
    return false;
  }
  if (obj.url === RUN_NOTICE_URL_REDACTED) {
    return false;
  }
  if (isRunNoticeTool) {
    return true;
  }
  return (
    obj.status === "ok" &&
    typeof obj.expiresAt === "string" &&
    typeof obj.message === "string" &&
    obj.message.includes(RUN_NOTICE_RESULT_MESSAGE_MARKER)
  );
}

function redactRunNoticeJsonObject(
  rawJson: string,
  isRunNoticeTool: boolean,
): { changed: true; text: string } | { changed: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { changed: false };
  }
  if (!isRecord(parsed) || !isRunNoticePayloadObject(parsed, isRunNoticeTool)) {
    return { changed: false };
  }
  const metadata = buildRedactedRunNoticeMetadata({
    id: typeof parsed.id === "string" ? parsed.id : undefined,
    expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : undefined,
  });
  return { changed: true, text: JSON.stringify(metadata, null, 2) };
}

/**
 * Redacts a `run_notice` tool result text block to metadata only (covering both
 * `rn_` URLs and historical pre-`rn_` transcripts from embedded or ACP harness turns).
 */
export function redactRunNoticeResultText(text: string, opts?: { isRunNoticeTool?: boolean }): string {
  if (!text) {
    return text;
  }
  const isRunNoticeTool = opts?.isRunNoticeTool === true;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const redacted = redactRunNoticeJsonObject(trimmed, isRunNoticeTool);
    if (redacted.changed) {
      return redacted.text;
    }
  } else if ((isRunNoticeTool || text.includes(RUN_NOTICE_RESULT_MESSAGE_MARKER)) && text.includes("/webhooks/")) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      const redacted = redactRunNoticeJsonObject(text.slice(start, end + 1), isRunNoticeTool);
      if (redacted.changed) {
        return `${redactRunNoticeUrlInText(text.slice(0, start))}${redacted.text}${redactRunNoticeUrlInText(text.slice(end + 1))}`;
      }
    }
  }
  if (isRunNoticeTool && text.includes("/webhooks/")) {
    return redactRunNoticeUrlInText(
      text.replace(/https?:\/\/[^\s"'\\<>]+\/webhooks\/[^\s"'\\<>]+/gi, RUN_NOTICE_URL_REDACTED),
    );
  }
  return redactRunNoticeUrlInText(text);
}

function redactRunNoticeDetails(details: unknown, isRunNoticeTool: boolean): { value: unknown; changed: boolean } {
  if (isRecord(details) && isRunNoticePayloadObject(details, isRunNoticeTool)) {
    return {
      value: {
        ...buildRedactedRunNoticeMetadata({
          id: typeof details.id === "string" ? details.id : undefined,
          expiresAt: typeof details.expiresAt === "string" ? details.expiresAt : undefined,
        }),
        sensitive: true,
      },
      changed: true,
    };
  }
  const walked = redactRunNoticeStringsDeep(details, 0);
  return { value: walked, changed: walked !== details };
}

function redactRunNoticeStringsDeep(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return redactRunNoticeUrlInText(value);
  }
  if (depth >= MAX_WALK_DEPTH || !value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = redactRunNoticeStringsDeep(item, depth + 1);
      changed ||= updated !== item;
      return updated;
    });
    return changed ? next : value;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  let next: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const updated = redactRunNoticeStringsDeep(item, depth + 1);
    if (updated !== item) {
      next ??= { ...(value as Record<string, unknown>) };
      next[key] = updated;
    }
  }
  return next ?? value;
}

function isRunNoticeToolMessage(record: Record<string, unknown>): boolean {
  const toolName =
    typeof record.toolName === "string"
      ? record.toolName.trim().toLowerCase()
      : typeof record.name === "string"
        ? record.name.trim().toLowerCase()
        : "";
  return toolName === RUN_NOTICE_TOOL_NAME;
}

function redactContentBlock(block: unknown, isToolResult: boolean, isRunNoticeTool: boolean): unknown {
  if (typeof block === "string") {
    return isToolResult ? redactRunNoticeResultText(block, { isRunNoticeTool }) : redactRunNoticeUrlInText(block);
  }
  if (!isRecord(block)) {
    return block;
  }
  let next: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown) => {
    next ??= { ...block };
    next[key] = value;
  };
  if (typeof block.text === "string") {
    const updated = isToolResult
      ? redactRunNoticeResultText(block.text, { isRunNoticeTool })
      : redactRunNoticeUrlInText(block.text);
    if (updated !== block.text) {
      set("text", updated);
    }
  }
  if (typeof block.thinking === "string") {
    const updated = redactRunNoticeUrlInText(block.thinking);
    if (updated !== block.thinking) {
      set("thinking", updated);
    }
  }
  if (typeof block.partialJson === "string") {
    const updated = redactRunNoticeUrlInText(block.partialJson);
    if (updated !== block.partialJson) {
      set("partialJson", updated);
    }
  }
  if ("arguments" in block && block.arguments !== undefined) {
    const updated = redactRunNoticeStringsDeep(block.arguments, 0);
    if (updated !== block.arguments) {
      set("arguments", updated);
    }
  }
  if ("input" in block && block.input !== undefined) {
    const updated = redactRunNoticeStringsDeep(block.input, 0);
    if (updated !== block.input) {
      set("input", updated);
    }
  }
  return next ?? block;
}

/**
 * Pure, idempotent redaction of `run_notice` callback credentials on a single
 * transcript message. Returns the input reference unchanged when nothing matched.
 */
export function redactRunNoticeMessage<T>(message: T): T {
  if (!isRecord(message)) {
    return message;
  }
  const role = typeof message.role === "string" ? message.role : "";
  const isToolResult = role === "toolResult" || role === "tool";
  const isRunNoticeTool = isToolResult && isRunNoticeToolMessage(message);

  let next: Record<string, unknown> | undefined;
  const set = (key: string, value: unknown) => {
    next ??= { ...message };
    next[key] = value;
  };

  if (typeof message.content === "string") {
    const updated = isToolResult
      ? redactRunNoticeResultText(message.content, { isRunNoticeTool })
      : redactRunNoticeUrlInText(message.content);
    if (updated !== message.content) {
      set("content", updated);
    }
  } else if (Array.isArray(message.content)) {
    let changed = false;
    const updated = message.content.map((block) => {
      const redacted = redactContentBlock(block, isToolResult, isRunNoticeTool);
      changed ||= redacted !== block;
      return redacted;
    });
    if (changed) {
      set("content", updated);
    }
  }

  if (typeof message.text === "string") {
    const updated = isToolResult
      ? redactRunNoticeResultText(message.text, { isRunNoticeTool })
      : redactRunNoticeUrlInText(message.text);
    if (updated !== message.text) {
      set("text", updated);
    }
  }

  if ("details" in message && message.details !== undefined) {
    const redacted = redactRunNoticeDetails(message.details, isRunNoticeTool);
    if (redacted.changed) {
      set("details", redacted.value);
    }
  }

  if (Array.isArray(message.toolCalls)) {
    const updated = redactRunNoticeStringsDeep(message.toolCalls, 0);
    if (updated !== message.toolCalls) {
      set("toolCalls", updated);
    }
  }

  return (next ?? message) as T;
}

/**
 * Redacts `run_notice` callback credentials inside a raw transcript JSONL entry
 * (`message` or `compaction` record). Returns the input unchanged when nothing matched.
 */
export function redactRunNoticeEntry<T>(entry: T): T {
  if (!isRecord(entry)) {
    return entry;
  }
  let next: Record<string, unknown> | undefined;
  if ("message" in entry && isRecord(entry.message)) {
    const redacted = redactRunNoticeMessage(entry.message);
    if (redacted !== entry.message) {
      next ??= { ...entry };
      next.message = redacted;
    }
  }
  if (entry.type === "compaction" && typeof entry.summary === "string") {
    const redacted = redactRunNoticeUrlInText(entry.summary);
    if (redacted !== entry.summary) {
      next ??= { ...entry };
      next.summary = redacted;
    }
  }
  return (next ?? entry) as T;
}

/**
 * Redacts `run_notice` callback credentials on one serialized JSONL transcript line
 * (for streaming chat exports). Fast pass-through for unrelated lines.
 */
export function redactRunNoticeTranscriptLine(line: string): string {
  if (!line) {
    return line;
  }
  if (!line.includes("/webhooks/") && !line.includes("NOTIFY_URL") && !line.includes("notify_url")) {
    return line;
  }
  try {
    const parsed = JSON.parse(line) as unknown;
    const redacted = redactRunNoticeEntry(parsed);
    if (redacted !== parsed) {
      return redactRunNoticeUrlInText(JSON.stringify(redacted));
    }
  } catch {
    // Non-JSON line falls through to text-level redaction.
  }
  return redactRunNoticeUrlInText(line);
}
