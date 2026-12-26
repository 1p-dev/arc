import { DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH } from "../config/agent-limits.js";
import type { PlayerOneConfig } from "../config/config.js";
import { findSessionEntriesBySessionId, resolveSessionEntryByKey, resolveStorePath } from "../config/sessions.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { isManagerRole } from "../sessions/session-role.js";
import { getSubagentDepthFromSessionStore } from "./subagent-depth.js";

export const SUBAGENT_SESSION_ROLES = ["main", "orchestrator", "leaf"] as const;
export type SubagentSessionRole = (typeof SUBAGENT_SESSION_ROLES)[number];

export const SUBAGENT_CONTROL_SCOPES = ["children", "none"] as const;
export type SubagentControlScope = (typeof SUBAGENT_CONTROL_SCOPES)[number];

type SessionCapabilityEntry = {
  sessionId?: unknown;
  spawnDepth?: unknown;
  subagentRole?: unknown;
  subagentControlScope?: unknown;
  /** The role its start named (`sessions/session-role.ts`), not the depth role above. */
  role?: unknown;
};

function normalizeSessionKey(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function normalizeSubagentRole(value: unknown): SubagentSessionRole | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return SUBAGENT_SESSION_ROLES.find((entry) => entry === trimmed);
}

function normalizeSubagentControlScope(value: unknown): SubagentControlScope | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  return SUBAGENT_CONTROL_SCOPES.find((entry) => entry === trimmed);
}

/**
 * Resolve one capability entry without materialising the store (#735).
 *
 * `pi-tools.policy.ts` calls this while building the tool policy for a turn, so
 * it used to cost a whole-store read and a JSON.parse of every row on every
 * turn: 250 ms per call at 22k sessions (2026-06-14). It only ever wanted one
 * entry.
 *
 * The key arm is a point query. The by-sessionId arm was the reason the whole
 * read survived the first pass -- there was no index to follow -- and #727's v5
 * `idx_sessions_session_id_json` is that index, so it follows now.
 */
function readSessionCapabilityEntry(
  storePath: string,
  agentId: string,
  sessionKey: string,
): SessionCapabilityEntry | undefined {
  try {
    const byKey = resolveSessionEntryByKey(storePath, sessionKey);
    if (byKey?.entry) {
      return byKey.entry as SessionCapabilityEntry;
    }
    const normalizedSessionId = normalizeSessionKey(sessionKey);
    if (!normalizedSessionId) {
      return undefined;
    }
    const matches = findSessionEntriesBySessionId([{ agentId, storePath }], normalizedSessionId);
    return matches[0]?.entry as SessionCapabilityEntry | undefined;
  } catch {
    return undefined;
  }
}

function findEntryBySessionId(
  store: Record<string, SessionCapabilityEntry>,
  sessionId: string,
): SessionCapabilityEntry | undefined {
  const normalizedSessionId = normalizeSessionKey(sessionId);
  if (!normalizedSessionId) {
    return undefined;
  }
  for (const entry of Object.values(store)) {
    const candidateSessionId = normalizeSessionKey(entry?.sessionId);
    if (candidateSessionId === normalizedSessionId) {
      return entry;
    }
  }
  return undefined;
}

function resolveSessionCapabilityEntry(params: {
  sessionKey: string;
  cfg?: PlayerOneConfig;
  store?: Record<string, SessionCapabilityEntry>;
}): SessionCapabilityEntry | undefined {
  if (params.store) {
    return params.store[params.sessionKey] ?? findEntryBySessionId(params.store, params.sessionKey);
  }
  if (!params.cfg) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(params.sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: parsed.agentId,
  });
  return readSessionCapabilityEntry(storePath, parsed.agentId, params.sessionKey);
}

export function resolveSubagentRoleForDepth(params: { depth: number; maxSpawnDepth?: number }): SubagentSessionRole {
  const depth = Number.isInteger(params.depth) ? Math.max(0, params.depth) : 0;
  const maxSpawnDepth =
    typeof params.maxSpawnDepth === "number" && Number.isFinite(params.maxSpawnDepth)
      ? Math.max(1, Math.floor(params.maxSpawnDepth))
      : DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH;
  if (depth <= 0) {
    return "main";
  }
  return depth < maxSpawnDepth ? "orchestrator" : "leaf";
}

export function resolveSubagentControlScopeForRole(role: SubagentSessionRole): SubagentControlScope {
  return role === "leaf" ? "none" : "children";
}

export function resolveSubagentCapabilities(params: { depth: number; maxSpawnDepth?: number }) {
  const role = resolveSubagentRoleForDepth(params);
  const controlScope = resolveSubagentControlScopeForRole(role);
  return {
    depth: Math.max(0, Math.floor(params.depth)),
    role,
    controlScope,
    canSpawn: role === "main" || role === "orchestrator",
    canControlChildren: controlScope === "children",
  };
}

/**
 * What a stored session may do with sessions of its own. Depth bounds spawning
 * alone: a session started as a manager controls the sessions it started at any
 * depth, and at the maximum depth it still cannot spawn.
 */
export function resolveStoredSubagentCapabilities(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: PlayerOneConfig;
    store?: Record<string, SessionCapabilityEntry>;
  },
) {
  const normalizedSessionKey = normalizeSessionKey(sessionKey);
  const maxSpawnDepth = opts?.cfg?.agents?.defaults?.subagents?.maxSpawnDepth ?? DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH;
  const depth = getSubagentDepthFromSessionStore(normalizedSessionKey, {
    cfg: opts?.cfg,
    store: opts?.store,
  });
  if (!normalizedSessionKey || !isSubagentSessionKey(normalizedSessionKey)) {
    return resolveSubagentCapabilities({ depth, maxSpawnDepth });
  }
  const entry = resolveSessionCapabilityEntry({
    sessionKey: normalizedSessionKey,
    cfg: opts?.cfg,
    store: opts?.store,
  });
  const storedRole = normalizeSubagentRole(entry?.subagentRole);
  const storedControlScope = normalizeSubagentControlScope(entry?.subagentControlScope);
  const fallback = resolveSubagentCapabilities({ depth, maxSpawnDepth });
  const role = storedRole ?? fallback.role;
  const leads = typeof entry?.role === "string" && isManagerRole(entry.role);
  const controlScope = leads ? "children" : (storedControlScope ?? resolveSubagentControlScopeForRole(role));
  return {
    depth,
    role,
    controlScope,
    canSpawn: role === "main" || role === "orchestrator",
    canControlChildren: controlScope === "children",
  };
}
