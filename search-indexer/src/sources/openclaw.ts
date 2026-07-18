import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SearchDocument } from "../types.js";
import { parseFrontmatter } from "../frontmatter.js";
import {
  loadOpenClawConfig,
  resolveAgentIds,
  resolveAgentWorkspaceDir,
  resolveSessionStorePath,
  type OpenClawConfigLite,
} from "../openclaw-config.js";
import {
  readSessionStoreFromDb,
  readSingleSessionFromDb,
  sessionsDbExists,
} from "./sessions-db.js";

export type SessionEntry = {
  sessionId?: string;
  updatedAt?: number;
  sessionFile?: string;
  displayName?: string;
  subject?: string;
};

type TranscriptMessage = {
  id?: string;
  role?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  text?: string;
  timestamp?: string | number;
  createdAt?: string | number;
  created_at?: string | number;
};

/**
 * A pointer to one session's transcript, cheap to produce: resolving it reads the
 * (small) session-store JSON and `stat`s the transcript for its `rev`, but never parses
 * the transcript. The streaming reindex uses `rev` to skip unchanged sessions before
 * paying the parse cost, and `buildSessionDocuments` turns a ref into the full document
 * set only when it has actually changed.
 */
export type SessionRef = {
  sessionKey: string;
  agentId: string;
  entry: SessionEntry;
  sessionsDir: string;
  transcriptPath: string;
  /** `"<fileSize>:<mtimeMs>"`, or undefined if the transcript is missing. */
  rev?: string;
};

/** Per-agent transcript directory: `<stateDir>/agents/<agentId>/sessions`. */
function sessionsDirFor(stateDir: string, agentId: string): string {
  return path.join(stateDir, "agents", agentId.trim().toLowerCase(), "sessions");
}

/**
 * List every session as a lightweight ref (no transcript parse), so the caller can
 * decide per session whether to parse it.
 *
 * Primary source is the gateway's SQLite session store (`<stateDir>/sessions.db`);
 * it replaced the per-agent `sessions.json` blob, which the migration renamed away
 * (see ./sessions-db.ts). The legacy JSON reader is kept as a fallback for
 * pre-migration instances that still have `sessions.json`.
 */
export function listSessionRefs(params: {
  configPath: string;
  stateDir: string;
}): SessionRef[] {
  const refs: SessionRef[] = [];

  const pushRef = (
    sessionKey: string,
    entry: SessionEntry,
    sessionsDir: string,
    namespaceAgentId: string,
  ): void => {
    if (!entry?.sessionId) return;
    const resolvedAgentId = deriveAgentIdFromSessionKey(sessionKey) || namespaceAgentId;
    const transcriptPath = resolveTranscriptPath({
      sessionsDir,
      sessionId: entry.sessionId ?? "",
      sessionFile: entry.sessionFile,
    });
    refs.push({
      sessionKey,
      agentId: resolvedAgentId,
      entry,
      sessionsDir,
      transcriptPath,
      rev: safeFileRev(transcriptPath),
    });
  };

  // Primary: SQLite store. The row's `agentId` namespace is the transcript dir.
  const dbSessions = sessionsDbExists(params.stateDir)
    ? readSessionStoreFromDb(params.stateDir)
    : null;
  if (dbSessions) {
    for (const s of dbSessions) {
      pushRef(s.sessionKey, s.entry, sessionsDirFor(params.stateDir, s.agentId), s.agentId);
    }
    return dedupeBy(refs, (ref) => ref.sessionKey);
  }

  // Fallback: legacy per-agent `sessions.json` (pre-migration instances).
  const config = loadOpenClawConfig(params.configPath);
  const addStore = (storePath: string, agentId: string): void => {
    const store = loadSessionStore(storePath);
    const sessionsDir = path.dirname(storePath);
    for (const [sessionKey, entry] of Object.entries(store)) {
      pushRef(sessionKey, entry, sessionsDir, agentId);
    }
  };

  const sharedStorePath = config.session?.store && !config.session.store.includes("{agentId}")
    ? path.resolve(config.session.store)
    : null;

  if (sharedStorePath) {
    addStore(sharedStorePath, "main");
  } else {
    for (const agentId of resolveAgentIds(config)) {
      addStore(resolveSessionStorePath({ config, stateDir: params.stateDir, agentId }), agentId);
    }
  }

  return dedupeBy(refs, (ref) => ref.sessionKey);
}

/** Build the full document set (parent + message chunks) for a single session ref. */
export function buildSessionDocuments(ref: SessionRef): SearchDocument[] {
  return sessionEntryToDocs({
    sessionKey: ref.sessionKey,
    entry: ref.entry,
    sessionsDir: ref.sessionsDir,
    agentId: ref.agentId,
  });
}

/** Re-read agent documents only. */
export function readOpenClawAgentDocuments(params: {
  configPath: string;
  stateDir: string;
}): SearchDocument[] {
  const config = loadOpenClawConfig(params.configPath);
  const configUpdatedAt = safeFileMtimeIso(params.configPath);
  return readAgentDocuments({ config, stateDir: params.stateDir, configUpdatedAt });
}

/** Re-read skill documents only. */
export function readOpenClawSkillDocuments(params: {
  configPath: string;
  stateDir: string;
  homeDir?: string;
}): SearchDocument[] {
  const config = loadOpenClawConfig(params.configPath);
  return readSkillDocuments({ config, stateDir: params.stateDir, homeDir: params.homeDir });
}

/** Re-read documents for a single session by key. */
export function readOpenClawSingleSessionDocuments(params: {
  configPath: string;
  stateDir: string;
  sessionKey: string;
  agentId?: string;
}): SearchDocument[] {
  const ref = readOpenClawSingleSessionRef(params);
  return ref ? buildSessionDocuments(ref) : [];
}

/** Point-read one session ref so callers can inspect its generation before parsing it. */
export function readOpenClawSingleSessionRef(params: {
  configPath: string;
  stateDir: string;
  sessionKey: string;
  agentId?: string;
}): SessionRef | null {
  const agentId = params.agentId || deriveAgentIdFromSessionKey(params.sessionKey) || "main";

  // Primary: SQLite store. The row's `agentId` namespace is the transcript dir.
  if (sessionsDbExists(params.stateDir)) {
    const row = readSingleSessionFromDb(params.stateDir, params.sessionKey, agentId);
    if (!row?.entry?.sessionId) return null;
    const sessionsDir = sessionsDirFor(params.stateDir, row.agentId);
    const transcriptPath = resolveTranscriptPath({
      sessionsDir,
      sessionId: row.entry.sessionId,
      sessionFile: row.entry.sessionFile,
    });
    return {
      sessionKey: params.sessionKey,
      entry: row.entry,
      sessionsDir,
      agentId: row.agentId,
      transcriptPath,
      rev: safeFileRev(transcriptPath),
    };
  }

  // Fallback: legacy per-agent `sessions.json` (pre-migration instances).
  const config = loadOpenClawConfig(params.configPath);
  const sharedStorePath = config.session?.store && !config.session.store.includes("{agentId}")
    ? path.resolve(config.session.store)
    : null;

  const storePath = sharedStorePath ?? resolveSessionStorePath({
    config,
    stateDir: params.stateDir,
    agentId,
  });

  const store = loadSessionStore(storePath);
  const entry = store[params.sessionKey];
  if (!entry?.sessionId) return null;

  const sessionsDir = path.dirname(storePath);
  const transcriptPath = resolveTranscriptPath({
    sessionsDir,
    sessionId: entry.sessionId,
    sessionFile: entry.sessionFile,
  });
  return {
    sessionKey: params.sessionKey,
    entry,
    sessionsDir,
    agentId,
    transcriptPath,
    rev: safeFileRev(transcriptPath),
  };
}

function readAgentDocuments(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  configUpdatedAt?: string;
}): SearchDocument[] {
  const docs: SearchDocument[] = [];
  for (const agentId of resolveAgentIds(params.config)) {
    const entry = (params.config.agents?.list ?? []).find(
      (item) => item.id?.trim().toLowerCase() === agentId,
    );
    const title = entry?.name?.trim() || entry?.identity?.name?.trim() || agentId;
    const body = [
      entry?.name,
      entry?.identity?.name,
      entry?.identity?.theme,
      entry?.identity?.emoji,
      entry?.workspace,
      entry ? JSON.stringify(entry) : undefined,
    ]
      .filter(Boolean)
      .join("\n");
    docs.push({
      id: `agent:${agentId}`,
      type: "agent",
      source_id: agentId,
      title,
      body,
      scope_key: `agent:${agentId}`,
      updated_at: params.configUpdatedAt,
      agent_id: agentId,
      tags: ["agent"],
    });
  }
  return docs;
}

function readSkillDocuments(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  homeDir?: string;
}): SearchDocument[] {
  const docs: SearchDocument[] = [];
  const seen = new Set<string>();
  const skillRoots = resolveSkillRoots(params);

  for (const root of skillRoots) {
    if (!root || !fs.existsSync(root)) continue;
    for (const skillFile of findSkillFiles(root)) {
      const raw = safeReadUtf8(skillFile);
      if (!raw) continue;
      const frontmatter = parseFrontmatter(raw);
      const skillDir = path.dirname(skillFile);
      const skillName = path.basename(skillDir);
      if (seen.has(skillName)) continue;
      seen.add(skillName);

      const title = skillName;
      const description = extractSkillDescription(raw);
      const skillUpdatedAt = safeFileMtimeIso(skillFile);
      const body = [
        extractSkillTitle(raw),
        description,
        stringField(frontmatter.description),
        stringField(frontmatter.emoji),
        stringField(frontmatter.homepage),
        stringField(frontmatter["primary-env"]),
        stringField(frontmatter["skill-key"]),
        extractSearchableMarkdown(raw),
      ]
        .filter(Boolean)
        .join("\n");

      docs.push({
        id: `skill:${skillName}`,
        type: "skill",
        source_id: skillName,
        title,
        body,
        scope_key: `skill:${skillName}`,
        updated_at: skillUpdatedAt,
        skill_key: stringField(frontmatter["skill-key"]) || skillName,
        tags: ["skill", sourceTagForSkillPath(root, skillFile)],
      });
    }
  }

  return docs;
}

function resolveSkillRoots(params: {
  config: OpenClawConfigLite;
  stateDir: string;
  homeDir?: string;
}): string[] {
  const roots = new Set<string>();
  roots.add(path.join(params.stateDir, "skills"));

  for (const agentId of resolveAgentIds(params.config)) {
    const workspaceDir = resolveAgentWorkspaceDir({
      config: params.config,
      stateDir: params.stateDir,
      agentId,
    });
    roots.add(path.join(workspaceDir, "skills"));
    roots.add(path.join(workspaceDir, ".agents", "skills"));
  }

  for (const extraDir of params.config.skills?.load?.extraDirs ?? []) {
    const trimmed = extraDir.trim();
    if (trimmed) roots.add(path.resolve(trimmed));
  }

  const home = params.homeDir?.trim() || process.env.SEARCH_INDEXER_HOME_DIR?.trim() || os.homedir();
  roots.add(path.join(home, ".agents", "skills"));

  return [...roots];
}

function findSkillFiles(root: string): string[] {
  const results: string[] = [];
  if (fs.existsSync(path.join(root, "SKILL.md"))) {
    results.push(path.join(root, "SKILL.md"));
  }
  for (const entry of safeReadDir(root)) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(root, entry.name, "SKILL.md");
    if (fs.existsSync(nested)) results.push(nested);
  }
  return results;
}

function safeReadDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeReadUtf8(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function extractSkillDescription(raw: string): string {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const lines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => !line.startsWith("#")) ?? "";
}

function extractSkillTitle(raw: string): string | undefined {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const titleLine = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("# "));
  return titleLine?.replace(/^#\s+/, "").trim() || undefined;
}

function extractSearchableMarkdown(raw: string): string {
  const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  return stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("#"))
    .slice(0, 20)
    .join("\n");
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function sourceTagForSkillPath(root: string, filePath: string): string {
  const normalized = `${root} ${filePath}`.toLowerCase();
  if (normalized.includes(".agents")) return "agents-skills";
  if (normalized.includes("/skills") || normalized.includes("\\skills")) return "skills";
  return "skill";
}

function loadSessionStore(storePath: string): Record<string, SessionEntry> {
  if (!fs.existsSync(storePath)) return {};
  try {
    const raw = fs.readFileSync(storePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return {};
    if (!parsed || typeof parsed !== "object") return {};
    return parsed as Record<string, SessionEntry>;
  } catch {
    return {};
  }
}

const SESSION_SUMMARY_MESSAGES = 12;

function sessionEntryToDocs(params: {
  sessionKey: string;
  entry: SessionEntry;
  sessionsDir: string;
  agentId: string;
}): SearchDocument[] {
  const { sessionKey, entry, sessionsDir, agentId } = params;
  const docs: SearchDocument[] = [];
  const transcriptPath = resolveTranscriptPath({
    sessionsDir,
    sessionId: entry.sessionId ?? "",
    sessionFile: entry.sessionFile,
  });
  const transcriptUpdatedAt = safeFileMtimeIso(transcriptPath);
  const transcriptRev = safeFileRev(transcriptPath);
  const messages = readTranscriptMessages(transcriptPath);
  const resolvedAgentId = deriveAgentIdFromSessionKey(sessionKey) || agentId;
  const messageDocs = buildSessionMessageDocuments({
    sessionKey,
    messages,
    scopeKey: `session:${sessionKey}`,
    agentId: resolvedAgentId,
    fallbackUpdatedAt: transcriptUpdatedAt,
  });

  const bodyParts: string[] = [];
  if (entry.displayName?.trim()) bodyParts.push(entry.displayName.trim());
  if (entry.subject?.trim()) bodyParts.push(entry.subject.trim());
  const summaryCount = Math.min(messageDocs.length, SESSION_SUMMARY_MESSAGES);
  for (let i = 0; i < summaryCount; i++) {
    bodyParts.push(`${messageDocs[i].message_role ?? "unknown"}: ${messageDocs[i].body}`);
  }

  const title =
    entry.displayName?.trim() ||
    entry.subject?.trim() ||
    firstUserText(messages) ||
    humaniseSessionKey(sessionKey);
  docs.push({
    id: `session:${sessionKey}`,
    type: "session",
    source_id: sessionKey,
    title,
    body: bodyParts.join("\n"),
    scope_key: `session:${sessionKey}`,
    // The transcript rev (fileSize:mtimeMs) is the canonical change marker. Stamping it
    // here means both the periodic delta sweep and the live per-session reindex store the
    // same marker, so a sweep correctly skips a session the live path already indexed.
    // Falls back to the default updated_at marker only when the transcript is missing.
    staleness_key: transcriptRev,
    updated_at:
      typeof entry.updatedAt === "number"
        ? new Date(entry.updatedAt).toISOString()
        : transcriptUpdatedAt,
    session_key: sessionKey,
    agent_id: resolvedAgentId,
    tags: ["session"],
  });
  for (const doc of messageDocs) {
    doc.session_title = title;
    // Readable title for the hit: the chat's human title, not "role #n (<uuid>)".
    doc.title = title;
    docs.push(doc);
  }

  return docs;
}

function resolveTranscriptPath(params: {
  sessionsDir: string;
  sessionId: string;
  sessionFile?: string;
}): string {
  if (params.sessionFile?.trim()) {
    const candidate = params.sessionFile.trim();
    // sessionFile may be an absolute path from the gateway container (e.g.
    // /data/state/agents/…) which doesn't exist in the search-indexer
    // container.  Use just the filename and resolve relative to sessionsDir.
    const filename = path.isAbsolute(candidate) ? path.basename(candidate) : candidate;
    return path.join(params.sessionsDir, filename);
  }
  return path.join(params.sessionsDir, `${params.sessionId}.jsonl`);
}

function readTranscriptMessages(filePath: string): TranscriptMessage[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const out: TranscriptMessage[] = [];
    let start = 0;
    while (start < raw.length) {
      let end = raw.indexOf("\n", start);
      if (end === -1) end = raw.length;
      const line = raw.slice(start, end).trim();
      start = end + 1;
      if (!line) continue;
      const parsed = JSON.parse(line) as { message?: TranscriptMessage };
      if (parsed?.message) out.push(parsed.message);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Channel turns are prefixed by the gateway with injected context blocks of the form
 *   `<Label> (untrusted metadata):\n```json\n{...}\n````\n`
 * (e.g. "Conversation info", "Sender"). That JSON is machine context, not conversation --
 * indexing it floods search with noise that outranks real text (a query like "mission #1"
 * surfaced these blocks). Strip them, leaving the user's actual message.
 */
const INJECTED_METADATA_BLOCK = /^[^\n]*\(untrusted metadata\):\s*```[\w-]*\s*[\s\S]*?```[ \t]*\n?/gim;

export function stripInjectedContext(text: string): string {
  return text.replace(INJECTED_METADATA_BLOCK, "").trim();
}

function extractMessageText(message: TranscriptMessage): string {
  let raw = "";
  if (typeof message.content === "string") {
    raw = message.content;
  } else if (Array.isArray(message.content)) {
    raw = message.content
      .map((part) => (typeof part.text === "string" ? part.text.trim() : ""))
      .filter(Boolean)
      .join("\n");
  } else if (typeof message.text === "string") {
    raw = message.text;
  }
  return stripInjectedContext(raw.trim());
}

const CHUNK_SIZE_CHARS = 4_000;

/**
 * Message roles we do NOT index. Tool results / tool-call payloads are large, noisy
 * machine output (command dumps, JSON blobs) that match keywords incidentally and bury
 * the actual conversation in search results -- and they dominate the index by volume.
 * Skipping them sharpens relevance and shrinks the index. The conversational content
 * (user / assistant / system text) is what people actually search for.
 */
const SKIP_MESSAGE_ROLES = new Set(["toolresult", "tool", "tool_result", "tool-result"]);

export function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = offset + maxChars;
    if (end < text.length) {
      const lastNewline = text.lastIndexOf("\n", end);
      if (lastNewline > offset) end = lastNewline;
    }
    chunks.push(text.slice(offset, end));
    offset = end;
    if (text[offset] === "\n") offset++;
  }
  return chunks;
}

function buildSessionMessageDocuments(params: {
  sessionKey: string;
  messages: TranscriptMessage[];
  scopeKey: string;
  agentId: string;
  fallbackUpdatedAt?: string;
}): SearchDocument[] {
  const docs: SearchDocument[] = [];
  params.messages.forEach((message, index) => {
    if (SKIP_MESSAGE_ROLES.has((message.role ?? "").toLowerCase())) return;
    const text = extractMessageText(message);
    if (!text) return;
    const messageCreatedAt = coerceTimestamp(message) ?? params.fallbackUpdatedAt;
    const chunks = chunkText(text, CHUNK_SIZE_CHARS);
    for (let ci = 0; ci < chunks.length; ci++) {
      const isChunked = chunks.length > 1;
      docs.push({
        id: isChunked
          ? `session_message:${params.sessionKey}:${index}:c${ci}`
          : `session_message:${params.sessionKey}:${index}`,
        type: "session_message",
        source_id: `${params.sessionKey}:${message.id ?? index}`,
        // Title is set to the session's human-readable title by sessionEntryToDocs after
        // build (so a hit reads as the chat name, not "toolResult #25 (<uuid>)").
        title: "",
        body: chunks[ci],
        scope_key: params.scopeKey,
        session_key: params.sessionKey,
        agent_id: params.agentId,
        message_index: index,
        message_role: message.role ?? "unknown",
        message_created_at: messageCreatedAt,
        updated_at: messageCreatedAt,
        tags: isChunked
          ? ["session_message", message.role ?? "unknown", `chunk:${ci}:${chunks.length}`]
          : ["session_message", message.role ?? "unknown"],
      });
    }
  });
  return docs;
}

function safeFileMtimeIso(filePath: string): string | undefined {
  try {
    return fs.statSync(filePath).mtime.toISOString();
  } catch {
    return undefined;
  }
}

/**
 * Cheap, file-derived change marker: `"<fileSize>:<mtimeMs>"`. Mirrors the transcript
 * `rev` the plugin's message-offset-index uses -- it moves on any write (append, edit,
 * delete, truncate) and cannot silently drift because it is read from the file itself.
 * Returns undefined when the transcript does not exist.
 */
function safeFileRev(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return undefined;
  }
}

/** Known channel prefixes → display labels. */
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

/**
 * Turn a raw session key into a human-readable title.
 * e.g. "telegram:555000123" → "Telegram: 555000123"
 *      "whatsapp:g-book-club-chat" → "WhatsApp: Book Club Chat"
 */
function humaniseSessionKey(sessionKey: string): string {
  if (/^\d+$/.test(sessionKey)) return `Chat: ${sessionKey}`;

  const colonIdx = sessionKey.indexOf(":");
  if (colonIdx < 0) return sessionKey;

  const prefix = sessionKey.slice(0, colonIdx).toLowerCase();
  const rest = sessionKey.slice(colonIdx + 1);

  if (prefix === "agent" || prefix === "aa") return sessionKey;

  const label = CHANNEL_LABELS[prefix];
  if (!label) return sessionKey;

  const humanised = rest
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();

  return `${label}: ${humanised}`;
}

function coerceTimestamp(message: TranscriptMessage): string | undefined {
  const raw = message.createdAt ?? message.created_at ?? message.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return undefined;
}

function firstUserText(messages: TranscriptMessage[]): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = extractMessageText(message);
    if (text) return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  }
  return undefined;
}

function deriveAgentIdFromSessionKey(sessionKey: string): string | undefined {
  const parts = sessionKey.split(":");
  if (parts.length >= 2 && parts[0] === "agent" && parts[1].trim()) {
    return parts[1].trim().toLowerCase();
  }
  return undefined;
}

function dedupeBy<T>(items: T[], keyFn: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
