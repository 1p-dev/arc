import type {
  SessionCatalogEntry,
  SessionCompactionReport,
  SessionHistoryItem,
} from "./gateway-client.js";
import { sha256 } from "./hash.js";
import { stripProgressNoteLines } from "./progress-notes.js";
import type { SearchDocument } from "./types.js";

const CHUNK_SIZE_CHARS = 4_000;
const SKIP_MESSAGE_ROLES = new Set(["toolresult", "tool", "tool_result", "tool-result"]);
const INJECTED_METADATA_BLOCK = /^[^\n]*\(untrusted metadata\):\s*```[\w-]*\s*[\s\S]*?```[ \t]*\n?/gim;

type LocatorMetadata = {
  id?: string;
  seq: number;
  ts?: number;
  turnNo?: number;
  kind?: string;
  /** Who wrote the row, as the runtime read its provenance (`__playerOne.speaker`). */
  speaker?: string;
  /**
   * False when the gateway says the row is not for search (`__playerOne.searchable`):
   * a system entry no memory keeps, such as the per-turn context block. The
   * gateway decides from its own policy; this service only obeys the mark. A
   * gateway older than the mark sends none, and its rows are indexed as before.
   */
  searchable?: false;
};

/** The flag every row of a public chat carries (review of audit item A3, S5). */
function publicChatFlag(catalog: SessionCatalogEntry): 0 | 1 {
  return catalog.publicChat === true ? 1 : 0;
}

export function buildSessionDocument(params: {
  catalog: SessionCatalogEntry;
  lineage: string | null;
  rev: string;
}): SearchDocument {
  const title = sessionTitle(params.catalog);
  const updatedAt = epochMsToIso(params.catalog.updatedAt);
  const updatedAtTs = epochMsToSeconds(params.catalog.updatedAt);
  return {
    id: documentId(`session:${params.catalog.sessionKey}`),
    type: "session",
    source_id: params.catalog.sessionKey,
    title,
    body: title,
    scope_key: `session:${params.catalog.sessionKey}`,
    staleness_key: params.rev,
    updated_at: updatedAt,
    updated_at_ts: updatedAtTs,
    session_key: params.catalog.sessionKey,
    session_title: title,
    lineage: params.lineage,
    agent_id: deriveAgentIdFromSessionKey(params.catalog.sessionKey),
    public_chat: publicChatFlag(params.catalog),
    tags: ["session"],
  };
}

export function buildSessionMessageDocuments(params: {
  catalog: SessionCatalogEntry;
  lineage: string;
  item: SessionHistoryItem;
}): SearchDocument[] {
  const metadata = readLocatorMetadata(params.item);
  if (!metadata || metadata.kind || metadata.searchable === false) return [];

  const role = optionalText(params.item.role) ?? "unknown";
  if (SKIP_MESSAGE_ROLES.has(role.toLowerCase())) return [];
  // An agent's progress notes ("[*] Checking whether...") are its working,
  // which the chat keeps out of the answer; indexed, they came up as results.
  // A reply that was only notes is no row. Anyone else's words are kept whole.
  const extracted = extractMessageText(params.item);
  const text = role === "assistant" ? stripProgressNoteLines(extracted) : extracted;
  if (!text) return [];

  const title = sessionTitle(params.catalog);
  const chunks = chunkText(text, CHUNK_SIZE_CHARS);
  const createdAt = metadata.ts === undefined ? undefined : epochMsToIso(metadata.ts);
  const createdAtTs = metadata.ts === undefined ? undefined : epochMsToSeconds(metadata.ts);
  return chunks.map((body, chunkNo) => ({
    id: documentId(
      `session_message:${params.catalog.sessionKey}:${params.lineage}:${metadata.seq}:c${chunkNo}`,
    ),
    type: "session_message",
    source_id: `${params.catalog.sessionKey}:${params.lineage}:${metadata.seq}`,
    title,
    body,
    scope_key: `session:${params.catalog.sessionKey}`,
    session_key: params.catalog.sessionKey,
    session_title: title,
    lineage: params.lineage,
    seq: metadata.seq,
    ...(metadata.id ? { entry_id: metadata.id } : {}),
    ...(metadata.ts === undefined ? {} : { entry_ts: metadata.ts }),
    ...(metadata.turnNo === undefined ? {} : { turn_no: metadata.turnNo }),
    chunk_no: chunkNo,
    chunk_count: chunks.length,
    message_role: role,
    ...(metadata.speaker ? { message_speaker: metadata.speaker } : {}),
    public_chat: publicChatFlag(params.catalog),
    message_created_at: createdAt,
    created_at: createdAt,
    updated_at: createdAt,
    created_at_ts: createdAtTs,
    updated_at_ts: createdAtTs,
    agent_id: deriveAgentIdFromSessionKey(params.catalog.sessionKey),
    tags: [
      "session_message",
      role,
      ...(chunks.length > 1 ? [`chunk:${chunkNo}:${chunks.length}`] : []),
    ],
  }));
}

export function readSessionHistoryItemSeq(item: SessionHistoryItem): number | undefined {
  const locator = readLocatorRecord(item);
  return locator ? positiveInteger(locator.seq) : undefined;
}

/**
 * The gateway's per-item locator. Gateways built before the rename to Player
 * One send it as `__openclaw`; read that as a fallback, as operator ruling 45
 * has every reader of another system's values do. The gateway and this
 * service are deployed separately, and on mai (2026-10-15) a renamed gateway
 * and an indexer reading only the old key ran side by side for fifteen hours.
 */
function readLocatorRecord(item: SessionHistoryItem): Record<string, unknown> | null {
  for (const raw of [item.__playerOne, item.__openclaw]) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  }
  return null;
}

export function buildCompactionReportDocuments(params: {
  catalog: SessionCatalogEntry;
  lineage: string | null;
  reports: SessionCompactionReport[];
}): SearchDocument[] {
  const title = sessionTitle(params.catalog);
  return params.reports.map((report) => {
    const createdAtTs = isoToEpochSeconds(report.createdAt);
    return {
      id: documentId(
        `compaction_report:${params.catalog.sessionKey}:${report.operationId}`,
      ),
      type: "compaction_report",
      source_id: `${params.catalog.sessionKey}:${report.operationId}`,
      title,
      body: report.report,
      scope_key: `session:${params.catalog.sessionKey}`,
      session_key: params.catalog.sessionKey,
      session_title: title,
      lineage: params.lineage,
      entry_id: report.compactionEntryId,
      ...(report.coveredRange.lastTurnNo === undefined
        ? {}
        : { turn_no: report.coveredRange.lastTurnNo }),
      message_created_at: report.createdAt,
      created_at: report.createdAt,
      updated_at: report.createdAt,
      created_at_ts: createdAtTs,
      updated_at_ts: createdAtTs,
      public_chat: publicChatFlag(params.catalog),
      tags: ["compaction_report"],
    };
  });
}

export function stripInjectedContext(text: string): string {
  return text.replace(INJECTED_METADATA_BLOCK, "").trim();
}

function documentId(value: string): string {
  return value.length <= 511 && !value.includes("\0") ? value : `doc_${sha256(value)}`;
}

export function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = offset + maxChars;
    if (end < text.length) {
      const lastNewline = text.lastIndexOf("\n", end);
      if (lastNewline - offset >= Math.floor(maxChars / 2)) end = lastNewline;
    }
    chunks.push(text.slice(offset, end));
    offset = end;
    if (text[offset] === "\n") offset += 1;
  }
  return chunks;
}

function readLocatorMetadata(item: SessionHistoryItem): LocatorMetadata | null {
  const metadata = readLocatorRecord(item);
  if (!metadata) return null;
  const seq = positiveInteger(metadata.seq);
  if (seq === undefined) return null;
  return {
    seq,
    ...(optionalText(metadata.id) ? { id: optionalText(metadata.id) } : {}),
    ...(nonNegativeInteger(metadata.ts) === undefined
      ? {}
      : { ts: nonNegativeInteger(metadata.ts) }),
    ...(positiveInteger(metadata.turnNo) === undefined
      ? {}
      : { turnNo: positiveInteger(metadata.turnNo) }),
    ...(optionalText(metadata.kind) ? { kind: optionalText(metadata.kind) } : {}),
    ...(speakerKind(metadata.speaker) ? { speaker: speakerKind(metadata.speaker) } : {}),
    ...(metadata.searchable === false ? { searchable: false as const } : {}),
  };
}

/** A speaker kind is a short lowercase word; anything else is not one. */
function speakerKind(value: unknown): string | undefined {
  const text = optionalText(value);
  return text && /^[a-z_]{1,32}$/.test(text) ? text : undefined;
}

function extractMessageText(message: SessionHistoryItem): string {
  let raw = "";
  if (typeof message.content === "string") {
    raw = message.content;
  } else if (Array.isArray(message.content)) {
    raw = message.content
      .map((part) => {
        if (!part || typeof part !== "object" || Array.isArray(part)) return "";
        return optionalText((part as Record<string, unknown>).text) ?? "";
      })
      .filter(Boolean)
      .join("\n");
  } else if (typeof message.text === "string") {
    raw = message.text;
  }
  return stripInjectedContext(raw.trim());
}

function sessionTitle(catalog: SessionCatalogEntry): string {
  return catalog.title ?? humaniseSessionKey(catalog.sessionKey);
}

const CHANNEL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  slack: "Slack",
  signal: "Signal",
  imessage: "iMessage",
  matrix: "Matrix",
  sms: "SMS",
  msteams: "MS Teams",
  mattermost: "Mattermost",
  direct: "Direct",
};

function humaniseSessionKey(sessionKey: string): string {
  if (/^\d+$/.test(sessionKey)) return `Chat: ${sessionKey}`;
  const colonIndex = sessionKey.indexOf(":");
  if (colonIndex < 0) return sessionKey;
  const prefix = sessionKey.slice(0, colonIndex).toLowerCase();
  const rest = sessionKey.slice(colonIndex + 1);
  const label = CHANNEL_LABELS[prefix];
  if (!label) return sessionKey;
  const humanised = rest
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (character) => character.toUpperCase())
    .trim();
  return `${label}: ${humanised}`;
}

function deriveAgentIdFromSessionKey(sessionKey: string): string | undefined {
  const parts = sessionKey.split(":");
  return parts.length >= 2 && parts[0] === "agent" && parts[1]?.trim()
    ? parts[1].trim().toLowerCase()
    : undefined;
}

function epochMsToIso(value: number): string | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  return new Date(value).toISOString();
}

function epochMsToSeconds(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value / 1_000) : undefined;
}

function isoToEpochSeconds(value: string): number | undefined {
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) ? Math.floor(epochMs / 1_000) : undefined;
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
