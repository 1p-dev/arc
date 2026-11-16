import type { PlayerOneConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { forEachSessionEntry, resolveSessionEntryByKey } from "../config/sessions/store.js";
import { getSubagentDepth, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import { resolveDefaultAgentId } from "./agent-scope.js";

type SessionDepthEntry = {
  sessionId?: unknown;
  spawnDepth?: unknown;
  reportsTo?: unknown;
  spawnedBy?: unknown;
};

function normalizeSpawnDepth(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const numeric = Number(trimmed);
    return Number.isInteger(numeric) && numeric >= 0 ? numeric : undefined;
  }
  return undefined;
}

function normalizeSessionKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

// Scan one agent's store for an entry whose sessionId matches. The sessionId
// column was dropped from the SQLite schema as write-only, so this is a bounded
// page walk with early exit -- the same O(n) the legacy JSON scan was, and it
// only runs after every key candidate has missed. Cached per store+id so the
// ancestry walk never repeats a scan.
function findEntryBySessionIdInStore(
  storePath: string,
  sessionId: string,
  cache: Map<string, SessionDepthEntry | null>,
): SessionDepthEntry | undefined {
  const cacheKey = `${storePath}\0${sessionId}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  let found: SessionDepthEntry | undefined;
  try {
    forEachSessionEntry(storePath, (row) => {
      const candidate = normalizeSessionKey((row.entry as SessionDepthEntry)?.sessionId);
      if (candidate && candidate === sessionId) {
        found = row.entry as SessionDepthEntry;
        return false;
      }
      return undefined;
    });
  } catch {
    // ignore unavailable stores
  }
  cache.set(cacheKey, found ?? null);
  return found;
}

function buildKeyCandidates(rawKey: string, cfg?: PlayerOneConfig): string[] {
  if (!cfg) {
    return [rawKey];
  }
  if (rawKey === "global" || rawKey === "unknown") {
    return [rawKey];
  }
  if (parseAgentSessionKey(rawKey)) {
    return [rawKey];
  }
  const defaultAgentId = resolveDefaultAgentId(cfg);
  const prefixed = `agent:${defaultAgentId}:${rawKey}`;
  return prefixed === rawKey ? [rawKey] : [rawKey, prefixed];
}

function findEntryBySessionId(
  store: Record<string, SessionDepthEntry>,
  sessionId: string,
): SessionDepthEntry | undefined {
  const normalizedSessionId = normalizeSessionKey(sessionId);
  if (!normalizedSessionId) {
    return undefined;
  }
  for (const entry of Object.values(store)) {
    const candidateSessionId = normalizeSessionKey(entry?.sessionId);
    if (candidateSessionId && candidateSessionId === normalizedSessionId) {
      return entry;
    }
  }
  return undefined;
}

function resolveEntryForSessionKey(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  store?: Record<string, SessionDepthEntry>;
  cache: Map<string, SessionDepthEntry | null>;
}): SessionDepthEntry | undefined {
  const candidates = buildKeyCandidates(params.sessionKey, params.cfg);

  if (params.store) {
    for (const key of candidates) {
      const entry = params.store[key];
      if (entry) {
        return entry;
      }
    }
    return findEntryBySessionId(params.store, params.sessionKey);
  }

  if (!params.cfg) {
    return undefined;
  }

  // Read through the sessions store API, never the legacy JSON file. The
  // migration to SQLite renames sessions.json to .premigration.bak on first
  // touch, so a raw file read silently returns nothing on any migrated
  // instance and the depth walk collapses to key-shape depth -- which is
  // always 1 for flat child keys, disabling the spawn depth limit.
  const storePaths: string[] = [];
  for (const key of candidates) {
    const parsed = parseAgentSessionKey(key);
    if (!parsed?.agentId) {
      continue;
    }
    const storePath = resolveStorePath(params.cfg.session?.store, {
      agentId: parsed.agentId,
    });
    if (!storePaths.includes(storePath)) {
      storePaths.push(storePath);
    }
    try {
      const match = resolveSessionEntryByKey(storePath, key);
      if (match?.entry) {
        return match.entry as SessionDepthEntry;
      }
    } catch {
      // ignore unavailable stores
    }
  }

  // Key candidates missed everywhere: the caller may have passed a sessionId.
  for (const storePath of storePaths) {
    const entry = findEntryBySessionIdInStore(storePath, params.sessionKey, params.cache);
    if (entry) {
      return entry;
    }
  }

  return undefined;
}

export function getSubagentDepthFromSessionStore(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: PlayerOneConfig;
    store?: Record<string, SessionDepthEntry>;
  },
): number {
  const raw = (sessionKey ?? "").trim();
  const fallbackDepth = getSubagentDepth(raw);
  if (!raw) {
    return fallbackDepth;
  }

  const cache = new Map<string, SessionDepthEntry | null>();
  const visited = new Set<string>();

  const depthFromStore = (key: string): number | undefined => {
    const normalizedKey = normalizeSessionKey(key);
    if (!normalizedKey) {
      return undefined;
    }
    if (visited.has(normalizedKey)) {
      return undefined;
    }
    visited.add(normalizedKey);

    const entry = resolveEntryForSessionKey({
      sessionKey: normalizedKey,
      cfg: opts?.cfg,
      store: opts?.store,
      cache,
    });

    const storedDepth = normalizeSpawnDepth(entry?.spawnDepth);
    if (storedDepth !== undefined) {
      return storedDepth;
    }

    // The session above it now, by the one rule. Only for a row that predates
    // the depth stamp (a move restamps it), and without `parentSessionKey`: a
    // dashboard child with no stamp has always read as depth 0 here, and the
    // announce path treats depth 1 as a helper.
    const lead = leadKeyOf({
      reportsTo: normalizeSessionKey(entry?.reportsTo),
      spawnedBy: normalizeSessionKey(entry?.spawnedBy),
    });
    if (!lead) {
      return undefined;
    }

    const parentDepth = depthFromStore(lead);
    if (parentDepth !== undefined) {
      return parentDepth + 1;
    }

    return getSubagentDepth(lead) + 1;
  };

  return depthFromStore(raw) ?? fallbackDepth;
}
