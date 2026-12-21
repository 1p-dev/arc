/**
 * Remembers the latest AI snapshot's structural element identities per
 * `(nodeId, targetId)` on a person's own browser so a by-ref act refused with a
 * pre-action re-attach `SIDEKICK_STALE_ELEMENT` (for example after inspecting
 * other tabs and returning to the target tab) can take one fresh snapshot,
 * verify the page URL and a single unique element identity match, and retry
 * once safely.
 *
 * Fail-closed rules:
 * - Only structural fields from `buildLocateCandidates` (`role`, `label`,
 *   `near`, `section`, `after`) are stored; field values are stripped by
 *   `buildLocateCandidates` and never kept here.
 * - Remapping requires the exact same `url` and exactly one candidate matching
 *   every structural identity field (`role`, `label`, `section`, `after`,
 *   `near`). Zero matches or multiple identical matches return `null`.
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
  readonly url: string;
  readonly byRef: ReadonlyMap<string, RememberedRefIdentity>;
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

const keyFor = (nodeId: string, targetId: string): string => `${nodeId}\u0000${targetId}`;

const toIdentity = (candidate: LocateCandidate): RememberedRefIdentity => ({
  role: candidate.role,
  label: candidate.label,
  near: candidate.near,
  section: candidate.section,
  after: candidate.after,
});

const sameIdentity = (candidate: LocateCandidate, identity: RememberedRefIdentity): boolean =>
  candidate.role === identity.role &&
  candidate.label === identity.label &&
  candidate.section === identity.section &&
  candidate.after === identity.after &&
  candidate.near === identity.near;

/** Store the latest AI snapshot's structural identities for `(nodeId, targetId)`. */
export function rememberTabSnapshot(params: { nodeId: string; targetId: string; url: string; snapshot: string }): void {
  const nodeId = params.nodeId.trim();
  const targetId = params.targetId.trim();
  const url = params.url.trim();
  if (!nodeId || !targetId || !url || !params.snapshot) {
    return;
  }
  const byRef = new Map<string, RememberedRefIdentity>();
  for (const candidate of buildLocateCandidates(params.snapshot)) {
    byRef.set(candidate.ref, toIdentity(candidate));
  }
  const { byKey } = refMemoryState();
  const key = keyFor(nodeId, targetId);
  byKey.delete(key);
  byKey.set(key, { url, byRef });
  if (byKey.size > MAX_REMEMBERED_TABS) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) {
      byKey.delete(oldest);
    }
  }
}

/** Retrieve the last remembered snapshot for `(nodeId, targetId)`, if any. */
export function getRememberedTabSnapshot(nodeId: string, targetId: string): RememberedTabSnapshot | undefined {
  const n = nodeId.trim();
  const t = targetId.trim();
  if (!n || !t) {
    return undefined;
  }
  return refMemoryState().byKey.get(keyFor(n, t));
}

/** Drop all remembered tab snapshots for `nodeId` (for example on `stop`). */
export function clearRememberedTabSnapshots(nodeId: string): void {
  const prefix = `${nodeId.trim()}\u0000`;
  const { byKey } = refMemoryState();
  for (const key of byKey.keys()) {
    if (key.startsWith(prefix)) {
      byKey.delete(key);
    }
  }
}

export function resetRememberedTabSnapshotsForTests(): void {
  refMemoryState().byKey.clear();
}

/**
 * Resolve one stale ref against a fresh snapshot of the same page.
 * Returns the fresh ref only when the URL is unchanged and exactly one
 * candidate in the fresh snapshot has the exact remembered structural identity.
 */
export function resolveRemappedRef(params: {
  remembered: RememberedTabSnapshot | undefined;
  freshUrl: string;
  freshCandidates: readonly LocateCandidate[];
  ref: string;
}): string | null {
  const { remembered, freshUrl, freshCandidates, ref } = params;
  if (!remembered || !freshUrl.trim() || remembered.url !== freshUrl.trim()) {
    return null;
  }
  const identity = remembered.byRef.get(ref.trim());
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
 * Returns `null` (fail closed) if the request has no refs, the URL changed, or
 * any ref cannot be matched to a single unique element in the fresh snapshot.
 */
export function remapActRequestRefs(params: {
  body: unknown;
  remembered: RememberedTabSnapshot | undefined;
  freshUrl: string;
  freshSnapshot: string;
}): Record<string, unknown> | null {
  const record = asRecord(params.body);
  if (!record || !params.remembered || !params.freshUrl.trim() || params.remembered.url !== params.freshUrl.trim()) {
    return null;
  }
  const freshCandidates = buildLocateCandidates(params.freshSnapshot);
  const outcome = remapActBody(record, (ref) =>
    resolveRemappedRef({
      remembered: params.remembered,
      freshUrl: params.freshUrl,
      freshCandidates,
      ref,
    }),
  );
  if (!outcome || outcome.count === 0) {
    return null;
  }
  return outcome.remapped;
}
