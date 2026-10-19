import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentMainSessionKey, resolveMainSessionKey } from "../../config/sessions/main-session.js";
import { callGateway } from "../../gateway/call.js";
import { SESSIONS_LIST_MAX_LIMIT } from "../../gateway/sessions-list-paging.js";
import { isAcpSessionKey, normalizeMainKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { looksLikeSessionId } from "../../sessions/session-id.js";

type GatewayCaller = typeof callGateway;

const defaultSessionsResolutionDeps = {
  callGateway,
};

let sessionsResolutionDeps: {
  callGateway: GatewayCaller;
} = defaultSessionsResolutionDeps;

function normalizeKey(value?: string) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveMainSessionAlias(cfg: PlayerOneConfig) {
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const scope = cfg.session?.scope ?? "per-sender";
  const alias = scope === "global" ? "global" : mainKey;
  return { mainKey, alias, scope };
}

/**
 * Canonical session key the "main" alias should target for a given requester.
 *
 * The bare alias (`cfg.session.mainKey`, usually "main") is ambiguous: the
 * store canonicalizes it to the DEFAULT agent's main session, and the
 * visibility guard derives the hardcoded agent id "main" from it. For a
 * requester on any other agent that meant "main" was treated as cross-agent
 * against a phantom id and, when permitted, fetched the wrong agent's main.
 * Resolving requester-relative fixes both: "main" means the requester's own
 * agent's main conversation (or "global" when session scope is global).
 */
export function resolveMainAliasTargetKey(params: { cfg: PlayerOneConfig; requesterInternalKey?: string }): string {
  if ((params.cfg.session?.scope ?? "per-sender") === "global") {
    return "global";
  }
  const parsed = parseAgentSessionKey(params.requesterInternalKey ?? "");
  if (parsed?.agentId) {
    return resolveAgentMainSessionKey({ cfg: params.cfg, agentId: parsed.agentId });
  }
  return resolveMainSessionKey(params.cfg);
}

export function resolveDisplaySessionKey(params: {
  key: string;
  alias: string;
  mainKey: string;
  mainTargetKey?: string;
}) {
  if (params.key === params.alias) {
    return "main";
  }
  if (params.key === params.mainKey) {
    return "main";
  }
  if (params.mainTargetKey && params.key === params.mainTargetKey) {
    return "main";
  }
  return params.key;
}

export function resolveInternalSessionKey(params: {
  key: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  mainTargetKey?: string;
}) {
  if (params.key === "current") {
    return params.requesterInternalKey ?? params.key;
  }
  if (params.key === "main") {
    return params.mainTargetKey ?? params.alias;
  }
  // The configured mainKey/alias spellings (e.g. session.mainKey="work") are
  // the same alias family as "main"; only canonicalize them when the caller
  // opted into requester-relative resolution, so legacy callers keep the old
  // pass-through mapping.
  if (params.mainTargetKey && (params.key === params.mainKey || params.key === params.alias)) {
    return params.mainTargetKey;
  }
  return params.key;
}

/**
 * How many of the requester's most recent spawned sessions the tree check
 * reads by default. Equal to the gateway's page bound, so the default is one
 * `sessions.list` call; a larger `limit` pages by cursor.
 */
const SPAWNED_SESSION_KEYS_DEFAULT_LIMIT = SESSIONS_LIST_MAX_LIMIT;

/**
 * Sessions spawned by the requester, or null when the runtime listing failed.
 * Callers must fail closed on null, but should say "could not verify" rather
 * than presenting a transient runtime error as a visibility-policy denial.
 */
export async function listSpawnedSessionKeys(params: {
  requesterSessionKey: string;
  limit?: number;
}): Promise<Set<string> | null> {
  const limit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.max(1, Math.floor(params.limit))
      : SPAWNED_SESSION_KEYS_DEFAULT_LIMIT;
  const keys = new Set<string>();
  let read = 0;
  let cursor: string | undefined;
  try {
    // The gateway returns at most SESSIONS_LIST_MAX_LIMIT rows a call, so a
    // limit above that follows the cursor rather than silently stopping at one
    // page, which would hide a spawned session from its own requester.
    do {
      const list = await sessionsResolutionDeps.callGateway<{
        sessions: Array<{ key?: unknown }>;
        nextCursor?: unknown;
      }>({
        method: "sessions.list",
        params: {
          includeGlobal: false,
          includeUnknown: false,
          limit: Math.min(SESSIONS_LIST_MAX_LIMIT, limit - read),
          spawnedBy: params.requesterSessionKey,
          cursor,
        },
      });
      const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
      read += sessions.length;
      for (const entry of sessions) {
        const key = typeof entry?.key === "string" ? entry.key.trim() : "";
        if (key) {
          keys.add(key);
        }
      }
      // An empty page ends the walk whatever it claims, so a misbehaving
      // gateway cannot spin this loop.
      cursor =
        sessions.length > 0 && typeof list?.nextCursor === "string" && list.nextCursor ? list.nextCursor : undefined;
    } while (cursor && read < limit);
    return keys;
  } catch {
    return null;
  }
}

export type SpawnedSessionVisibility = "visible" | "hidden" | "unverifiable";

export async function classifyRequesterSpawnedSessionVisibility(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  limit?: number;
}): Promise<SpawnedSessionVisibility> {
  if (params.requesterSessionKey === params.targetSessionKey) {
    return "visible";
  }
  const keys = await listSpawnedSessionKeys({
    requesterSessionKey: params.requesterSessionKey,
    limit: params.limit,
  });
  if (keys === null) {
    return "unverifiable";
  }
  return keys.has(params.targetSessionKey) ? "visible" : "hidden";
}

export async function isRequesterSpawnedSessionVisible(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  limit?: number;
}): Promise<boolean> {
  return (await classifyRequesterSpawnedSessionVisibility(params)) === "visible";
}

export function shouldVerifyRequesterSpawnedSessionVisibility(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  restrictToSpawned: boolean;
  resolvedViaSessionId: boolean;
}): boolean {
  return (
    params.restrictToSpawned && !params.resolvedViaSessionId && params.requesterSessionKey !== params.targetSessionKey
  );
}

export async function classifyResolvedSessionVisibility(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  restrictToSpawned: boolean;
  resolvedViaSessionId: boolean;
  limit?: number;
}): Promise<SpawnedSessionVisibility> {
  if (
    !shouldVerifyRequesterSpawnedSessionVisibility({
      requesterSessionKey: params.requesterSessionKey,
      targetSessionKey: params.targetSessionKey,
      restrictToSpawned: params.restrictToSpawned,
      resolvedViaSessionId: params.resolvedViaSessionId,
    })
  ) {
    return "visible";
  }
  return await classifyRequesterSpawnedSessionVisibility({
    requesterSessionKey: params.requesterSessionKey,
    targetSessionKey: params.targetSessionKey,
    limit: params.limit,
  });
}

export async function isResolvedSessionVisibleToRequester(params: {
  requesterSessionKey: string;
  targetSessionKey: string;
  restrictToSpawned: boolean;
  resolvedViaSessionId: boolean;
  limit?: number;
}): Promise<boolean> {
  return (await classifyResolvedSessionVisibility(params)) === "visible";
}

export { looksLikeSessionId };

export function looksLikeSessionKey(value: string): boolean {
  const raw = value.trim();
  if (!raw) {
    return false;
  }
  // These are canonical key shapes that should never be treated as sessionIds.
  if (raw === "main" || raw === "global" || raw === "unknown" || raw === "current") {
    return true;
  }
  if (isAcpSessionKey(raw)) {
    return true;
  }
  if (raw.startsWith("agent:")) {
    return true;
  }
  if (raw.startsWith("cron:") || raw.startsWith("hook:")) {
    return true;
  }
  if (raw.startsWith("node-") || raw.startsWith("node:")) {
    return true;
  }
  if (raw.includes(":group:") || raw.includes(":channel:")) {
    return true;
  }
  return false;
}

export function shouldResolveSessionIdInput(value: string): boolean {
  // Treat anything that doesn't look like a well-formed key as a sessionId candidate.
  return looksLikeSessionId(value) || !looksLikeSessionKey(value);
}

export type SessionReferenceResolution =
  | {
      ok: true;
      key: string;
      displayKey: string;
      resolvedViaSessionId: boolean;
    }
  | { ok: false; status: "error" | "forbidden"; error: string };

export type VisibleSessionReferenceResolution =
  | {
      ok: true;
      key: string;
      displayKey: string;
    }
  | {
      ok: false;
      status: "forbidden";
      error: string;
      displayKey: string;
    };

async function resolveSessionKeyFromSessionId(params: {
  sessionId: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  mainTargetKey?: string;
}): Promise<SessionReferenceResolution> {
  try {
    // Resolve via runtime so we respect store routing and visibility rules.
    const result = await sessionsResolutionDeps.callGateway<{ key?: string }>({
      method: "sessions.resolve",
      params: {
        sessionId: params.sessionId,
        spawnedBy: params.restrictToSpawned ? params.requesterInternalKey : undefined,
        includeGlobal: !params.restrictToSpawned,
        includeUnknown: !params.restrictToSpawned,
      },
    });
    const key = typeof result?.key === "string" ? result.key.trim() : "";
    if (!key) {
      throw new Error(`Session not found: ${params.sessionId} (use the full sessionKey from sessions_list)`);
    }
    return {
      ok: true,
      key,
      displayKey: resolveDisplaySessionKey({
        key,
        alias: params.alias,
        mainKey: params.mainKey,
        mainTargetKey: params.mainTargetKey,
      }),
      resolvedViaSessionId: true,
    };
  } catch (err) {
    if (params.restrictToSpawned) {
      return {
        ok: false,
        status: "forbidden",
        error: `Session not visible from this sandboxed agent session: ${params.sessionId}`,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "error",
      error: message || `Session not found: ${params.sessionId} (use the full sessionKey from sessions_list)`,
    };
  }
}

async function resolveSessionKeyFromKey(params: {
  key: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  mainTargetKey?: string;
}): Promise<SessionReferenceResolution | null> {
  try {
    // Try key-based resolution first so non-standard keys keep working.
    const result = await sessionsResolutionDeps.callGateway<{ key?: string }>({
      method: "sessions.resolve",
      params: {
        key: params.key,
        spawnedBy: params.restrictToSpawned ? params.requesterInternalKey : undefined,
      },
    });
    const key = typeof result?.key === "string" ? result.key.trim() : "";
    if (!key) {
      return null;
    }
    return {
      ok: true,
      key,
      displayKey: resolveDisplaySessionKey({
        key,
        alias: params.alias,
        mainKey: params.mainKey,
        mainTargetKey: params.mainTargetKey,
      }),
      resolvedViaSessionId: false,
    };
  } catch {
    return null;
  }
}

async function tryResolveSessionKeyFromSessionId(params: {
  sessionId: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  mainTargetKey?: string;
}): Promise<Extract<SessionReferenceResolution, { ok: true }> | null> {
  try {
    const result = await sessionsResolutionDeps.callGateway<{ key?: string }>({
      method: "sessions.resolve",
      params: {
        sessionId: params.sessionId,
        spawnedBy: params.restrictToSpawned ? params.requesterInternalKey : undefined,
        includeGlobal: !params.restrictToSpawned,
        includeUnknown: !params.restrictToSpawned,
      },
    });
    const key = typeof result?.key === "string" ? result.key.trim() : "";
    if (!key) {
      return null;
    }
    return {
      ok: true,
      key,
      displayKey: resolveDisplaySessionKey({
        key,
        alias: params.alias,
        mainKey: params.mainKey,
        mainTargetKey: params.mainTargetKey,
      }),
      resolvedViaSessionId: true,
    };
  } catch {
    return null;
  }
}

export async function resolveSessionReference(params: {
  sessionKey: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  mainTargetKey?: string;
}): Promise<SessionReferenceResolution> {
  const rawInput = params.sessionKey.trim();
  if (rawInput === "current") {
    if (!params.restrictToSpawned) {
      const resolvedByKey = await resolveSessionKeyFromKey({
        key: rawInput,
        alias: params.alias,
        mainKey: params.mainKey,
        requesterInternalKey: params.requesterInternalKey,
        restrictToSpawned: false,
        mainTargetKey: params.mainTargetKey,
      });
      if (resolvedByKey) {
        return resolvedByKey;
      }
    }
    const resolvedBySessionId = await tryResolveSessionKeyFromSessionId({
      sessionId: rawInput,
      alias: params.alias,
      mainKey: params.mainKey,
      requesterInternalKey: params.requesterInternalKey,
      restrictToSpawned: params.restrictToSpawned,
      mainTargetKey: params.mainTargetKey,
    });
    if (resolvedBySessionId) {
      return resolvedBySessionId;
    }
  }
  const raw = rawInput === "current" && params.requesterInternalKey ? params.requesterInternalKey : rawInput;
  // The configured mainKey/alias spellings are the same alias family as
  // "main". When requester-relative resolution is on, resolve them locally --
  // the runtime's sessions.resolve would canonicalize the bare mainKey to the
  // DEFAULT agent's main, reproducing the wrong-agent bug for other agents.
  const isMainAliasFamily =
    raw === "main" || (params.mainTargetKey !== undefined && (raw === params.mainKey || raw === params.alias));
  if (!isMainAliasFamily && shouldResolveSessionIdInput(raw)) {
    // Prefer key resolution to avoid misclassifying custom keys as sessionIds.
    const resolvedByKey = await resolveSessionKeyFromKey({
      key: raw,
      alias: params.alias,
      mainKey: params.mainKey,
      requesterInternalKey: params.requesterInternalKey,
      restrictToSpawned: params.restrictToSpawned,
      mainTargetKey: params.mainTargetKey,
    });
    if (resolvedByKey) {
      return resolvedByKey;
    }
    return await resolveSessionKeyFromSessionId({
      sessionId: raw,
      alias: params.alias,
      mainKey: params.mainKey,
      requesterInternalKey: params.requesterInternalKey,
      restrictToSpawned: params.restrictToSpawned,
      mainTargetKey: params.mainTargetKey,
    });
  }

  const resolvedKey = resolveInternalSessionKey({
    key: raw,
    alias: params.alias,
    mainKey: params.mainKey,
    requesterInternalKey: params.requesterInternalKey,
    mainTargetKey: params.mainTargetKey,
  });
  const displayKey = resolveDisplaySessionKey({
    key: resolvedKey,
    alias: params.alias,
    mainKey: params.mainKey,
    mainTargetKey: params.mainTargetKey,
  });
  return { ok: true, key: resolvedKey, displayKey, resolvedViaSessionId: false };
}

export async function resolveVisibleSessionReference(params: {
  resolvedSession: Extract<SessionReferenceResolution, { ok: true }>;
  requesterSessionKey: string;
  restrictToSpawned: boolean;
  visibilitySessionKey: string;
}): Promise<VisibleSessionReferenceResolution> {
  const resolvedKey = params.resolvedSession.key;
  const displayKey = params.resolvedSession.displayKey;
  const visibility = await classifyResolvedSessionVisibility({
    requesterSessionKey: params.requesterSessionKey,
    targetSessionKey: resolvedKey,
    restrictToSpawned: params.restrictToSpawned,
    resolvedViaSessionId: params.resolvedSession.resolvedViaSessionId,
  });
  // Fail closed either way, but a transient listing failure must not be
  // presented as a policy denial (same principle as the tree guard).
  if (visibility === "unverifiable") {
    return {
      ok: false,
      status: "forbidden",
      error:
        `Session visibility could not be verified from this sandboxed agent session: ` +
        `${params.visibilitySessionKey} (transient gateway error, not a policy change). Retry.`,
      displayKey,
    };
  }
  if (visibility === "hidden") {
    return {
      ok: false,
      status: "forbidden",
      error: `Session not visible from this sandboxed agent session: ${params.visibilitySessionKey}`,
      displayKey,
    };
  }
  return { ok: true, key: resolvedKey, displayKey };
}

export function normalizeOptionalKey(value?: string) {
  return normalizeKey(value);
}

export const __testing = {
  setDepsForTest(overrides?: Partial<{ callGateway: GatewayCaller }>) {
    sessionsResolutionDeps = overrides
      ? {
          ...defaultSessionsResolutionDeps,
          ...overrides,
        }
      : defaultSessionsResolutionDeps;
  },
};
