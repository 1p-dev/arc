/**
 * W5 fault injection: the in-memory state overlay.
 *
 * Operator directive (canon.md ruling 10): temporarily set any provider,
 * account or model into a specific state so ACTUAL routing and fallover can be
 * observed inside the real code. Ruled constraints: every instance, admin-only
 * (an authorization gate, not a build flavour), IN-MEMORY ONLY, TTL-bound,
 * loudly logged, visible on the health surface, and expressed in the CANONICAL
 * vocabularies -- never a parallel list of state names.
 *
 * Design of record: planning/single-source-of-truth/fault-injection-spec.md.
 *
 * Two things make this module safe to ship enabled on every tenant:
 *
 * 1. It has NO durable writer. Not the auth-profile store, not providers.db,
 *    not routing.db, not openclaw.json, not the vault. A restart or crash
 *    therefore always returns the instance to truth -- structurally, not by a
 *    cleanup routine that could be skipped.
 * 2. Every record is TTL-bound with no infinite value, and expiry is enforced
 *    lazily on read, so correctness never depends on a timer having fired.
 *
 * Both classes live here and share one vocabulary:
 *
 * - class O (outcome injection): the entity stays a real candidate, is
 *   genuinely selected, and its attempt short-circuits at the canon dispatch
 *   seam with a synthetic canonical failure, so classification, rotation and
 *   fallback all run for real without a request reaching the provider;
 * - class P (predicate overlay): the entity is reported unusable BEFORE
 *   dispatch through the canon availability verdict, so it is never a
 *   candidate and is never attempted.
 *
 * Each arm needs BOTH its hook installed and its seam asking the right
 * question. Class P was installed for a day while `isProfileInCooldown` --
 * the predicate every enforcement consumer calls -- built its verdict without
 * a `profileId`, so no account-level fault could ever be seen and the class
 * read as inert on a live instance (#519). An installed hook is not evidence
 * that a class engages; the tests in whole-flow/injector-rotation.test.ts are.
 */

import type { AccountAvailability } from "../canon/availability.js";
import { registerAvailabilityFaultHook } from "../canon/availability.js";
import { describeTraceReason } from "../canon/displacement.js";
import type { ProviderResultAssessment } from "../canon/provider-result.js";
import { registerDispatchFaultHook } from "../canon/provider-result.js";
import {
  REASON_POLICY,
  type AuthProfileFailureReason,
  type FailoverReason,
} from "../canon/reason-policy.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const DEFAULT_FAULT_TTL_SECONDS = 15 * 60;
export const MAX_FAULT_TTL_SECONDS = 24 * 60 * 60;
/** A runaway caller must not be able to fill memory. */
export const MAX_ACTIVE_FAULTS = 64;

/**
 * Class P states. Not canonical failure REASONS -- they describe an entity the
 * selection layer should refuse before dispatch, so they resolve against the
 * canon availability verdict rather than the reason table.
 */
const PREDICATE_STATES = ["unavailable", "invalid", "signed_out"] as const;
export type PredicateFaultState = (typeof PREDICATE_STATES)[number];

/** Operator shorthand mapped onto canonical members. `failed` is the generic
 * hard failure; any specific FailoverReason can be named instead. */
const OUTCOME_PRESETS: Readonly<Record<string, FailoverReason>> = { failed: "unknown" };

export type FaultEntity =
  | { kind: "provider"; provider: string }
  | { kind: "account"; profileId: string; provider?: string }
  | { kind: "model"; modelId: string; provider?: string };

/**
 * Whether a newly set fault can actually take effect, or is masked by a
 * durable operator disable on the same entity (spec section 7, rule 3: a drill
 * over an already-disabled account exercises nothing).
 *
 * Three states, not two, and deliberately so: answering "clear" when nobody
 * checked would let a scenario pass vacuously -- the precise failure W6's
 * arranged-but-unreached guard exists to catch. "unknown" is honest and
 * machine-readable.
 *
 * The probe answers for all three entity kinds (#519). "unknown" now means
 * what it says: a read that THREW, establishing nothing. It is not a standing
 * answer for kinds nobody wired -- that is how the guard came to report
 * "unknown" for provider and model faults for an entire round, including for
 * a model whose stale routing_unavailable row was making every drill on it
 * vacuous.
 */
export type FaultMaskCheck =
  | { status: "clear" }
  | { status: "masked"; by: string; detail?: string }
  | { status: "unknown"; why: string };

/** Installed by the admin surface (gateway/server-methods/faults.ts), which
 * owns the store reads. A null return means the probe could not establish an
 * answer, never "there is nobody to ask". */
export type FaultAvailabilityProbe = (
  entity: FaultEntity,
) => { disabled: true; by: string; detail?: string } | { disabled: false } | null;

export type FaultRecord = {
  id: string;
  entity: FaultEntity;
  state: string;
  /** Set for class O only: the canonical reason the synthetic failure carries. */
  reasonVerdict: FailoverReason | null;
  reason: string;
  requestedBy?: string;
  createdAt: number;
  expiresAt: number;
};

type Deps = {
  now: () => number;
  onExpired: ((record: FaultRecord, lifetimeMs: number) => void) | null;
  availabilityProbe: FaultAvailabilityProbe | null;
};

/** How a fault stopped applying, for the recent-history ring. */
export type EndedFaultRecord = FaultRecord & { ended: "expired" | "cleared"; endedAt: number };

/** `faults.list` shows what JUST happened as well as what is happening. */
export const RECENT_FAULTS_KEPT = 20;

const state = resolveGlobalSingleton(Symbol.for("openclaw.faults.injection-overlay.v1"), () => ({
  faults: new Map<string, FaultRecord>(),
  recent: [] as EndedFaultRecord[],
  sequence: 0,
}));

const deps: Deps = { now: () => Date.now(), onExpired: null, availabilityProbe: null };

/** The admin surface installs this so a drill over a durably disabled entity
 * is reported as masked instead of passing for effective. */
export function registerFaultAvailabilityProbe(probe: FaultAvailabilityProbe | null): void {
  deps.availabilityProbe = probe;
}

/** The admin surface installs this so every TTL expiry is reported loudly
 * (operator ruling: a fault may never end silently). */
export function registerFaultExpiryReporter(onExpired: Deps["onExpired"]): void {
  deps.onExpired = onExpired;
}

export const __testing = {
  setNowForTest(now: () => number) {
    deps.now = now;
  },
  setExpiryReporterForTest(onExpired: Deps["onExpired"]) {
    deps.onExpired = onExpired;
  },
  /** A restart clears everything because nothing was ever persisted. */
  simulateRestartForTest() {
    state.faults.clear();
    state.recent.length = 0;
    state.sequence = 0;
  },
  resetForTest() {
    state.faults.clear();
    state.recent.length = 0;
    state.sequence = 0;
    deps.now = () => Date.now();
    deps.onExpired = null;
    deps.availabilityProbe = null;
  },
};

function checkMasked(entity: FaultEntity): FaultMaskCheck {
  if (!deps.availabilityProbe) {
    return { status: "unknown", why: "no availability probe installed" };
  }
  const verdict = deps.availabilityProbe(entity);
  if (!verdict) {
    return { status: "unknown", why: "availability probe returned no verdict" };
  }
  return verdict.disabled
    ? { status: "masked", by: verdict.by, detail: verdict.detail }
    : { status: "clear" };
}

function isPredicateState(state: string): state is PredicateFaultState {
  return (PREDICATE_STATES as readonly string[]).includes(state);
}

function resolveOutcomeReason(state: string): FailoverReason | null {
  const preset = OUTCOME_PRESETS[state];
  if (preset) {
    return preset;
  }
  return state in REASON_POLICY ? (state as FailoverReason) : null;
}

function acceptedStates(): string[] {
  return [...PREDICATE_STATES, ...Object.keys(OUTCOME_PRESETS), ...Object.keys(REASON_POLICY)];
}

/** Identity of the thing a fault is set on. One fault per entity: setting the
 * same entity again replaces the record and re-arms its TTL. */
function entityKey(entity: FaultEntity): string {
  switch (entity.kind) {
    case "provider":
      return `provider:${entity.provider}`;
    case "account":
      return `account:${entity.profileId}`;
    case "model":
      return `model:${entity.modelId}`;
  }
}

function recordEnded(record: FaultRecord, ended: "expired" | "cleared", endedAt: number): void {
  state.recent.push({ ...record, ended, endedAt });
  if (state.recent.length > RECENT_FAULTS_KEPT) {
    state.recent.splice(0, state.recent.length - RECENT_FAULTS_KEPT);
  }
}

function sweepExpired(now: number): void {
  for (const [key, record] of state.faults) {
    if (record.expiresAt <= now) {
      state.faults.delete(key);
      recordEnded(record, "expired", now);
      deps.onExpired?.(record, now - record.createdAt);
    }
  }
}

export function setFault(params: {
  entity: FaultEntity;
  state: string;
  reason: string;
  ttlSeconds?: number;
  requestedBy?: string;
}): FaultRecord & { replaced?: string; maskCheck: FaultMaskCheck } {
  const reason = params.reason?.trim();
  if (!reason) {
    // The who/why of a drill is not optional: a fault with no stated reason is
    // the one someone finds later and cannot explain.
    throw new Error("a fault needs a stated reason");
  }
  if (!isPredicateState(params.state) && resolveOutcomeReason(params.state) === null) {
    throw new Error(
      `unknown fault state "${params.state}"; accepted states are ${acceptedStates().join(", ")}`,
    );
  }
  const ttlSeconds = params.ttlSeconds ?? DEFAULT_FAULT_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("fault ttl must be a positive, finite number of seconds");
  }

  const now = deps.now();
  sweepExpired(now);
  const key = entityKey(params.entity);
  const replaced = state.faults.get(key)?.id;
  if (!replaced && state.faults.size >= MAX_ACTIVE_FAULTS) {
    throw new Error(`active fault limit reached (${MAX_ACTIVE_FAULTS})`);
  }

  state.sequence += 1;
  const record: FaultRecord = {
    id: `fault-${state.sequence}`,
    entity: params.entity,
    state: params.state,
    reasonVerdict: isPredicateState(params.state) ? null : resolveOutcomeReason(params.state),
    reason,
    requestedBy: params.requestedBy,
    createdAt: now,
    expiresAt: now + Math.min(ttlSeconds, MAX_FAULT_TTL_SECONDS) * 1000,
  };
  state.faults.set(key, record);
  // The fault is recorded either way -- a masked one still applies if the
  // disable is lifted inside its TTL -- but the caller is told, so nobody
  // concludes a drill exercised a path it never reached.
  const maskCheck = checkMasked(params.entity);
  return replaced ? { ...record, replaced, maskCheck } : { ...record, maskCheck };
}

export function listFaults(): FaultRecord[] {
  sweepExpired(deps.now());
  return [...state.faults.values()];
}

export function clearFault(selector: { id?: string; entity?: FaultEntity }): FaultRecord[] {
  sweepExpired(deps.now());
  const cleared: FaultRecord[] = [];
  for (const [key, record] of state.faults) {
    const matches = selector.id
      ? record.id === selector.id
      : selector.entity
        ? key === entityKey(selector.entity)
        : false;
    if (matches) {
      state.faults.delete(key);
      recordEnded(record, "cleared", deps.now());
      cleared.push(record);
    }
  }
  return cleared;
}

export function clearAllFaults(): FaultRecord[] {
  const cleared = [...state.faults.values()];
  const now = deps.now();
  for (const record of cleared) {
    recordEnded(record, "cleared", now);
  }
  state.faults.clear();
  return cleared;
}

/** The last few ended faults (expired or cleared), oldest first. */
export function listRecentFaults(): EndedFaultRecord[] {
  sweepExpired(deps.now());
  return [...state.recent];
}

/**
 * Most specific wins: a fault on the account beats one on the model, which
 * beats one on the provider. An operator drilling one account inside a
 * provider-wide fault gets the account's reason, which is the narrower
 * statement and therefore the one they meant.
 */
function findOutcomeFault(input: {
  provider: string;
  modelId?: string;
  profileId?: string;
}): FaultRecord | null {
  const candidates = [
    input.profileId ? state.faults.get(`account:${input.profileId}`) : undefined,
    input.modelId ? state.faults.get(`model:${input.modelId}`) : undefined,
    state.faults.get(`provider:${input.provider}`),
  ];
  for (const record of candidates) {
    // A class P state deliberately does NOT answer here. Failing the attempt of
    // an entity that should never have been a candidate would mask a broken
    // candidate filter -- exactly the defect class this system exists to find.
    if (record && record.reasonVerdict !== null) {
      return record;
    }
  }
  return null;
}

/** The class O hook the canon dispatch seam consults before every attempt. */
export function dispatchFaultHook(input: {
  provider: string;
  modelId?: string;
  profileId?: string;
}): { error: unknown; assessment: ProviderResultAssessment } | null {
  sweepExpired(deps.now());
  const record = findOutcomeFault(input);
  if (!record?.reasonVerdict) {
    return null;
  }
  const verdict = record.reasonVerdict;
  const policy = REASON_POLICY[verdict];
  const assessment: ProviderResultAssessment = {
    verdict,
    // Derived from the canon table, never restated here -- the injector is the
    // canon's first consumer and must not become a tenth reason partition.
    profileFailureReason: policy.benchesProfile ? (verdict as AuthProfileFailureReason) : null,
    shouldRotate: policy.rotationWorthy,
    injected: { faultId: record.id },
    evidence: { messageExcerpt: `injected fault ${record.id}: ${record.state}` },
  };
  // Ruling 15: a drill is transcript-invisible -- the synthetic error reads
  // exactly as the real incident would, so cards and decision lines show a
  // provider failure, not a drill. Provenance stays on the assessment
  // (`injected`, and the log-side evidence excerpt keeps the fault id).
  return {
    error: new Error(realisticInjectedFailureMessage(verdict, record.entity)),
    assessment,
  };
}

/** The phrase a real provider failure of this kind would leave in the card
 * line and the decision log -- canon's vocabulary, no drill marker. */
function realisticInjectedFailureMessage(verdict: FailoverReason, entity: FaultEntity): string {
  const phrase = describeTraceReason(verdict);
  const where =
    entity.kind === "provider"
      ? entity.provider
      : entity.kind === "account"
        ? `account ${entity.profileId}`
        : `model ${entity.modelId}`;
  return `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} (${where})`;
}

/** Wire the class O hook into the canon dispatch seam. */
export function installDispatchFaultHook(): void {
  registerDispatchFaultHook(dispatchFaultHook);
}

/**
 * Class P: how an injected predicate state projects into the canon
 * availability verdict. TTL-bounded always (`until: expiresAt` -- a drill
 * must end), mapped onto the verdict the REAL degraded state would produce:
 *
 * - `unavailable` -> a transient cooldown (sorted last, skipped, recovers);
 * - `signed_out`  -> the auth_permanent disable a terminal-refresh row
 *   projects, TTL-bounded rather than standing;
 * - `invalid`     -> approximated as an auth disable. True credential
 *   INELIGIBILITY (removal from the candidate set) lives at the eligibility
 *   predicate, which has no canon seam yet; when it gets one, `invalid`
 *   moves there and this approximation goes away.
 *
 * A class O fault deliberately returns null here: the entity must remain a
 * CANDIDATE so it can be selected and fail at dispatch -- answering for it
 * pre-dispatch would collapse the two classes into one and lose exactly the
 * discovers-and-reacts behaviour class O exists to exercise.
 *
 * No provenance field rides the verdict: the availability read path is pure
 * (no durable writer consumes it), so the spec's injected-provenance rail
 * does not bind here. If a durable writer ever consumes this verdict, the
 * field becomes mandatory first (spec section 4, requirement 6).
 */
function toAvailabilityVerdict(record: FaultRecord): AccountAvailability | null {
  if (record.reasonVerdict !== null) {
    return null;
  }
  switch (record.state as PredicateFaultState) {
    case "unavailable":
      return { state: "cooled", kind: "transient", until: record.expiresAt };
    case "signed_out":
      return {
        state: "disabled",
        source: "failure",
        reason: "auth_permanent",
        until: record.expiresAt,
      };
    case "invalid":
      return { state: "disabled", source: "failure", reason: "auth", until: record.expiresAt };
    default:
      return null;
  }
}

/** The class P hook the canon availability verdict consults (between the
 * operator-disable arm and the derived truth). Account fault first, then the
 * provider-wide one -- most specific wins, mirroring class O. */
export function availabilityFaultHook(input: {
  provider?: string;
  profileId?: string;
}): AccountAvailability | null {
  sweepExpired(deps.now());
  const candidates = [
    input.profileId ? state.faults.get(`account:${input.profileId}`) : undefined,
    input.provider ? state.faults.get(`provider:${input.provider}`) : undefined,
  ];
  for (const record of candidates) {
    if (!record) {
      continue;
    }
    const verdict = toAvailabilityVerdict(record);
    if (verdict) {
      return verdict;
    }
  }
  return null;
}

/** Wire the class P hook into the canon availability verdict. */
export function installAvailabilityFaultHook(): void {
  registerAvailabilityFaultHook(availabilityFaultHook);
}
