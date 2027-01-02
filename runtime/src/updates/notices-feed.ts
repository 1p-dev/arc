/** Signed-hash notices file reader, validator, and disk cache (separate from Inbox delivery). */

import path from "node:path";
import { sha256Hex } from "../catalog/catalogue-format.js";
import { fetchFeedResource, type LatestNoticesPointer, readTextIfPresent, writeFileAtomicSync } from "./latest-feed.js";

export const NOTICES_FILE = "notices.json";
export const MAX_NOTICES_FILE_BYTES = 65_536;
export const MAX_NOTICES_COUNT = 20;

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISO_TS_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
const AUDIENCES = new Set<NoticeAudience>(["all", "hosted", "self-hosted"]);

export type NoticeAudience = "all" | "hosted" | "self-hosted";
export type NoticeLink = { label: string; url: string };
export type InboxNotice = {
  id: string;
  publishedAt: string;
  lastDay: string;
  audience: NoticeAudience;
  title: string;
  line: string;
  text: string;
  links: NoticeLink[];
};

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const hasCtrl = (s: string, ml: boolean): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c === 0x7f || (c < 0x20 && !(ml && (c === 9 || c === 10)))) {
      return true;
    }
  }
  return false;
};
const textField = (raw: unknown, max: number, ml = false): string | null =>
  typeof raw === "string" && raw.length > 0 && raw.trim() === raw && !hasCtrl(raw, ml) && raw.length <= max
    ? raw
    : null;

function isValidUtcDay(value: unknown): value is string {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) {
    return false;
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function isValidUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const m = ISO_TS_RE.exec(value);
  if (!m || !isValidUtcDay(m[1])) {
    return false;
  }
  const [hh, mm, ss] = [Number(m[2]), Number(m[3]), Number(m[4])];
  return hh <= 23 && mm <= 59 && ss <= 59 && Number.isFinite(Date.parse(value));
}

/** Accepts lowercase `https://` URLs (no credentials or backslashes) or safe ASCII single-slash Arc paths. */
export function validateNoticeLinkUrl(raw: unknown): string | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.trim() !== raw ||
    hasCtrl(raw, false) ||
    /\s/.test(raw) ||
    raw.includes("\\")
  ) {
    return null;
  }
  try {
    if (raw[0] === "/") {
      if (raw[1] === "/") {
        return null;
      }
      const pathOnly = raw.split(/[?#]/, 1)[0] ?? "";
      if (/(?:^|\/)\.\.?(?:\/|$)/.test(pathOnly)) {
        return null;
      }
      const p = new URL(raw, "https://arc.invalid");
      if (p.origin !== "https://arc.invalid" || p.pathname !== pathOnly) {
        return null;
      }
      const out = `${p.pathname}${p.search}${p.hash}`;
      return out[0] === "/" && out[1] !== "/" && out[1] !== "\\" ? out : null;
    }
    if (!raw.startsWith("https://")) {
      return null;
    }
    const p = new URL(raw);
    return p.protocol === "https:" && !p.username && !p.password ? p.toString() : null;
  } catch {
    return null;
  }
}

function parseNotice(raw: unknown): InboxNotice | null {
  if (!isRec(raw) || typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
    return null;
  }
  const publishedAt = isValidUtcTimestamp(raw.publishedAt) ? raw.publishedAt : "";
  const pubDay = publishedAt.slice(0, 10);
  if (
    !publishedAt ||
    !isValidUtcDay(raw.lastDay) ||
    raw.lastDay < pubDay ||
    !AUDIENCES.has(raw.audience as NoticeAudience)
  ) {
    return null;
  }
  const [title, line, text] = [textField(raw.title, 80), textField(raw.line, 160), textField(raw.text, 1500, true)];
  if (!title || !line || !text || !Array.isArray(raw.links) || raw.links.length > 3) {
    return null;
  }
  const links: NoticeLink[] = [];
  for (const item of raw.links) {
    const [label, url] = isRec(item) ? [textField(item.label, 40), validateNoticeLinkUrl(item.url)] : [null, null];
    if (!label || !url) {
      return null;
    }
    links.push({ label, url });
  }
  const { id, lastDay } = raw;
  const audience = raw.audience as NoticeAudience;
  return { id, publishedAt, lastDay, audience, title, line, text, links };
}

/** Parses a notices file leniently: ignores unknown fields and skips unreadable notices. */
export function readNoticesFile(raw: unknown): InboxNotice[] | null {
  if (!isRec(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.notices) || raw.notices.length > MAX_NOTICES_COUNT) {
    return null;
  }
  const seen = new Set<string>();
  return raw.notices.flatMap((entry) => {
    const parsed = parseNotice(entry);
    return !parsed || seen.has(parsed.id) ? [] : (seen.add(parsed.id), [parsed]);
  });
}

export function verifyNoticesFileBytes(rawBytes: string, expectedSha256: string): InboxNotice[] | null {
  if (Buffer.byteLength(rawBytes, "utf8") > MAX_NOTICES_FILE_BYTES || sha256Hex(rawBytes) !== expectedSha256) {
    return null;
  }
  try {
    return readNoticesFile(JSON.parse(rawBytes) as unknown);
  } catch {
    return null;
  }
}

/** Reads verified notices from cache or fetches, verifies SHA-256, and caches them. Never throws. */
export async function loadVerifiedNotices(params: {
  pointer: LatestNoticesPointer;
  dir: string;
  fetch: typeof fetch;
  allowOrigin?: string;
  timeoutMs?: number;
  warn?: (message: string) => void;
}): Promise<InboxNotice[] | null> {
  try {
    const filePath = path.join(params.dir, NOTICES_FILE);
    const cachedRaw = readTextIfPresent(filePath);
    const cached = cachedRaw === undefined ? null : verifyNoticesFileBytes(cachedRaw, params.pointer.sha256);
    if (cached) {
      return cached;
    }
    const resp = await fetchFeedResource({ ...params, url: params.pointer.url, maxBytes: MAX_NOTICES_FILE_BYTES });
    const rawBytes = resp.ok && resp.status === 200 ? await resp.text() : null;
    if (rawBytes === null) {
      const reason = resp.ok ? `HTTP ${resp.status}` : resp.reason;
      params.warn?.(`[updates] notices ignored: ${reason}`);
      return null;
    }
    const verified = verifyNoticesFileBytes(rawBytes, params.pointer.sha256);
    if (!verified) {
      params.warn?.("[updates] notices ignored: hash/schema check failed");
      return null;
    }
    try {
      writeFileAtomicSync(filePath, rawBytes);
    } catch {
      /* cache write failure never blocks delivery */
    }
    return verified;
  } catch (err) {
    params.warn?.(`[updates] notices sync failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
