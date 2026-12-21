import { isAgentJailed } from "../agents/policy/local-resource-principal.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  findSessionEntriesByLabel,
  findSessionEntriesBySessionId,
  type SessionEntry,
  SessionStore,
  updateSessionStoreKeys,
} from "../config/sessions.js";
import { parseSessionLabel } from "../sessions/session-label.js";
import { ErrorCodes, type ErrorShape, errorShape, type SessionsResolveParams } from "./protocol/index.js";
import {
  findSessionEntriesByCanonicalKey,
  listSessionsFromStore,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
  resolveGatewaySessionStoreTargets,
} from "./session-utils.js";
import { canonicalizeSessionKeyForAgent } from "./session-utils.lookup.js";

export type SessionsResolveResult = { ok: true; key: string } | { ok: false; error: ErrorShape };

type SessionsResolveStore = Parameters<typeof listSessionsFromStore>[0]["store"];

/**
 * The candidate map a resolve arm hands to `listSessionsFromStore`, built from
 * indexed point queries instead of the combined whole-store read (#727).
 *
 * The listing itself is left exactly as it was: it is already cheap over a
 * handful of rows, and it owns the "multiple matches" error both arms depend on.
 * What changes is how the handful is found. The same canonicalisation and
 * newest-wins merge that `loadCombinedSessionStoreForGateway` applied to the
 * whole store is replayed here over just the matching rows.
 */
function buildCandidateStore(
  matches: ReadonlyArray<{
    agentId: string;
    sessionKey: string;
    entry: SessionEntry;
  }>,
): SessionsResolveStore {
  const candidates: Record<string, SessionEntry> = {};
  for (const match of matches) {
    const canonicalKey = canonicalizeSessionKeyForAgent(match.agentId, match.sessionKey);
    const existing = candidates[canonicalKey];
    // Newest wins, exactly as `mergeSessionEntryIntoCombined` decides it when two
    // agents' namespaces produce the same canonical key.
    if (!existing || (existing.updatedAt ?? 0) <= (match.entry.updatedAt ?? 0)) {
      candidates[canonicalKey] = match.entry;
    }
  }
  return candidates;
}

/** The store path a resolve response reports, matching the combined read's. */
function resolveReportedStorePath(cfg: PlayerOneConfig, targets: ReadonlyArray<{ storePath: string }>): string {
  const storeConfig = cfg.session?.store;
  if (typeof storeConfig === "string" && storeConfig.trim() && !storeConfig.includes("{agentId}")) {
    return targets[0]?.storePath ?? storeConfig.trim();
  }
  return typeof storeConfig === "string" && storeConfig.trim() ? storeConfig.trim() : "(multiple)";
}

/** What a session key looks like, for a refusal that has to say so. */
const SESSION_KEY_SHAPE = "A session key reads agent:<agentId>:<name>, for example agent:main:main";

/**
 * The refusal for a link passed where a session key belongs, or null when the
 * key is not link-shaped. A key never has a scheme and never starts with `/`,
 * so the shape alone decides. A chat link (`/chat/agent/<agentId>/<rest>`) is
 * the session key with its colons written as path separators, so the refusal
 * can name the key it points at (v0.3.280 shakedown: a chat URL was answered
 * "No session found", which told the caller nothing about what to pass).
 */
function linkPassedAsSessionKey(key: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(key) && !key.startsWith("/")) {
    return null;
  }
  let segments: string[] = [];
  try {
    segments = new URL(key, "http://link.invalid").pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    segments = [];
  }
  if (segments[0] === "chat" && segments[1] === "agent" && segments.length >= 4) {
    const pointsAt = `agent:${segments.slice(2).join(":")}`;
    return `"${key}" is a chat link, not a session key. The session key it points at is ${pointsAt}; pass that. ${SESSION_KEY_SHAPE}.`;
  }
  return `"${key}" is a link, not a session key. ${SESSION_KEY_SHAPE}; a chat's sessionId goes in sessionId instead.`;
}

export async function resolveSessionKeyFromResolveParams(params: {
  cfg: PlayerOneConfig;
  p: SessionsResolveParams;
}): Promise<SessionsResolveResult> {
  const { cfg, p } = params;

  const key = typeof p.key === "string" ? p.key.trim() : "";
  const hasKey = key.length > 0;
  const sessionId = typeof p.sessionId === "string" ? p.sessionId.trim() : "";
  const hasSessionId = sessionId.length > 0;
  const hasLabel = typeof p.label === "string" && p.label.trim().length > 0;
  const selectionCount = [hasKey, hasSessionId, hasLabel].filter(Boolean).length;
  if (selectionCount > 1) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "Provide either key, sessionId, or label (not multiple)"),
    };
  }
  if (selectionCount === 0) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, "Either key, sessionId, or label is required"),
    };
  }

  if (hasKey) {
    const linkRefusal = linkPassedAsSessionKey(key);
    if (linkRefusal) {
      return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, linkRefusal) };
    }
    const target = resolveGatewaySessionStoreTarget({ cfg, key });
    if (SessionStore.get(target.storePath, target.canonicalKey)) {
      return { ok: true, key: target.canonicalKey };
    }
    const legacyKey = target.storeKeys.find((candidate) => SessionStore.get(target.storePath, candidate));
    if (!legacyKey) {
      return {
        ok: false,
        error: errorShape(ErrorCodes.INVALID_REQUEST, `No session found: ${key}`),
      };
    }
    // Bounded, not whole-map (#735). A legacy-key migration: it copies the
    // surviving entry onto the canonical key and prunes the other spellings, so
    // it stays a multi-key write and only those spellings are read.
    await updateSessionStoreKeys({
      storePath: target.storePath,
      caller: "gateway:sessions-resolve",
      sessionKeys: [...target.storeKeys, legacyKey],
      mutate: (s) => {
        const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
          cfg,
          key,
          store: s,
        });
        if (!s[primaryKey] && s[legacyKey]) {
          s[primaryKey] = s[legacyKey];
        }
      },
    });
    return { ok: true, key: target.canonicalKey };
  }

  if (hasSessionId) {
    // A link can never be a sessionId or a stored key, and the agent session
    // tools land here with one: they try a value that does not look like a key
    // as a key first, drop that arm's link refusal, then retry it as a
    // sessionId. Answering "No session found" here lost the one sentence that
    // says what to pass (2026-10-16 shakedown on mai, a `/chat/...` link).
    const linkRefusal = linkPassedAsSessionKey(sessionId);
    if (linkRefusal) {
      return { ok: false, error: errorShape(ErrorCodes.INVALID_REQUEST, linkRefusal) };
    }
    // Indexed, not scanned (#727). The pre-filter this replaces already knew the
    // answer was the exact-equality subset -- it just had to read and JSON-parse
    // every row of the store to find it (12.7s for ~4.5k sessions on a live
    // instance before the pre-filter existed; ~600ms of parse at 7,000 sessions
    // after it). The v5 `$.sessionId` expression index answers the same question
    // without touching a row that does not match.
    const targets = resolveGatewaySessionStoreTargets(cfg);
    const storePath = resolveReportedStorePath(cfg, targets);
    const candidates = buildCandidateStore([
      ...findSessionEntriesBySessionId(targets, sessionId),
      ...findSessionEntriesByCanonicalKey(targets, sessionId),
    ]);
    const list = listSessionsFromStore({
      cfg,
      storePath,
      store: candidates,
      // Only the key is read below.
      includeTranscriptUsageFallback: false,
      opts: {
        includeGlobal: p.includeGlobal === true,
        includeUnknown: p.includeUnknown === true,
        spawnedBy: p.spawnedBy,
        agentId: p.agentId,
        limit: 8,
      },
    });
    const matches = list.sessions.filter((session) => session.sessionId === sessionId || session.key === sessionId);
    if (matches.length === 0) {
      return {
        ok: false,
        error: errorShape(ErrorCodes.INVALID_REQUEST, `No session found: ${sessionId}`),
      };
    }
    if (matches.length > 1) {
      const keys = matches.map((session) => session.key).join(", ");
      return {
        ok: false,
        error: errorShape(ErrorCodes.INVALID_REQUEST, `Multiple sessions found for sessionId: ${sessionId} (${keys})`),
      };
    }
    return { ok: true, key: matches[0]?.key ?? "" };
  }

  const parsedLabel = parseSessionLabel(p.label);
  if (!parsedLabel.ok) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, parsedLabel.error),
    };
  }

  // Indexed on `$.label` (#727): this arm used to materialise the combined store
  // to find at most two rows. When resolving globally without an explicit agentId
  // or spawnedBy scope, exclude sandboxed/jailed agents so their labels cannot
  // collide with or hijack internal session label resolution.
  const targets = resolveGatewaySessionStoreTargets(cfg);
  const storePath = resolveReportedStorePath(cfg, targets);
  const rawLabelMatches = findSessionEntriesByLabel(targets, parsedLabel.label);
  const hasScopedFilter = Boolean(p.agentId?.trim() || p.spawnedBy?.trim());
  const labelMatches = hasScopedFilter
    ? rawLabelMatches
    : rawLabelMatches.filter((match) => !isAgentJailed(match.agentId));
  const store = buildCandidateStore(labelMatches);
  const list = listSessionsFromStore({
    cfg,
    storePath,
    store,
    includeTranscriptUsageFallback: false,
    opts: {
      includeGlobal: p.includeGlobal === true,
      includeUnknown: p.includeUnknown === true,
      label: parsedLabel.label,
      agentId: p.agentId,
      spawnedBy: p.spawnedBy,
      limit: 2,
    },
  });
  if (list.sessions.length === 0) {
    return {
      ok: false,
      error: errorShape(ErrorCodes.INVALID_REQUEST, `No session found with label: ${parsedLabel.label}`),
    };
  }
  if (list.sessions.length > 1) {
    const keys = list.sessions.map((s) => s.key).join(", ");
    return {
      ok: false,
      error: errorShape(
        ErrorCodes.INVALID_REQUEST,
        `Multiple sessions found with label: ${parsedLabel.label} (${keys})`,
      ),
    };
  }

  return { ok: true, key: list.sessions[0]?.key ?? "" };
}
