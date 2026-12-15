/**
 * Locating a session's metadata and transcript on disk, per agent:
 *
 *   metadata:    the shared session store, addressed by the agent namespace
 *                `<agents>/<agentId>/sessions/sessions.json` (the path is the
 *                namespace key; the rows live in the SQLite store).
 *   transcripts: `<agents>/<agentId>/sessions/<sessionId>.jsonl`, and the
 *                `.jsonl.deleted.*` files a deleted session leaves behind.
 *
 * Every path resolves through the canon's agents dir, so the same code finds
 * the same files on a k8s tenant (`/data/state/agents`) and on bare metal
 * (`~/.1p/agents`).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolvePlayerOneAgentsDir, resolvePlayerOneStateDir } from "../canon/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { resolveSessionEntryAnyNamespace } from "../config/sessions/store.js";

export type SessionMeta = {
  sessionId: string;
  updatedAt: number;
  sessionFile?: string;
  label?: string;
  displayName?: string;
  model?: string;
  modelProvider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  reportsTo?: string;
  spawnedBy?: string;
  spawnDepth?: number;
  channel?: string;
  subject?: string;
  title?: string | null;
  titleSource?: "user" | "auto" | "derived" | "system" | null;
  titleUpdatedAt?: string | null;
  compactionCount?: number;
  parentSessionKey?: string;
  thinkingLevel?: string;
  fastMode?: boolean;
  abortedLastRun?: boolean;
  systemSent?: boolean;
  /** A coding-harness session's ACP meta; only how it was started is read here. */
  acp?: { mode?: string };
  [key: string]: unknown;
};

export type SessionSummary = {
  sessionKey: string;
  sessionId: string;
  updatedAt: number;
  label?: string;
  displayName?: string;
  model?: string;
  modelProvider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  spawnedBy?: string;
  spawnDepth?: number;
  agentId?: string;
  /** Tools the agent has loaded via tools_load this session, and skills pinned
   *  via skills_load(persistent). */
  loadedTools?: string[];
  loadedSkills?: string[];
};

function agentsDir(): string {
  return resolvePlayerOneAgentsDir();
}

/** The store namespace for one agent's sessions. */
function sessionStorePath(agentId: string): string {
  return path.join(agentsDir(), agentId, "sessions", "sessions.json");
}

/**
 * Load and merge all per-agent session stores into one unified map.
 * Reads every resolved state agent namespace through the shared SessionStore.
 */
export async function loadSessionStore(): Promise<Record<string, SessionMeta>> {
  const merged: Record<string, SessionMeta> = {};

  let agentDirs: string[];
  try {
    agentDirs = await fs.readdir(agentsDir());
  } catch {
    return merged;
  }

  for (const agentId of agentDirs) {
    // Read from the runtime's SQLite store via the provider. The storePath only
    // supplies the agent namespace -- sessions.json no longer exists on disk
    // (the migration renamed it to .premigration.bak), so a direct file read
    // would return nothing.
    try {
      // Unbounded BY DESIGN: this is the cross-agent inventory, and it names
      // itself for the same reason the read-all marker exists (#735). It does
      // not go through `loadSessionStore`, so the read-all marker never saw it;
      // the list-all marker does.
      for (const { sessionKey, entry } of SessionStore.list(sessionStorePath(agentId), {
        caller: "session-files:inventory",
      })) {
        const meta = entry as unknown as SessionMeta;
        // Tag each entry with the agent directory it came from so
        // resolveSessionFile can locate the transcript without guessing.
        (meta as any).__agentDir = agentId;
        merged[sessionKey] = meta;
      }
    } catch {
      // No store for this agent -- skip.
    }
  }

  return merged;
}

/**
 * Point-query a single session's metadata by key (O(1)) from the runtime store.
 * Derives the owning agent from the key or uses the explicit fallback agent.
 */
export function loadSessionMetaPoint(sessionKey: string, fallbackAgentId?: string): SessionMeta | undefined {
  const rawAgentId = parseAgentIdFromKey(sessionKey) ?? fallbackAgentId?.trim();
  if (!rawAgentId || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawAgentId)) {
    return undefined;
  }
  const agentId = rawAgentId.toLowerCase();
  const entry = SessionStore.get(sessionStorePath(agentId), sessionKey);
  if (!entry) {
    return undefined;
  }
  return { ...(entry as unknown as SessionMeta), __agentDir: agentId };
}

/** Point-query, then an indexed cross-namespace lookup for a key with no agent. */
export async function loadSessionMeta(sessionKey: string): Promise<SessionMeta | undefined> {
  const pointEntry = loadSessionMetaPoint(sessionKey);
  if (pointEntry) {
    return pointEntry;
  }
  // Fallback for keys that do not encode their agent (#735). This used to read
  // every agent directory and materialise every store to answer one lookup --
  // the second, unmarked whole scan behind the issue, and it fired on every
  // session event whose key missed the point query above
  // (`session-index-hooks.ts`, `context-usage.ts`, `chat-append-session.ts`).
  // `idx_sessions_session_key` answers the same question with one row.
  const match = resolveSessionEntryAnyNamespace(sessionKey);
  if (!match) {
    return undefined;
  }
  return {
    ...(match.entry as unknown as SessionMeta),
    __agentDir: match.namespace,
  };
}

/**
 * An agent folder name from a session key, or null when it could leave the
 * agents folder (shared between `debug.session.read` RPC and the transcript
 * reader tools, T-1208).
 */
export function safeAgentDir(agentDir: string | null | undefined): string | null {
  return agentDir && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(agentDir) && !agentDir.includes("..") ? agentDir : null;
}

/**
 * Parse the agent ID from a session key.
 *
 * Common patterns:
 *   "agent:<agentId>:direct:..."
 *   "agent:<agentId>:subagent:..."
 *   "agent:<agentId>:test:..."
 *   "<agentId>" (bare key for default agents like "main")
 */
export function parseAgentIdFromKey(sessionKey: string): string | undefined {
  const m = sessionKey.match(/^agent:([^:]+)/);
  if (m) {
    return m[1];
  }
  // Bare keys like "main", "coordinator" etc.
  if (!sessionKey.includes(":") && !sessionKey.includes("/")) {
    return sessionKey;
  }
  return undefined;
}

/**
 * Resolve the transcript file path for a session.
 * Uses __agentDir (set by loadSessionStore) then falls back to key parsing.
 */
export async function resolveSessionFile(meta: SessionMeta, sessionKey: string): Promise<string | null> {
  // Explicit path from metadata
  if (meta.sessionFile) {
    const absPath = path.isAbsolute(meta.sessionFile)
      ? meta.sessionFile
      : path.join(resolvePlayerOneStateDir(), meta.sessionFile);
    try {
      await fs.access(absPath);
      return absPath;
    } catch {
      // fall through to search
    }
  }

  // Build candidate list, prioritising the agent dir we loaded from
  const candidates: string[] = [];
  const agentDir = (meta as any).__agentDir as string | undefined;
  if (agentDir) {
    candidates.push(path.join(agentsDir(), agentDir, "sessions", `${meta.sessionId}.jsonl`));
  }

  const agentId = parseAgentIdFromKey(sessionKey);
  if (agentId && agentId !== agentDir) {
    candidates.push(path.join(agentsDir(), agentId, "sessions", `${meta.sessionId}.jsonl`));
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Deleted session recovery
// ---------------------------------------------------------------------------

export type DeletedSessionEntry = {
  sessionId: string;
  filePath: string;
  startTimestamp: string;
  startMs: number;
};

/**
 * Index all deleted JSONL transcript files for an agent directory.
 * Reads the first line (header) of each to extract sessionId and start time.
 */
export async function indexDeletedSessions(agentDir: string): Promise<DeletedSessionEntry[]> {
  const entries: DeletedSessionEntry[] = [];
  const sessionsDir = path.join(agentsDir(), agentDir, "sessions");

  let files: string[];
  try {
    files = await fs.readdir(sessionsDir);
  } catch {
    return entries;
  }

  const deletedFiles = files.filter((f) => f.includes(".jsonl.deleted."));

  for (const file of deletedFiles) {
    const filePath = path.join(sessionsDir, file);
    try {
      const handle = await fs.open(filePath, "r");
      const buf = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buf, 0, 1024, 0);
      await handle.close();
      const firstLine = buf.subarray(0, bytesRead).toString("utf-8").split("\n")[0].trim();
      if (!firstLine) {
        continue;
      }
      const header = JSON.parse(firstLine);
      if (header.id && header.timestamp) {
        entries.push({
          sessionId: header.id,
          filePath,
          startTimestamp: header.timestamp,
          startMs: new Date(header.timestamp).getTime(),
        });
      }
    } catch {
      // Skip unreadable files
    }
  }

  return entries;
}

/**
 * Find a deleted transcript file by sessionId.
 */
export async function findDeletedTranscriptById(agentDir: string, sessionId: string): Promise<string | null> {
  const safeDir = safeAgentDir(agentDir);
  if (!safeDir) {
    return null;
  }
  const sessionsDir = path.join(agentsDir(), safeDir, "sessions");
  try {
    const files = await fs.readdir(sessionsDir);
    const match = files.find((f) => f.startsWith(sessionId) && f.includes(".deleted."));
    if (match) {
      return path.join(sessionsDir, match);
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Find a deleted transcript that started closest to the given timestamp.
 * Used when we know a session was created around a certain time (from activity logs)
 * but don't know its sessionId (because the session store entry was removed).
 *
 * @param agentDir - The agent directory name (e.g. "coordinator")
 * @param targetMs - The target timestamp in milliseconds (from a session_linked activity)
 * @param toleranceMs - Max gap between target and session start (default 30s)
 * @param deletedIndex - Pre-built index to avoid rescanning
 */
export async function findDeletedTranscriptByTime(
  agentDir: string,
  targetMs: number,
  toleranceMs = 30_000,
  deletedIndex?: DeletedSessionEntry[],
): Promise<DeletedSessionEntry | null> {
  const idx = deletedIndex ?? (await indexDeletedSessions(agentDir));

  let best: DeletedSessionEntry | null = null;
  let bestDelta = Infinity;

  for (const entry of idx) {
    const delta = Math.abs(entry.startMs - targetMs);
    if (delta < bestDelta && delta <= toleranceMs) {
      best = entry;
      bestDelta = delta;
    }
  }

  return best;
}

/**
 * List all session keys, optionally filtered.
 */
export async function listSessionKeys(filter?: {
  agentId?: string;
  labelContains?: string;
  minUpdatedAt?: number;
}): Promise<SessionSummary[]> {
  const store = await loadSessionStore();
  const results: SessionSummary[] = [];

  for (const [key, meta] of Object.entries(store)) {
    const agentId = (meta as any).__agentDir ?? parseAgentIdFromKey(key);

    if (filter?.agentId && agentId !== filter.agentId) {
      continue;
    }
    if (filter?.labelContains) {
      const label = (meta.label ?? meta.displayName ?? "").toLowerCase();
      if (!label.includes(filter.labelContains.toLowerCase())) {
        continue;
      }
    }
    if (filter?.minUpdatedAt && meta.updatedAt < filter.minUpdatedAt) {
      continue;
    }

    results.push({
      sessionKey: key,
      sessionId: meta.sessionId,
      updatedAt: meta.updatedAt,
      label: meta.label,
      displayName: meta.displayName,
      model: meta.model,
      modelProvider: meta.modelProvider,
      inputTokens: meta.inputTokens,
      outputTokens: meta.outputTokens,
      totalTokens: meta.totalTokens,
      contextTokens: meta.contextTokens,
      spawnedBy: meta.spawnedBy,
      spawnDepth: meta.spawnDepth,
      agentId,
      loadedTools: (meta as any).loadedTools,
      loadedSkills: (meta as any).loadedSkills,
    });
  }

  // Sort by most recently updated
  results.sort((a, b) => b.updatedAt - a.updatedAt);

  return results;
}
