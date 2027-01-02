/**
 * Permission requests (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9): the one way an agent gets more access, for itself or for another
 * agent. Agents never change permissions themselves; they ask, the operator
 * answers on a card in the asking chat, and an approval is applied as one
 * change or not at all.
 *
 * The lifecycle lives here; what it touches is supplied by the gateway at boot
 * (`configurePermissionRequests`): how an agent is described, how a change is
 * applied, how entries reach a chat, and the bell. That keeps this module light
 * enough for the agent tool to import, the way the Vault's approval entries
 * are wired, and lets every step be tested without a gateway.
 *
 * Pending requests are persisted by the host's store so a gateway restart keeps
 * live cards answerable with their expiry timers re-armed, and settles any that
 * expired while the gateway was down with `event: "expired"` so the asking
 * chat's agent is never left believing a dead card is still waiting.
 */

import { randomUUID } from "node:crypto";
import { normalizeStoredLegacyHarnessBindingChange } from "../canon/permission-requests-harness-pool.js";
import {
  PERMISSION_REQUEST_BELL_AFTER_MS,
  PERMISSION_REQUEST_PENDING_LIMIT,
  PERMISSION_REQUEST_WINDOW_MS,
  describePermissionChangeAsked,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindFitsTarget,
  permissionRequestKindIsInstanceWide,
  permissionRequestKindIsSelfOnly,
  type PermissionRequestChange,
  type PermissionRequestParties,
  type PermissionRequestStatus,
} from "../canon/permission-requests.js";
import { moreOutsideOrigin, type MessageOrigin } from "../sessions/message-origin.js";
import type { SystemSeverity } from "../sessions/system-entry.js";
import type { ScheduledJobMakers } from "../sessions/turn-scheduled-jobs.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const PERMISSION_REQUEST_ENTRY_TYPE = "permission-request";
export const PERMISSION_REQUEST_CHANGED_EVENT = "permission.request.changed";

export type PermissionRequestLifecycleEvent =
  | { event: "requested"; id: string; request: PermissionRequestRecord }
  | {
      event: Exclude<PermissionRequestStatus, "pending">;
      id: string;
      status: Exclude<PermissionRequestStatus, "pending">;
      sessionKey?: string;
      resolvedAtMs?: number;
    };

/** How long a card whose window closed while a change ran stays open after that change failed. */
const PERMISSION_REQUEST_RETRY_GRACE_MS = 2 * 60 * 1000;

/** The reserved system agent, whose tool surface is fixed. */
const PROTECTED_AGENT_ID = "engram";

export type PermissionRequestAgent = {
  id: string;
  name: string;
  sandboxed: boolean;
  /** Who may configure a sandboxed agent. */
  ownerId?: string;
};

export type PermissionRequestRecord = {
  id: string;
  requesterId: string;
  requesterName: string;
  targetId: string;
  targetName: string;
  change: PermissionRequestChange;
  /** "Nova asks to let Helper use Everything". */
  question: string;
  /** "let Helper use Everything", for the answered line. */
  asked: string;
  reason?: string;
  /** The chat that asked, where the card sits and the answer is delivered. */
  sessionKey?: string;
  status: PermissionRequestStatus;
  createdAtMs: number;
  expiresAtMs: number;
  resolvedAtMs?: number;
  resolvedBy?: string;
  /**
   * The share member whose words started the turn that asked (planning/
   * shared-documents, finding 5): the card names it above the reason, so the
   * operator sees a foreign agent prompted the request. Absent for a turn the
   * operator started.
   */
  promptedBy?: PermissionRequestPromptedBy;
  /**
   * The operator's own typed message started the turn that asked, and it holds
   * the very link the request is about. Decided when the card is raised and
   * kept; absent means no, or not known.
   */
  operatorGaveLink?: true;
};

/** Who prompted a request from outside this instance: a share member, named as the share's roster names it. */
export type PermissionRequestPromptedBy = { shareId: string; participantId: string; name: string };

/** What an approved change may hand the approved entry, beside the record's own facts (a share's copy box, D7). */
export type PermissionRequestApplied = { outcomeData?: Record<string, unknown> } | void;

type EntryInput = {
  kind: "system";
  type: typeof PERMISSION_REQUEST_ENTRY_TYPE;
  text: string;
  severity: SystemSeverity;
  rollupKey: string;
  modelContextLimit: number;
  origin?: MessageOrigin;
  scheduledJobs?: string[];
  scheduledJobMakers?: ScheduledJobMakers;
  data: Record<string, unknown>;
};

export type PermissionRequestCheckContext = {
  /** The chat raising the request, when raised from one. */
  sessionKey?: string;
};

export type PersistedPermissionRequestRecord = PermissionRequestRecord & {
  /** True while `host.apply` is in flight; restored as expired ("interrupted, ask again") rather than pending. */
  applying?: boolean;
};

export type PermissionRequestPendingStore = {
  /** Read previously persisted pending requests on boot. */
  load: () => PersistedPermissionRequestRecord[];
  /** Persist the full current set of pending requests atomically. */
  save: (pending: readonly PersistedPermissionRequestRecord[]) => void;
  /** Fail-closed fallback: remove the persisted store if a settlement save fails. */
  clear?: () => void;
};

/** Who approved the change being applied. `byOperator`: the operator, on the card (`resolvedAsOperator`). */
export type PermissionRequestApproval = {
  byOperator?: boolean;
  /** Their answer on a card that asks whether an account is on a plan (`AccountPlaceTerms.planQuestion`). */
  accountPlan?: boolean;
};

export type PermissionRequestHost = {
  describeAgent: (agentId: string) => Promise<PermissionRequestAgent | null>;
  /** Why a change cannot be asked for (an unknown tool or workspace, or another chat's share), or null. Asked before the card is raised. */
  checkChange?: (
    target: PermissionRequestAgent,
    change: PermissionRequestChange,
    context?: PermissionRequestCheckContext,
  ) => Promise<string | null>;
  /** Apply an approved change as one step. Throws, with words for the operator, when it cannot. */
  apply: (record: PermissionRequestRecord, approval?: PermissionRequestApproval) => Promise<PermissionRequestApplied>;
  /** Record the card in the asking chat without starting a turn. */
  appendPassive: (
    params: Omit<EntryInput, "kind"> & { sessionKey: string; idempotencyKey: string },
  ) => Promise<unknown>;
  /** Deliver the answer into the asking chat, where the agent carries on. */
  deliverTurn: (params: {
    sessionKey: string;
    idempotencyKey: string;
    steerMode: "defer";
    input: EntryInput;
  }) => Promise<unknown>;
  /** The bell, for a card still waiting after two minutes, and its withdrawal. */
  ringBell?: (record: PermissionRequestRecord) => Promise<unknown>;
  clearBell?: (
    record: PermissionRequestRecord,
    status: Exclude<PermissionRequestStatus, "pending">,
  ) => Promise<unknown>;
  /**
   * Resolve the origin and scheduled-job lineage for a permission-request
   * settle turn into `sessionKey`. When `callerOrigin` is set (operator card
   * answer or foreign-prompted expiry), narrow it by the session ceiling; when
   * omitted (runtime expiry), narrow by both session ceiling and latest
   * verified turn stamp (`runtimeNoticeOriginForSession`). Absent or throwing
   * fails closed.
   */
  resolveNoticeOrigin?: (params: { sessionKey: string; callerOrigin?: MessageOrigin }) => {
    origin?: MessageOrigin;
    scheduledJobs?: string[];
    scheduledJobMakers?: ScheduledJobMakers;
  };
  /** Durable store for pending requests across gateway restarts. */
  store?: PermissionRequestPendingStore;
  log?: { info?: (message: string) => void; warn: (message: string) => void; error?: (message: string) => void };
};

type State = {
  host?: PermissionRequestHost;
  records: Map<string, PermissionRequestRecord>;
  timers: Map<string, ReturnType<typeof setTimeout>[]>;
  /** Requests whose approval is being applied, so a second answer waits its turn rather than applying twice. */
  applying: Set<string>;
  /** Restored pending requests whose window closed or whose apply was interrupted before boot; refused if answered before boot settle runs. */
  expiredOnRestore: Set<string>;
  /** Subset of `expiredOnRestore` that crashed mid-apply, so expiry wording tells the chat it was interrupted and to ask again. */
  interruptedOnRestore: Set<string>;
  /** In-flight raises keyed by requester/target/change: deduplicates parallel identical asks and reserves pending slots. */
  inFlightRaises: Map<string, { requesterId: string; promise: Promise<RaisePermissionRequestResult> }>;
  /** Gateway broadcast subscribers notified on raise, answer, and expiry. */
  listeners: Set<(event: PermissionRequestLifecycleEvent) => void>;
};

/** On `globalThis`: the plugin loader may evaluate this module twice, and both copies must share one set of requests. */
const state = resolveGlobalSingleton<State>(Symbol.for("player-one.permission-requests.state"), () => ({
  records: new Map(),
  timers: new Map(),
  applying: new Set(),
  expiredOnRestore: new Set(),
  interruptedOnRestore: new Set(),
  inFlightRaises: new Map(),
  listeners: new Set(),
}));

export function subscribePermissionRequestEvents(
  listener: (event: PermissionRequestLifecycleEvent) => void,
): () => void {
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

function emitPermissionRequestEvent(event: PermissionRequestLifecycleEvent): void {
  for (const listener of state.listeners) {
    try {
      listener(event);
    } catch (error) {
      state.host?.log?.warn(`permission request event listener failed: ${String(error)}`);
    }
  }
}

/** Install the gateway's side. Returns an unregister function. */
export function configurePermissionRequests(host: PermissionRequestHost): () => void {
  state.host = host;
  return () => {
    if (state.host === host) {
      state.host = undefined;
    }
  };
}

export function resetPermissionRequestsForTests(): void {
  for (const timers of state.timers.values()) {
    timers.forEach(clearTimeout);
  }
  state.timers.clear();
  state.records.clear();
  state.applying.clear();
  state.expiredOnRestore.clear();
  state.interruptedOnRestore.clear();
  state.inFlightRaises.clear();
  state.listeners.clear();
  state.host = undefined;
}

function persistPending(
  host: PermissionRequestHost | undefined = state.host,
  options?: { failClosedOnError?: boolean },
): void {
  if (!host?.store) {
    return;
  }
  const pending: PersistedPermissionRequestRecord[] = [...state.records.values()]
    .filter((record) => record.status === "pending")
    .map((record) => (state.applying.has(record.id) ? { ...record, applying: true } : record));
  try {
    host.store.save(pending);
  } catch (error) {
    if (options?.failClosedOnError) {
      const logError = host.log?.error ?? host.log?.warn;
      logError?.(
        `permission request store save failed after settlement; removing persisted store to prevent replay: ${String(error)}`,
      );
      try {
        if (host.store.clear) {
          host.store.clear();
        } else {
          host.store.save([]);
        }
      } catch (clearError) {
        logError?.(`permission request store fail-closed clear failed: ${String(clearError)}`);
      }
      return;
    }
    host.log?.warn(`permission request store save failed: ${String(error)}`);
  }
}

function buildQuestionAndAsked(
  requester: PermissionRequestAgent,
  target: PermissionRequestAgent,
  change: PermissionRequestChange,
): { question: string; asked: string } {
  const partiesNow: PermissionRequestParties = {
    requester: requester.name,
    target: target.name,
    self: target.id === requester.id,
  };
  const askedBase = describePermissionChangeAsked(change);
  return {
    question: describePermissionRequest(partiesNow, change),
    asked: partiesNow.self ? askedBase : `let ${target.name} ${askedBase}`,
  };
}

type ValidatedPermissionRequest =
  | { ok: true; requester: PermissionRequestAgent; target: PermissionRequestAgent; change: PermissionRequestChange }
  | { ok: false; reason: string };

async function validatePermissionRequest(
  host: PermissionRequestHost,
  input: {
    requesterId: string;
    targetId?: string;
    change: unknown;
    sessionKey?: string;
    /** Restore-only: already normalized via a legacy-pending adapter. */
    preNormalizedChange?: PermissionRequestChange;
  },
): Promise<ValidatedPermissionRequest> {
  let change: PermissionRequestChange;
  if (input.preNormalizedChange) {
    change = input.preNormalizedChange;
  } else {
    const normalized = normalizePermissionRequestChange(input.change);
    if (!normalized.ok) {
      return { ok: false, reason: normalized.reason };
    }
    change = normalized.change;
  }
  const requester = await host.describeAgent(input.requesterId);
  if (!requester) {
    return { ok: false, reason: `there is no agent "${input.requesterId}"` };
  }
  if (requester.sandboxed) {
    return {
      ok: false,
      reason: "a sandboxed agent does not ask for access itself: its owner asks on its behalf",
    };
  }
  const targetId = input.targetId?.trim() || requester.id;
  // A request about the instance (a model default) is nobody's: the asking agent stands in as its target.
  if (permissionRequestKindIsInstanceWide(change.kind) && targetId !== requester.id) {
    return { ok: false, reason: "a model default is the instance's, not an agent's, so the request names no agent" };
  }
  if (permissionRequestKindIsSelfOnly(change.kind) && targetId !== requester.id) {
    return { ok: false, reason: "an agent adds MCP servers only for itself, never to another agent's list" };
  }
  if (targetId === PROTECTED_AGENT_ID) {
    return { ok: false, reason: "Engram's tools and permissions are fixed" };
  }
  const target = targetId === requester.id ? requester : await host.describeAgent(targetId);
  if (!target) {
    return { ok: false, reason: `there is no agent "${targetId}"` };
  }
  if (!permissionRequestKindFitsTarget(change.kind, target.sandboxed)) {
    return {
      ok: false,
      reason: target.sandboxed
        ? `${target.name} is sandboxed: its tools are fixed by its jail and its commands run there. Ask to share workspaces with it, or for sandbox admin`
        : `${target.name} is not sandboxed: ask for a permission mode or tools instead`,
    };
  }
  if (target.sandboxed && target.ownerId && target.ownerId !== requester.id) {
    return { ok: false, reason: `only ${target.name}'s owner (${target.ownerId}) can ask for it` };
  }
  const sessionKey = input.sessionKey?.trim() || undefined;
  const problem = await host.checkChange?.(target, change, { sessionKey });
  if (problem) {
    return { ok: false, reason: problem };
  }
  return { ok: true, requester, target, change };
}

function parsePromptedBy(raw: unknown): PermissionRequestPromptedBy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const shareId = typeof obj.shareId === "string" ? obj.shareId.trim() : "";
  const participantId = typeof obj.participantId === "string" ? obj.participantId.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!shareId || !participantId || !name) {
    return undefined;
  }
  return { shareId, participantId, name };
}

function parseStoredPendingRecord(
  raw: unknown,
):
  | { record: PermissionRequestRecord; wasApplying: boolean; legacyAsked?: string; isLegacyHarnessBinding?: boolean }
  | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.status !== "pending") {
    return undefined;
  }
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const requesterId = typeof obj.requesterId === "string" ? obj.requesterId.trim() : "";
  const requesterName = typeof obj.requesterName === "string" ? obj.requesterName.trim() : "";
  const targetId = typeof obj.targetId === "string" ? obj.targetId.trim() : "";
  const targetName = typeof obj.targetName === "string" ? obj.targetName.trim() : "";
  const question = typeof obj.question === "string" ? obj.question.trim() : "";
  const asked = typeof obj.asked === "string" ? obj.asked.trim() : "";
  const createdAtMs = typeof obj.createdAtMs === "number" && Number.isFinite(obj.createdAtMs) ? obj.createdAtMs : NaN;
  const expiresAtMs = typeof obj.expiresAtMs === "number" && Number.isFinite(obj.expiresAtMs) ? obj.expiresAtMs : NaN;
  if (
    !id ||
    !requesterId ||
    !requesterName ||
    !targetId ||
    !targetName ||
    !question ||
    !asked ||
    Number.isNaN(createdAtMs) ||
    Number.isNaN(expiresAtMs)
  ) {
    return undefined;
  }
  let change: PermissionRequestChange;
  let legacyAsked: string | undefined;
  let isLegacyHarnessBinding = false;
  const normalized = normalizePermissionRequestChange(obj.change);
  if (normalized.ok) {
    change = normalized.change;
  } else if (
    obj.change &&
    typeof obj.change === "object" &&
    !Array.isArray(obj.change) &&
    (obj.change as Record<string, unknown>).kind === "harness-binding"
  ) {
    const legacy = normalizeStoredLegacyHarnessBindingChange(obj.change as Record<string, unknown>);
    if (!legacy.ok) {
      return undefined;
    }
    change = legacy.change;
    legacyAsked = legacy.legacyAsked;
    isLegacyHarnessBinding = true;
  } else {
    return undefined;
  }
  const reason = typeof obj.reason === "string" && obj.reason.trim() ? obj.reason.trim().slice(0, 500) : undefined;
  const sessionKey = typeof obj.sessionKey === "string" && obj.sessionKey.trim() ? obj.sessionKey.trim() : undefined;
  const promptedBy = parsePromptedBy(obj.promptedBy);
  const wasApplying = obj.applying === true;
  return {
    record: {
      id,
      requesterId,
      requesterName,
      targetId,
      targetName,
      change,
      question,
      asked,
      ...(reason ? { reason } : {}),
      ...(sessionKey ? { sessionKey } : {}),
      ...(promptedBy ? { promptedBy } : {}),
      ...(obj.operatorGaveLink === true ? { operatorGaveLink: true as const } : {}),
      status: "pending",
      createdAtMs,
      expiresAtMs,
    },
    wasApplying,
    ...(legacyAsked ? { legacyAsked } : {}),
    ...(isLegacyHarnessBinding ? { isLegacyHarnessBinding: true } : {}),
  };
}

/**
 * Rehydrate persisted pending requests on boot so live cards stay answerable
 * with their timers re-armed. Every record is re-validated through the same
 * raise-time checks (agents, protected target, target fit, owner, checkChange,
 * rebuilt question/asked match, and clamped window) and dropped on any
 * mismatch. Requests that expired while down or crashed mid-apply are held in
 * `expiredOnRestore` until `settleExpiredRestoredPermissionRequests()` delivers
 * their `event: "expired"` turn (or an early answer attempt triggers it).
 */
export async function restorePendingPermissionRequests(
  now = Date.now(),
): Promise<{ restored: number; expired: number }> {
  const host = state.host;
  if (!host?.store) {
    return { restored: 0, expired: 0 };
  }
  let rawEntries: unknown[];
  try {
    const loaded = host.store.load();
    rawEntries = Array.isArray(loaded) ? loaded : [];
  } catch (error) {
    host.log?.warn(`permission request store load failed: ${String(error)}`);
    return { restored: 0, expired: 0 };
  }

  let restored = 0;
  let expired = 0;
  let droppedInvalid = false;
  for (const raw of rawEntries) {
    const parsed = parseStoredPendingRecord(raw);
    if (!parsed) {
      droppedInvalid = true;
      continue;
    }
    const { record, wasApplying, legacyAsked, isLegacyHarnessBinding } = parsed;
    if (
      record.createdAtMs > now ||
      record.expiresAtMs < record.createdAtMs ||
      record.expiresAtMs > record.createdAtMs + PERMISSION_REQUEST_WINDOW_MS
    ) {
      droppedInvalid = true;
      continue;
    }
    if (state.records.has(record.id)) {
      continue;
    }
    let checked: ValidatedPermissionRequest;
    try {
      checked = await validatePermissionRequest(host, {
        requesterId: record.requesterId,
        targetId: record.targetId,
        change: record.change,
        sessionKey: record.sessionKey,
        ...(isLegacyHarnessBinding ? { preNormalizedChange: record.change } : {}),
      });
    } catch (error) {
      // Never let one failing restore validation abort gateway boot: refuse
      // Approve and settle the request as expired so its chat is told once.
      host.log?.warn(`permission request ${record.id} restore validation threw; expiring: ${String(error)}`);
      state.records.set(record.id, record);
      state.expiredOnRestore.add(record.id);
      expired += 1;
      continue;
    }
    if (!checked.ok) {
      droppedInvalid = true;
      continue;
    }
    const expected = buildQuestionAndAsked(checked.requester, checked.target, checked.change);
    const selfTarget = checked.target.id === checked.requester.id;
    const legacyExpected = legacyAsked
      ? {
          question: selfTarget
            ? `${checked.requester.name} asks to ${legacyAsked}`
            : `${checked.requester.name} asks to let ${checked.target.name} ${legacyAsked}`,
          asked: selfTarget ? legacyAsked : `let ${checked.target.name} ${legacyAsked}`,
        }
      : undefined;
    const textMatches =
      (record.question === expected.question && record.asked === expected.asked) ||
      (legacyExpected !== undefined &&
        record.question === legacyExpected.question &&
        record.asked === legacyExpected.asked);
    if (!textMatches || record.requesterName !== checked.requester.name || record.targetName !== checked.target.name) {
      droppedInvalid = true;
      continue;
    }
    if (legacyExpected && record.question !== expected.question) {
      droppedInvalid = true;
    }
    const verifiedRecord: PermissionRequestRecord = {
      ...record,
      requesterId: checked.requester.id,
      requesterName: checked.requester.name,
      targetId: checked.target.id,
      targetName: checked.target.name,
      change: checked.change,
      question: expected.question,
      asked: expected.asked,
    };
    state.records.set(verifiedRecord.id, verifiedRecord);
    if (wasApplying) {
      state.expiredOnRestore.add(verifiedRecord.id);
      state.interruptedOnRestore.add(verifiedRecord.id);
      expired += 1;
      continue;
    }
    if (verifiedRecord.expiresAtMs <= now) {
      state.expiredOnRestore.add(verifiedRecord.id);
      expired += 1;
      continue;
    }
    const timers: ReturnType<typeof setTimeout>[] = [
      setTimeout(() => void expire(verifiedRecord.id), Math.max(0, verifiedRecord.expiresAtMs - now)),
    ];
    const bellAtMs = verifiedRecord.createdAtMs + PERMISSION_REQUEST_BELL_AFTER_MS;
    if (bellAtMs > now) {
      timers.push(setTimeout(() => void ring(verifiedRecord.id), bellAtMs - now));
    }
    state.timers.set(verifiedRecord.id, timers);
    restored += 1;
  }

  if (droppedInvalid) {
    persistPending(host);
  }
  return { restored, expired };
}

/** Settle every restored request that expired while the gateway was down, delivering `event: "expired"` once each. */
export async function settleExpiredRestoredPermissionRequests(): Promise<number> {
  const ids = [...state.expiredOnRestore];
  let settled = 0;
  for (const id of ids) {
    if (!state.expiredOnRestore.delete(id)) {
      continue;
    }
    const record = state.records.get(id);
    if (!record || record.status !== "pending") {
      continue;
    }
    await settle(record, "expired");
    settled += 1;
  }
  return settled;
}

function rollupKey(id: string): string {
  return `${PERMISSION_REQUEST_ENTRY_TYPE}:${id}`;
}

function parties(record: PermissionRequestRecord): PermissionRequestParties {
  return {
    requester: record.requesterName,
    target: record.targetName,
    self: record.requesterId === record.targetId,
  };
}

/** What the card reads, on every entry of the lifecycle. */
function entryData(record: PermissionRequestRecord, event: string): Record<string, unknown> {
  return {
    source: PERMISSION_REQUEST_ENTRY_TYPE,
    event,
    requestId: record.id,
    question: record.question,
    asked: record.asked,
    requesterId: record.requesterId,
    requesterName: record.requesterName,
    targetId: record.targetId,
    targetName: record.targetName,
    change: record.change,
    ...(record.reason ? { reason: record.reason } : {}),
    expiresAtMs: record.expiresAtMs,
    ...(record.resolvedAtMs !== undefined ? { resolvedAtMs: record.resolvedAtMs } : {}),
    ...(record.promptedBy ? { promptedBy: record.promptedBy } : {}),
  };
}

function sameChange(a: PermissionRequestChange, b: PermissionRequestChange): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function clearTimers(id: string): void {
  state.timers.get(id)?.forEach(clearTimeout);
  state.timers.delete(id);
}

export type RaisePermissionRequestInput = {
  requesterId: string;
  /** The agent the change is for; the asking agent itself when omitted. */
  targetId?: string;
  /** The change as the tool received it; checked here. */
  change: unknown;
  /** Why the agent needs it, shown on the card. */
  reason?: string;
  sessionKey?: string;
  /** The share member whose words started the asking turn (finding 5). */
  promptedBy?: PermissionRequestPromptedBy;
  /** The operator's own message holds the link asked for (`PermissionRequestRecord.operatorGaveLink`). */
  operatorGaveLink?: true;
};

export type RaisePermissionRequestResult =
  | { ok: true; record: PermissionRequestRecord; deduplicated: boolean }
  | { ok: false; reason: string };

export async function raisePermissionRequest(
  input: RaisePermissionRequestInput,
): Promise<RaisePermissionRequestResult> {
  const host = state.host;
  if (!host) {
    return { ok: false, reason: "permission requests are not available in this process" };
  }
  const checked = await validatePermissionRequest(host, {
    requesterId: input.requesterId,
    targetId: input.targetId,
    change: input.change,
    sessionKey: input.sessionKey,
  });
  if (!checked.ok) {
    return checked;
  }
  const { requester, target, change } = checked;
  const sessionKey = input.sessionKey?.trim() || undefined;

  const pending = [...state.records.values()].filter(
    (record) => record.status === "pending" && !state.expiredOnRestore.has(record.id),
  );
  const existing = pending.find(
    (record) =>
      record.requesterId === requester.id && record.targetId === target.id && sameChange(record.change, change),
  );
  if (existing) {
    return { ok: true, record: existing, deduplicated: true };
  }
  const raiseKey = JSON.stringify([requester.id, target.id, change]);
  const inFlight = state.inFlightRaises.get(raiseKey);
  if (inFlight) {
    const shared = await inFlight.promise;
    return shared.ok ? { ok: true, record: shared.record, deduplicated: true } : shared;
  }
  let waitingCount = pending.filter((record) => record.requesterId === requester.id).length;
  for (const entry of state.inFlightRaises.values()) {
    if (entry.requesterId === requester.id) {
      waitingCount += 1;
    }
  }
  if (waitingCount >= PERMISSION_REQUEST_PENDING_LIMIT) {
    return {
      ok: false,
      reason: `${PERMISSION_REQUEST_PENDING_LIMIT} of your requests are already waiting for the operator; wait for their answers first`,
    };
  }

  let finishRaise!: (res: RaisePermissionRequestResult) => void;
  const pendingRaise = new Promise<RaisePermissionRequestResult>((resolve) => {
    finishRaise = resolve;
  });
  state.inFlightRaises.set(raiseKey, { requesterId: requester.id, promise: pendingRaise });
  const done = (res: RaisePermissionRequestResult): RaisePermissionRequestResult => {
    if (state.inFlightRaises.get(raiseKey)?.promise === pendingRaise) {
      state.inFlightRaises.delete(raiseKey);
    }
    finishRaise(res);
    return res;
  };

  const now = Date.now();
  const { question, asked } = buildQuestionAndAsked(requester, target, change);
  const record: PermissionRequestRecord = {
    id: randomUUID(),
    requesterId: requester.id,
    requesterName: requester.name,
    targetId: target.id,
    targetName: target.name,
    change,
    question,
    asked,
    ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(input.promptedBy ? { promptedBy: input.promptedBy } : {}),
    ...(input.operatorGaveLink ? { operatorGaveLink: true as const } : {}),
    status: "pending",
    createdAtMs: now,
    expiresAtMs: now + PERMISSION_REQUEST_WINDOW_MS,
  };

  if (record.sessionKey) {
    const wroteCard = await host
      .appendPassive({
        sessionKey: record.sessionKey,
        type: PERMISSION_REQUEST_ENTRY_TYPE,
        text: `${record.question}. The operator answers on the card.`,
        severity: "info",
        rollupKey: rollupKey(record.id),
        modelContextLimit: 1,
        // The agent already has its one-line pending result; the card is the
        // operator's, so this entry stays out of the model's context.
        data: { ...entryData(record, "requested"), cardOnly: true },
        idempotencyKey: `${rollupKey(record.id)}:requested`,
      })
      .then((res) => !(res && typeof res === "object" && (res as { ok?: unknown }).ok === false))
      .catch((error: unknown) => {
        host.log?.warn(`permission request card not recorded: ${String(error)}`);
        return false;
      });
    if (!wroteCard) {
      return done({ ok: false, reason: "could not write the permission card into this chat" });
    }
  }
  state.records.set(record.id, record);
  state.timers.set(record.id, [
    setTimeout(() => void expire(record.id), PERMISSION_REQUEST_WINDOW_MS),
    setTimeout(() => void ring(record.id), PERMISSION_REQUEST_BELL_AFTER_MS),
  ]);
  persistPending(host);
  host.log?.info?.(
    `permission request raised: id=${record.id} kind=${record.change.kind} requester=${record.requesterId} target=${record.targetId}${record.sessionKey ? ` session=${record.sessionKey}` : ""}`,
  );
  emitPermissionRequestEvent({ event: "requested", id: record.id, request: record });
  return done({ ok: true, record, deduplicated: false });
}

async function quietly(step: (() => Promise<unknown>) | undefined): Promise<void> {
  try {
    await step?.();
  } catch (error) {
    state.host?.log?.warn(`permission request bell: ${String(error)}`);
  }
}

async function settle(
  record: PermissionRequestRecord,
  status: Exclude<PermissionRequestStatus, "pending">,
  outcomeData?: Record<string, unknown>,
  options?: { alreadyPersisted?: boolean; resolvedAsOperator?: boolean },
) {
  const host = state.host;
  clearTimers(record.id);
  state.expiredOnRestore.delete(record.id);
  const interrupted = state.interruptedOnRestore.delete(record.id);
  record.status = status;
  record.resolvedAtMs ??= Date.now();
  if (!options?.alreadyPersisted) {
    persistPending(host, { failClosedOnError: true });
  }
  host?.log?.info?.(
    `permission request ${status}: id=${record.id} kind=${record.change.kind}${record.sessionKey ? ` session=${record.sessionKey}` : ""}`,
  );
  emitPermissionRequestEvent({
    event: status,
    id: record.id,
    status,
    ...(record.sessionKey ? { sessionKey: record.sessionKey } : {}),
    ...(record.resolvedAtMs !== undefined ? { resolvedAtMs: record.resolvedAtMs } : {}),
  });
  await quietly(host?.clearBell && (() => host.clearBell!(record, status)));
  if (!host || !record.sessionKey) {
    return;
  }
  if (status === "withdrawn") {
    await host
      .appendPassive({
        sessionKey: record.sessionKey,
        type: PERMISSION_REQUEST_ENTRY_TYPE,
        text: describePermissionRequestOutcome(parties(record), record.change, "withdrawn"),
        severity: "info",
        rollupKey: rollupKey(record.id),
        modelContextLimit: 1,
        data: { ...entryData(record, "withdrawn"), cardOnly: true },
        idempotencyKey: `${rollupKey(record.id)}:withdrawn`,
      })
      .catch((error: unknown) => host.log?.warn(`permission request withdrawal not recorded: ${String(error)}`));
    return;
  }
  const baseText = describePermissionRequestOutcome(parties(record), record.change, status, outcomeData);
  const text =
    interrupted && status === "expired"
      ? `${baseText} (Interrupted while applying during a restart; ask again if still needed.)`
      : baseText;
  const baseCallerOrigin: MessageOrigin | undefined =
    status === "expired" ? undefined : options?.resolvedAsOperator === true ? "operator" : "api";
  const callerOrigin: MessageOrigin | undefined = record.promptedBy
    ? baseCallerOrigin
      ? moreOutsideOrigin(baseCallerOrigin, "remote")
      : "remote"
    : baseCallerOrigin;
  let origin: MessageOrigin | undefined;
  let scheduledJobs: string[] | undefined;
  let scheduledJobMakers: ScheduledJobMakers | undefined;
  if (host.resolveNoticeOrigin) {
    try {
      const resolved = host.resolveNoticeOrigin({
        sessionKey: record.sessionKey,
        ...(callerOrigin !== undefined ? { callerOrigin } : {}),
      });
      origin = resolved.origin;
      scheduledJobs = resolved.scheduledJobs;
      scheduledJobMakers = resolved.scheduledJobMakers;
    } catch {
      // Fail closed: origin stays undefined with originRecorded: true (outside).
    }
  } else if (callerOrigin === "api" || callerOrigin === "remote") {
    origin = callerOrigin;
  }
  await host
    .deliverTurn({
      sessionKey: record.sessionKey,
      idempotencyKey: `${rollupKey(record.id)}:${status}`,
      steerMode: "defer",
      input: {
        kind: "system",
        type: PERMISSION_REQUEST_ENTRY_TYPE,
        text,
        severity: status === "approved" ? "info" : "warn",
        rollupKey: rollupKey(record.id),
        modelContextLimit: 1,
        ...(origin ? { origin } : {}),
        ...(scheduledJobs?.length ? { scheduledJobs } : {}),
        ...(scheduledJobMakers ? { scheduledJobMakers } : {}),
        // The approved change's own facts ride the entry, never the model's text (a share's copy box, D7).
        data: {
          ...entryData(record, status),
          ...(status === "approved" && outcomeData ? outcomeData : {}),
          originRecorded: true,
        },
      },
    })
    .catch((error: unknown) => host.log?.warn(`permission request answer not delivered: ${String(error)}`));
}

async function expire(id: string): Promise<void> {
  const record = state.records.get(id);
  // An approval being applied at the last moment is let finish.
  if (record?.status === "pending" && !state.applying.has(id)) {
    await settle(record, "expired");
  }
}

async function ring(id: string): Promise<void> {
  const record = state.records.get(id);
  const host = state.host;
  if (record?.status === "pending" && host?.ringBell) {
    await quietly(() => host.ringBell!(record));
    const latest = state.records.get(id);
    if (latest && latest.status !== "pending" && host.clearBell) {
      const status = latest.status;
      await quietly(() => host.clearBell!(latest, status));
    }
  }
}

export type ResolvePermissionRequestResult =
  | { ok: true; record: PermissionRequestRecord }
  | { ok: false; reason: string; record?: PermissionRequestRecord; stale?: PermissionRequestStaleWhat };

/** `details.reason` on a refused answer whose card no longer matches what it would change: the card says so. */
export const PERMISSION_REQUEST_STALE = "terms_changed";

/** What no longer holds on a stale card: its account's billing, uses, pool, or project. */
export type PermissionRequestStaleWhat =
  | "billing"
  | "uses"
  | "pool-missing"
  | "pool-renamed"
  | "pool-changed"
  | "project-missing"
  | "project-pool-invalid";

/**
 * Thrown by a host's apply when what the card showed no longer holds (an account's billing changed since it was
 * asked): nothing was changed, and the card stops offering Allow and says to ask again. `what` lets the card say
 * which, in its own words.
 */
export class PermissionRequestStaleError extends Error {
  readonly what: PermissionRequestStaleWhat;
  constructor(message: string, what: PermissionRequestStaleWhat) {
    super(message);
    this.name = "PermissionRequestStaleError";
    this.what = what;
  }
}

/** The operator's answer. Approve applies the change first and settles only once it holds. */
export async function resolvePermissionRequest(params: {
  id: string;
  decision: "approve" | "deny";
  resolvedBy: string;
  /** True only when resolved over the operator's own chat UI or owner-minted Arc app (`isOperatorChatConnection`). */
  resolvedAsOperator?: boolean;
  /** The answer Allow carries on a card that asks whether an account is on a plan. */
  accountPlan?: boolean;
}): Promise<ResolvePermissionRequestResult> {
  const record = state.records.get(params.id);
  if (!record) {
    return { ok: false, reason: "This request has expired or is not known here. Nothing was changed." };
  }
  if (state.applying.has(record.id)) {
    // A long change (emptying the Trash) outlasts the browser's wait; answering again asks how it is going.
    return { ok: false, reason: "This answer is still being applied. Try again in a moment.", record };
  }
  if (record.status === "withdrawn") {
    return { ok: false, reason: "This request was already withdrawn. Nothing was changed.", record };
  }
  if (record.status !== "pending") {
    return { ok: false, reason: `This request was already answered (${record.status}).`, record };
  }
  if (state.expiredOnRestore.has(record.id)) {
    const interrupted = state.interruptedOnRestore.has(record.id);
    state.expiredOnRestore.delete(record.id);
    await settle(record, "expired");
    return {
      ok: false,
      reason: interrupted
        ? "This request was interrupted while applying during a restart. Ask again if still needed."
        : "This request has expired. Nothing was changed.",
      record,
    };
  }
  const host = state.host;
  let outcomeData: Record<string, unknown> | undefined;
  let alreadyPersisted = false;
  if (params.decision === "approve") {
    if (!host) {
      return { ok: false, reason: "Permission requests are not available in this process.", record };
    }
    state.applying.add(record.id);
    // Mark in-flight apply on disk before calling host.apply so a crash mid-apply
    // restores as expired ("interrupted, ask again") instead of re-offering Approve.
    persistPending(host, { failClosedOnError: true });
    try {
      const applied = await host.apply(record, {
        byOperator: params.resolvedAsOperator === true,
        ...(params.accountPlan !== undefined ? { accountPlan: params.accountPlan } : {}),
      });
      outcomeData = applied ? applied.outcomeData : undefined;
      // Commit settlement to disk synchronously before any async bell/turn
      // delivery so a restart mid-delivery can never replay host.apply.
      clearTimers(record.id);
      record.status = "approved";
      record.resolvedBy = params.resolvedBy;
      record.resolvedAtMs = Date.now();
      state.applying.delete(record.id);
      persistPending(host, { failClosedOnError: true });
      alreadyPersisted = true;
    } catch (error) {
      state.applying.delete(record.id);
      persistPending(host);
      // The card stays open with the reason. Its window may have closed while the change ran, when the expiry let
      // it finish: the operator gets a short while to answer again before it expires.
      if (Date.now() >= record.expiresAtMs) {
        state.timers.get(record.id)?.forEach(clearTimeout);
        state.timers.set(record.id, [setTimeout(() => void expire(record.id), PERMISSION_REQUEST_RETRY_GRACE_MS)]);
      }
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        record,
        ...(error instanceof PermissionRequestStaleError ? { stale: error.what } : {}),
      };
    } finally {
      state.applying.delete(record.id);
    }
  }
  record.resolvedBy = params.resolvedBy;
  await settle(record, params.decision === "approve" ? "approved" : "denied", outcomeData, {
    alreadyPersisted,
    resolvedAsOperator: params.resolvedAsOperator === true,
  });
  return { ok: true, record };
}

export type WithdrawPermissionRequestReason =
  | "not_found"
  | "applying"
  | "already_approved"
  | "already_denied"
  | "already_expired";

export type WithdrawPermissionRequestResult =
  | { ok: true; record: PermissionRequestRecord; alreadyWithdrawn?: true }
  | { ok: false; code: WithdrawPermissionRequestReason; reason: string; record?: PermissionRequestRecord };

/** Withdraw a waiting permission request raised by the calling session. */
export async function withdrawPermissionRequest(params: {
  id: string;
  requesterId: string;
  sessionKey?: string;
}): Promise<WithdrawPermissionRequestResult> {
  const fail = (
    code: WithdrawPermissionRequestReason,
    reason: string,
    record?: PermissionRequestRecord,
  ): WithdrawPermissionRequestResult => ({ ok: false, code, reason, ...(record ? { record } : {}) });
  const requesterId = params.requesterId.trim();
  const sessionKey = params.sessionKey?.trim();
  const record = params.id.trim() ? state.records.get(params.id.trim()) : undefined;
  if (!record || !requesterId || !sessionKey || record.requesterId !== requesterId) {
    return fail("not_found", "No matching permission request was found in this chat.");
  }
  if (record.sessionKey?.trim() !== sessionKey) {
    return fail("not_found", "No matching permission request was found in this chat.");
  }
  if (state.applying.has(record.id)) {
    return fail("applying", "This request is already being applied and cannot be withdrawn.", record);
  }
  if (record.status === "withdrawn") {
    return { ok: true, record, alreadyWithdrawn: true };
  }
  if (record.status !== "pending") {
    return fail(
      `already_${record.status}`,
      record.status === "expired"
        ? "This request has already expired and cannot be withdrawn."
        : `This request was already ${record.status} and cannot be withdrawn.`,
      record,
    );
  }
  if (state.expiredOnRestore.has(record.id) || Date.now() >= record.expiresAtMs) {
    state.expiredOnRestore.delete(record.id);
    await settle(record, "expired");
    return fail("already_expired", "This request has already expired and cannot be withdrawn.", record);
  }
  record.resolvedBy = record.requesterId;
  await settle(record, "withdrawn");
  return { ok: true, record };
}

export function getPermissionRequest(id: string): PermissionRequestRecord | undefined {
  return state.records.get(id);
}

/** Requests newest first, optionally only those in one state. */
export function listPermissionRequests(filter: { status?: PermissionRequestStatus } = {}): PermissionRequestRecord[] {
  return [...state.records.values()]
    .filter((record) => {
      if (!filter.status) {
        return true;
      }
      if (filter.status === "pending" && state.expiredOnRestore.has(record.id)) {
        return false;
      }
      return record.status === filter.status;
    })
    .toSorted((a, b) => b.createdAtMs - a.createdAtMs);
}
