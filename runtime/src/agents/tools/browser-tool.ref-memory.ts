/**
 * Remembers the latest agent-visible AI snapshot's structural element identities
 * per `(sessionKey, nodeId, targetId)` on a person's own browser so a by-ref act
 * refused with a pre-action re-attach `SIDEKICK_STALE_ELEMENT` (for example
 * after inspecting other tabs and returning to the target tab) can take one
 * fresh snapshot, verify the page URL and a single unique element identity
 * match, and retry once safely.
 *
 * Fail-closed rules:
 * - Scoped per chat (`sessionKey`) as well as `(nodeId, targetId)` so another
 *   chat's snapshot on the same browser never overwrites this chat's refs.
 *   Calls without a non-empty `sessionKey` are never remembered or remapped.
 * - Only the latest snapshot this chat took of that tab may be remapped, and
 *   only when it was a full, agent-visible AI snapshot. Any other `GET /snapshot`
 *   for that `(sessionKey, nodeId, targetId)` (hidden `locate`/`expect`/`read`/
 *   `cover`/`goal` looks, scoped or limited snapshots, non-AI snapshots, or
 *   CDP-relay snapshots) supersedes the active remembered entry via
 *   `forgetTabSnapshot` so an act carrying refs from that unremembered snapshot
 *   never remaps through an older snapshot.
 * - Only structural fields from `buildLocateCandidates` (`role`, `label`,
 *   `near`, `section`, `after`) are stored; field values are stripped by
 *   `buildLocateCandidates` and never kept here.
 * - Any ref whose identity conflicts with an earlier remembered snapshot on the
 *   same URL for this chat+tab is poisoned and never remaps until the URL
 *   changes (poisoning survives `forgetTabSnapshot` on the same URL).
 * - Remapping requires non-truncated remembered and fresh snapshots, the exact
 *   same `url`, uniqueness of the structural identity in BOTH the remembered
 *   snapshot (so deleting one of two identical twins never remaps onto the
 *   survivor) AND the fresh snapshot. Zero matches or multiple identical
 *   matches return `null`.
 * - For multi-ref acts (`drag`, `fill`, `batch`), every ref must remap cleanly
 *   or the whole request returns `null`.
 */

import { buildLocateCandidates, type LocateCandidate } from "../../browser/locate/candidates.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export type RememberedRefIdentity = {
  readonly role: string;
  readonly label: string;
  readonly near: string;
  readonly section: string;
  readonly after: string;
};

export type RememberedTabSnapshot = {
  readonly sessionKey: string;
  readonly nodeId: string;
  readonly targetId: string;
  readonly url: string;
  readonly truncated: boolean;
  /** True once a newer unremembered snapshot superseded this tab's active refs. */
  readonly superseded: boolean;
  readonly byRef: ReadonlyMap<string, RememberedRefIdentity>;
  /** Refs whose identity appeared more than once in this snapshot. */
  readonly ambiguousRefs: ReadonlySet<string>;
  /** First identity seen per ref since `url` last changed for this chat+tab. */
  readonly seenByRef: ReadonlyMap<string, RememberedRefIdentity>;
  /** Refs that pointed to conflicting identities across snapshots on this URL. */
  readonly poisonedRefs: ReadonlySet<string>;
};

const MAX_REMEMBERED_TABS = 64;
const REMEMBERED_TABS_KEY = Symbol.for("player-one.browser-tool.ref-memory");

type RefMemoryState = {
  byKey: Map<string, RememberedTabSnapshot>;
};

function refMemoryState(): RefMemoryState {
  return resolveGlobalSingleton(REMEMBERED_TABS_KEY, () => ({
    byKey: new Map<string, RememberedTabSnapshot>(),
  }));
}

const normalizeSessionKey = (sessionKey: string | undefined): string => sessionKey?.trim() ?? "";

const keyFor = (sessionKey: string, nodeId: string, targetId: string): string =>
  `${sessionKey}\u0000${nodeId}\u0000${targetId}`;

const toIdentity = (candidate: LocateCandidate): RememberedRefIdentity => ({
  role: candidate.role,
  label: candidate.label,
  near: candidate.near,
  section: candidate.section,
  after: candidate.after,
});

const identityKey = (identity: RememberedRefIdentity): string =>
  `${identity.role}\u0000${identity.label}\u0000${identity.section}\u0000${identity.after}\u0000${identity.near}`;

const identitiesEqual = (a: RememberedRefIdentity, b: RememberedRefIdentity): boolean =>
  a.role === b.role && a.label === b.label && a.section === b.section && a.after === b.after && a.near === b.near;

const sameIdentity = (candidate: LocateCandidate, identity: RememberedRefIdentity): boolean =>
  candidate.role === identity.role &&
  candidate.label === identity.label &&
  candidate.section === identity.section &&
  candidate.after === identity.after &&
  candidate.near === identity.near;

/** Store an agent-visible AI snapshot's structural identities for `(sessionKey, nodeId, targetId)`. */
export function rememberTabSnapshot(params: {
  sessionKey?: string;
  nodeId: string;
  targetId: string;
  url: string;
  snapshot: string;
  truncated?: boolean;
}): void {
  const sessionKey = normalizeSessionKey(params.sessionKey);
  const nodeId = params.nodeId.trim();
  const targetId = params.targetId.trim();
  const url = params.url.trim();
  if (!sessionKey || !nodeId || !targetId || !url || !params.snapshot) {
    return;
  }
  const candidates = buildLocateCandidates(params.snapshot);
  const byRef = new Map<string, RememberedRefIdentity>();
  const identityCounts = new Map<string, number>();
  for (const candidate of candidates) {
    const identity = toIdentity(candidate);
    byRef.set(candidate.ref, identity);
    const idKey = identityKey(identity);
    identityCounts.set(idKey, (identityCounts.get(idKey) ?? 0) + 1);
  }
  const ambiguousRefs = new Set<string>();
  for (const [ref, identity] of byRef) {
    if ((identityCounts.get(identityKey(identity)) ?? 0) > 1) {
      ambiguousRefs.add(ref);
    }
  }

  const { byKey } = refMemoryState();
  const key = keyFor(sessionKey, nodeId, targetId);
  const existing = byKey.get(key);
  const sameUrl = existing !== undefined && existing.url === url;
  const seenByRef = sameUrl ? new Map(existing.seenByRef) : new Map<string, RememberedRefIdentity>();
  const poisonedRefs = sameUrl ? new Set(existing.poisonedRefs) : new Set<string>();
  for (const [ref, identity] of byRef) {
    const prior = seenByRef.get(ref);
    if (!prior) {
      seenByRef.set(ref, identity);
    } else if (!identitiesEqual(prior, identity)) {
      poisonedRefs.add(ref);
    }
  }

  byKey.delete(key);
  byKey.set(key, {
    sessionKey,
    nodeId,
    targetId,
    url,
    truncated: params.truncated === true,
    superseded: false,
    byRef,
    ambiguousRefs,
    seenByRef,
    poisonedRefs,
  });
  if (byKey.size > MAX_REMEMBERED_TABS) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) {
      byKey.delete(oldest);
    }
  }
}

/**
 * Supersede the active remembered snapshot for `(sessionKey, nodeId, targetId)`
 * (or every tab for `(sessionKey, nodeId)` when `targetId` is omitted) after an
 * unremembered snapshot (hidden locate/expect/read/cover/goal, scoped/limited,
 * non-AI, or CDP-relay) was taken. Preserves `seenByRef` and `poisonedRefs` on
 * the current URL so ref-conflict poisoning still applies if this chat takes
 * another full snapshot of the same URL later.
 */
export function forgetTabSnapshot(params: { sessionKey?: string; nodeId: string; targetId?: string }): void {
  const sessionKey = normalizeSessionKey(params.sessionKey);
  const nodeId = params.nodeId.trim();
  const targetId = params.targetId?.trim() ?? "";
  if (!sessionKey || !nodeId) {
    return;
  }
  const { byKey } = refMemoryState();
  const supersede = (key: string, entry: RememberedTabSnapshot) => {
    byKey.set(key, {
      ...entry,
      superseded: true,
      byRef: new Map<string, RememberedRefIdentity>(),
      ambiguousRefs: new Set<string>(),
    });
  };
  if (targetId) {
    const key = keyFor(sessionKey, nodeId, targetId);
    const existing = byKey.get(key);
    if (existing && !existing.superseded) {
      supersede(key, existing);
    }
    return;
  }
  for (const [key, entry] of byKey) {
    if (entry.sessionKey === sessionKey && entry.nodeId === nodeId && !entry.superseded) {
      supersede(key, entry);
    }
  }
}

/** Retrieve the active remembered snapshot for `(sessionKey, nodeId, targetId)`, if any. */
export function getRememberedTabSnapshot(params: {
  sessionKey?: string;
  nodeId: string;
  targetId: string;
}): RememberedTabSnapshot | undefined {
  const sessionKey = normalizeSessionKey(params.sessionKey);
  const n = params.nodeId.trim();
  const t = params.targetId.trim();
  if (!sessionKey || !n || !t) {
    return undefined;
  }
  const entry = refMemoryState().byKey.get(keyFor(sessionKey, n, t));
  return entry && !entry.superseded ? entry : undefined;
}

/** Drop all remembered tab snapshots for `nodeId` across all chats (for example on `stop`). */
export function clearRememberedTabSnapshots(nodeId: string): void {
  const normalized = nodeId.trim();
  const { byKey } = refMemoryState();
  for (const [key, entry] of byKey) {
    if (entry.nodeId === normalized) {
      byKey.delete(key);
    }
  }
}

export function resetRememberedTabSnapshotsForTests(): void {
  refMemoryState().byKey.clear();
}

/**
 * Resolve one stale ref against a fresh snapshot of the same page.
 * Returns the fresh ref only when the remembered snapshot is active (not
 * superseded), neither snapshot was truncated, the URL is unchanged, the ref
 * was never poisoned on this URL, and its structural identity is unique in BOTH
 * the remembered snapshot and the fresh snapshot.
 */
export function resolveRemappedRef(params: {
  remembered: RememberedTabSnapshot | undefined;
  freshUrl: string;
  freshCandidates: readonly LocateCandidate[];
  freshTruncated?: boolean;
  ref: string;
}): string | null {
  const { remembered, freshUrl, freshCandidates, freshTruncated, ref } = params;
  if (!remembered || remembered.superseded || remembered.truncated || freshTruncated === true || !freshUrl.trim()) {
    return null;
  }
  if (remembered.url !== freshUrl.trim()) {
    return null;
  }
  const trimmedRef = ref.trim();
  if (remembered.poisonedRefs.has(trimmedRef) || remembered.ambiguousRefs.has(trimmedRef)) {
    return null;
  }
  const identity = remembered.byRef.get(trimmedRef);
  if (!identity) {
    return null;
  }
  const matches = freshCandidates.filter((candidate) => sameIdentity(candidate, identity));
  return matches.length === 1 ? matches[0].ref : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function remapActBody(
  body: Record<string, unknown>,
  remap: (ref: string) => string | null,
): { remapped: Record<string, unknown>; count: number } | null {
  const next: Record<string, unknown> = { ...body };
  let count = 0;

  for (const key of ["ref", "startRef", "endRef"] as const) {
    const raw = next[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const fresh = remap(raw);
      if (!fresh) {
        return null;
      }
      next[key] = fresh;
      count += 1;
    }
  }

  if (next.kind === "fill" && Array.isArray(next.fields)) {
    const fields: unknown[] = [];
    for (const entry of next.fields) {
      const record = asRecord(entry);
      if (record && typeof record.ref === "string" && record.ref.trim().length > 0) {
        const fresh = remap(record.ref);
        if (!fresh) {
          return null;
        }
        fields.push({ ...record, ref: fresh });
        count += 1;
      } else {
        fields.push(entry);
      }
    }
    next.fields = fields;
  }

  if (next.kind === "batch" && Array.isArray(next.actions)) {
    const actions: unknown[] = [];
    for (const entry of next.actions) {
      const record = asRecord(entry);
      if (!record) {
        actions.push(entry);
        continue;
      }
      const sub = remapActBody(record, remap);
      if (!sub) {
        return null;
      }
      actions.push(sub.remapped);
      count += sub.count;
    }
    next.actions = actions;
  }

  return { remapped: next, count };
}

/**
 * Remap every snapshot ref in an `/act` request body against a fresh snapshot.
 * Returns `null` (fail closed) if either snapshot is truncated, the request has
 * no refs, the URL changed, any ref was poisoned or ambiguous in the remembered
 * snapshot, or any ref cannot be matched to a single unique element in the
 * fresh snapshot.
 */
export function remapActRequestRefs(params: {
  body: unknown;
  remembered: RememberedTabSnapshot | undefined;
  freshUrl: string;
  freshSnapshot: string;
  freshTruncated?: boolean;
}): Record<string, unknown> | null {
  const record = asRecord(params.body);
  if (
    !record ||
    !params.remembered ||
    params.remembered.superseded ||
    params.remembered.truncated ||
    params.freshTruncated === true ||
    !params.freshUrl.trim() ||
    params.remembered.url !== params.freshUrl.trim()
  ) {
    return null;
  }
  const freshCandidates = buildLocateCandidates(params.freshSnapshot);
  const outcome = remapActBody(record, (ref) =>
    resolveRemappedRef({
      remembered: params.remembered,
      freshUrl: params.freshUrl,
      freshCandidates,
      freshTruncated: params.freshTruncated,
      ref,
    }),
  );
  if (!outcome || outcome.count === 0) {
    return null;
  }
  return outcome.remapped;
}
