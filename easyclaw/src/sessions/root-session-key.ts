import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "./session-key-utils.js";

/**
 * The chat a session belongs to.
 *
 * A sub-agent runs under its own session key, so anything keyed on the session
 * alone treats a chat and the helpers it spawned as strangers. Walking
 * `spawnedBy` back to the nearest ordinary chat gives the whole tree one
 * identity, which is what callers reasoning about "whose is this" actually mean.
 *
 * Ordinary chats cost nothing: they are their own root and never touch the
 * store. Sub-agents pay one point query per hop, once, and the answer is cached
 * because parentage never changes. Anything unresolvable is its own root, so a
 * missing or unwritten store entry narrows sharing rather than widening it.
 */

const MAX_ANCESTRY_HOPS = 8;

const rootBySessionKey = new Map<string, string>();

function readSpawnedBy(sessionKey: string): string | undefined {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  try {
    const cfg = loadConfig();
    const storePath = resolveStorePath(cfg.session?.store, { agentId: parsed.agentId });
    const match = resolveSessionEntryByKey(storePath, sessionKey);
    const spawnedBy = (match?.entry as { spawnedBy?: unknown } | undefined)?.spawnedBy;
    if (typeof spawnedBy !== "string") {
      return undefined;
    }
    const trimmed = spawnedBy.trim();
    return trimmed || undefined;
  } catch {
    // An unavailable store means unknown parentage, never a wrong one.
    return undefined;
  }
}

export function resolveRootSessionKey(sessionKey: string | undefined | null): string | undefined {
  const raw = sessionKey?.trim();
  if (!raw) {
    return undefined;
  }
  if (!isSubagentSessionKey(raw)) {
    return raw;
  }
  const cached = rootBySessionKey.get(raw);
  if (cached) {
    return cached;
  }

  let current = raw;
  const visited = new Set<string>([current]);
  for (let hop = 0; hop < MAX_ANCESTRY_HOPS; hop += 1) {
    const parent = readSpawnedBy(current);
    if (!parent || visited.has(parent)) {
      break;
    }
    visited.add(parent);
    current = parent;
    if (!isSubagentSessionKey(current)) {
      break;
    }
  }

  if (current === raw) {
    // Unresolved for now; the store entry may simply not be written yet, so
    // this is deliberately not cached.
    return raw;
  }
  rootBySessionKey.set(raw, current);
  return current;
}

// oxlint-disable-next-line no-underscore-dangle -- Explicit test-only state reset.
export const __resetRootSessionKeyCacheForTests = (): void => {
  rootBySessionKey.clear();
};
