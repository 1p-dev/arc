import { loadConfig } from "../config/config.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { resolveSessionEntryByKey } from "../config/sessions/store.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "./session-key-utils.js";
import { leadKeyOf } from "./session-lineage.js";

/**
 * The chat a session belongs to.
 *
 * A sub-agent runs under its own session key, so anything keyed on the session
 * alone treats a chat and the helpers it spawned as strangers. Walking the lead
 * chain (`leadKeyOf`) back to the nearest ordinary chat gives the whole tree one
 * identity, which is what callers reasoning about "whose is this" actually mean.
 *
 * Ordinary chats cost nothing: they are their own root and never touch the
 * store. Sub-agents pay one point query per hop, once, and the answer is cached
 * until a move changes a place (`forgetRootSessionKeys`). Anything unresolvable is its own root, so a
 * missing or unwritten store entry narrows sharing rather than widening it.
 */

const MAX_ANCESTRY_HOPS = 8;

const rootBySessionKey = new Map<string, string>();

type RowLineage = { lead?: string; rootSessionKey?: string };

function readLineage(sessionKey: string): RowLineage {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed?.agentId) {
    return {};
  }
  try {
    const cfg = loadConfig();
    const storePath = resolveStorePath(cfg.session?.store, { agentId: parsed.agentId });
    const entry = resolveSessionEntryByKey(storePath, sessionKey)?.entry;
    const rootSessionKey = typeof entry?.rootSessionKey === "string" ? entry.rootSessionKey.trim() : "";
    return {
      lead: leadKeyOf(entry) ?? undefined,
      rootSessionKey: rootSessionKey || undefined,
    };
  } catch {
    // An unavailable store means unknown parentage, never a wrong one.
    return {};
  }
}

/** A move changed who a session reports to: every cached root may be stale. */
export function forgetRootSessionKeys(): void {
  rootBySessionKey.clear();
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
    const lineage = readLineage(current);
    // A row written since the lineage fields landed already knows its root, so
    // the walk stops at the first hop instead of climbing the whole chain. The
    // walk stays as the answer for rows written before them, and for a stored
    // root that points at a chat this store cannot see.
    if (lineage.rootSessionKey && lineage.rootSessionKey !== current) {
      current = lineage.rootSessionKey;
      break;
    }
    const parent = lineage.lead;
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
