import type { SessionEntry } from "../../config/sessions/types.js";
import { isSessionHalted } from "../../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { isChatGenerationTrashed } from "../../trash/store.js";

/**
 * Resolve and validate `pairWith` on `teammate(action="start")` (T-7425d2168ca9).
 *
 * Fail closed before creating the started session: the partner must exist, not be
 * the caller itself, not be halted or trashed, and sit below the caller in its
 * tree (`isSessionAncestor`). That ensures a lead can grant paired-peer standing
 * only between workers it already owns.
 */

export type ResolvedPairTarget = {
  sessionKey: string;
  label?: string;
};

export type PairWithResult = { ok: true; pair?: ResolvedPairTarget } | { ok: false; status: string; error: string };

export type ResolvePairWithDeps = {
  resolveNamed?: (
    callerKey: string,
    named: string,
  ) => { ok: true; key: string } | { ok: false; status: string; error: string };
  readEntry?: (sessionKey: string) => { canonicalKey: string; entry: SessionEntry | undefined };
  isAncestor?: (ancestorKey: string, sessionKey: string) => boolean;
  isHalted?: (sessionKey: string) => boolean;
  isTrashed?: (sessionKey: string, sessionId: string) => boolean;
};

function resolveNamedInBranch(
  callerKey: string,
  named: string,
): { ok: true; key: string } | { ok: false; status: string; error: string } {
  const keyShaped = named.includes(":");
  if (keyShaped) {
    const row = loadSessionEntry(named);
    if (row.entry) {
      return { ok: true, key: row.canonicalKey };
    }
  }
  const matches: string[] = loadSessionEntry(callerKey).entry?.label?.trim() === named ? [callerKey] : [];
  for (const page of listEverySessionBelow({ sessionKey: callerKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    matches.push(...page.filter((node) => node.label === named).map((node) => node.key));
  }
  if (matches.length === 1) {
    return { ok: true, key: matches[0] };
  }
  if (matches.length === 0 && keyShaped) {
    return { ok: true, key: named };
  }
  return matches.length === 0
    ? { ok: false, status: "unknown_session", error: `No session labelled "${named}" is below you.` }
    : {
        ok: false,
        status: "ambiguous_label",
        error: `More than one session below you is labelled "${named}" (${matches.join(", ")}); name it by sessionKey.`,
      };
}

const DEFAULT_DEPS: Required<ResolvePairWithDeps> = {
  resolveNamed: resolveNamedInBranch,
  readEntry: (sessionKey) => {
    const loaded = loadSessionEntry(sessionKey);
    return { canonicalKey: loaded.canonicalKey, entry: loaded.entry };
  },
  isAncestor: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
  isHalted: isSessionHalted,
  isTrashed: isChatGenerationTrashed,
};

function sameKey(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function resolvePairWithTarget(
  params: { raw: unknown; starterKey: string },
  overrides?: ResolvePairWithDeps,
): PairWithResult {
  if (params.raw === undefined || params.raw === null) {
    return { ok: true, pair: undefined };
  }
  if (typeof params.raw !== "string" || !params.raw.trim()) {
    return {
      ok: false,
      status: "error",
      error: "pairWith must be a non-empty sessionKey or label of a worker below you. Nothing was started.",
    };
  }
  const starterKey = params.starterKey.trim();
  if (!starterKey) {
    return {
      ok: false,
      status: "forbidden",
      error: "pairWith requires a caller session key. Nothing was started.",
    };
  }
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const named = deps.resolveNamed(starterKey, params.raw.trim());
  if (!named.ok) {
    return { ok: false, status: named.status, error: `${named.error} Nothing was started.` };
  }
  const loaded = deps.readEntry(named.key);
  if (!loaded.entry) {
    return {
      ok: false,
      status: "error",
      error: `pairWith target ${JSON.stringify(params.raw.trim())} was not found. Nothing was started.`,
    };
  }
  const partnerKey = loaded.canonicalKey.trim();
  if (sameKey(partnerKey, starterKey)) {
    return {
      ok: false,
      status: "error",
      error: "pairWith cannot target the starting session itself. Nothing was started.",
    };
  }
  if (!deps.isAncestor(starterKey, partnerKey)) {
    return {
      ok: false,
      status: "forbidden",
      error: "pairWith must name an existing worker session below you in your tree. Nothing was started.",
    };
  }
  if (deps.isHalted(partnerKey)) {
    return {
      ok: false,
      status: "error",
      error: "pairWith target is halted; resume it or pick an active worker. Nothing was started.",
    };
  }
  const sessionId = loaded.entry.sessionId?.trim();
  if (sessionId && deps.isTrashed(partnerKey, sessionId)) {
    return {
      ok: false,
      status: "error",
      error: "pairWith target has been closed/trashed. Nothing was started.",
    };
  }
  const label = cleanTagLabel(loaded.entry.label) || undefined;
  return { ok: true, pair: { sessionKey: partnerKey, ...(label ? { label } : {}) } };
}
