import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../config/config.js";
import { getProcessSupervisor, type RunRecord } from "../process/supervisor/index.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const MIB = 1024 * 1024;

export const DEFAULT_EXEC_MEMORY_FRACTION = 0.4;
export const DEFAULT_EXEC_AGGREGATE_MEMORY_FRACTION = 0.5;
export const DEFAULT_EXEC_RESERVE_FRACTION = 0.25;
export const DEFAULT_EXEC_MIN_RESERVE_MIB = 1024;
export const DEFAULT_EXEC_MEMORY_MIN_MIB = 384;
export const DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB = 128;
/**
 * What commands of the lightweight size may hold above the shared pool, so a
 * pool full of larger commands never shuts out a small one. It is no more than
 * the headroom the exec scope caps keep above the pool
 * (`EXEC_SCOPE_MEMORY_BUDGET_HIGH_HEADROOM_BYTES`), and measured memory still
 * has to have the room.
 */
export const EXEC_SMALL_COMMAND_ALLOWANCE_MIB = 256;
export const DEFAULT_EXEC_MEMORY_SAMPLE_MS = 500;
export const DEFAULT_EXEC_MEMORY_ADMISSION_WAIT_MS = 10_000;
const EXEC_NODE_HEADROOM_MIB = 256;
/** A reservation should bind to a supervisor run almost immediately after spawn. */
export const EXEC_MEMORY_RESERVATION_PENDING_TTL_MS = 60_000;
const EXEC_MEMORY_RESERVATION_OWNER_MAX_LENGTH = 160;

export interface ResolvedExecMemoryConfig {
  enabled: boolean;
  memoryFraction: number;
  aggregateMemoryFraction: number;
  reserveFraction: number;
  minReserveMiB: number;
  minMemoryMiB: number;
  /** Optional operator ceiling. Null means the instance percentage is authoritative. */
  maxMemoryMiB: number | null;
  /** Optional operator ceiling. Null derives the heap from the command budget. */
  nodeHeapMiB: number | null;
  sampleMilliseconds: number;
}

export interface ExecMemoryBudget {
  memoryLimitBytes: number;
  nodeHeapMiB: number;
  sampleMilliseconds: number;
}

/**
 * Safe-to-display ownership only. Command text, environment values and credentials
 * deliberately never enter reservation state.
 */
export interface ExecMemoryReservationOwner {
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  pid?: number;
}

export type ExecMemoryReservationState = "pending" | "running";

export interface ExecMemoryReservationDiagnostic {
  reservationId: string;
  reservedBytes: number;
  createdAtMs: number;
  ageMs: number;
  state: ExecMemoryReservationState;
  owner: ExecMemoryReservationOwner;
}

export type ExecMemoryReservationReconciliationReason = "settled" | "orphaned" | "invalid";

export interface ExecMemoryReservationReconciliation {
  reservationId: string;
  reason: ExecMemoryReservationReconciliationReason;
}

export interface ExecMemoryReservationDiagnostics {
  reservationCount: number;
  activeReservedBytes: number;
  reservations: ExecMemoryReservationDiagnostic[];
  reconciliation: {
    checkedAtMs: number;
    released: ExecMemoryReservationReconciliation[];
  };
}

export type ExecMemoryAdmissionConstraint = "reservations" | "measured-memory" | "mixed" | "policy" | "cancelled";

export type ExecMemoryAdmission =
  | {
      allowed: true;
      /** Null means protection is disabled or cgroup readings are unavailable. */
      budget: ExecMemoryBudget | null;
      reservationId?: string;
      /** Present when admission waited for an earlier command to release capacity. */
      waitedMs?: number;
    }
  | {
      allowed: false;
      reason: string;
      availableBytes: number;
      minimumBytes: number;
      activeReservedBytes: number;
      constraint: ExecMemoryAdmissionConstraint;
      waitedMs?: number;
    };

export interface ExecMemoryAdmissionInput {
  cfg?: PlayerOneConfig;
  /**
   * The effective memory ceiling to apply the (unchanged) fractions to: the
   * cgroup limit wherever the node can honour it, and the smaller figure the
   * node can actually give where it cannot. See `resource-memory-ceiling.ts`;
   * callers get it from `resolveMemoryCeilingFor`. Passing the raw cgroup
   * limit on a node that cannot honour it admits a command the node cannot
   * hold, which is a pod eviction rather than a refusal.
   */
  containerLimitBytes: number | null | undefined;
  containerWorkingSetBytes: number | null | undefined;
  activeReservedBytes: number;
  /**
   * Optional hard cap for a deliberately small command: the lightweight
   * class's 128 MiB, or an explicit `memoryMiB` from the caller. A capped
   * command is admitted against its own size rather than the standard
   * minimum, and never below 128 MiB.
   */
  requestedMemoryMiB?: number | null;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function optionalMiB(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.floor(Math.min(65_536, Math.max(128, value)));
}

export function resolveExecMemoryConfig(cfg?: PlayerOneConfig): ResolvedExecMemoryConfig {
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const raw = (resources.exec ?? {}) as Record<string, unknown>;
  return {
    enabled: raw.enabled !== false,
    memoryFraction: Math.min(0.8, Math.max(0.05, finiteNumber(raw.memoryFraction, DEFAULT_EXEC_MEMORY_FRACTION))),
    aggregateMemoryFraction: Math.min(
      0.8,
      Math.max(0.1, finiteNumber(raw.aggregateMemoryFraction, DEFAULT_EXEC_AGGREGATE_MEMORY_FRACTION)),
    ),
    reserveFraction: Math.min(0.8, Math.max(0.1, finiteNumber(raw.reserveFraction, DEFAULT_EXEC_RESERVE_FRACTION))),
    minReserveMiB: Math.floor(
      Math.min(65_536, Math.max(128, finiteNumber(raw.minReserveMiB, DEFAULT_EXEC_MIN_RESERVE_MIB))),
    ),
    minMemoryMiB: Math.floor(
      Math.min(65_536, Math.max(128, finiteNumber(raw.minMemoryMiB, DEFAULT_EXEC_MEMORY_MIN_MIB))),
    ),
    maxMemoryMiB: optionalMiB(raw.maxMemoryMiB),
    nodeHeapMiB: optionalMiB(raw.nodeHeapMiB),
    sampleMilliseconds: Math.floor(
      Math.min(5000, Math.max(100, finiteNumber(raw.sampleMilliseconds, DEFAULT_EXEC_MEMORY_SAMPLE_MS))),
    ),
  };
}

function validBytes(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function mib(bytes: number): number {
  return Math.max(0, Math.floor(bytes / MIB));
}

function resolveAdmissionConstraint(params: {
  activeReservedBytes: number;
  aggregateRemainingBytes: number;
  safeHeadroomBytes: number;
  policyAvailableBytes: number;
  minimumBytes: number;
}): Exclude<ExecMemoryAdmissionConstraint, "cancelled"> {
  const reservationsConstrain = params.activeReservedBytes > 0 && params.aggregateRemainingBytes < params.minimumBytes;
  const measuredMemoryConstrains = params.safeHeadroomBytes < params.minimumBytes;
  const policyConstrains = params.policyAvailableBytes < params.minimumBytes;
  if (reservationsConstrain && !measuredMemoryConstrains && !policyConstrains) {
    return "reservations";
  }
  if (!reservationsConstrain && measuredMemoryConstrains && !policyConstrains) {
    return "measured-memory";
  }
  if (reservationsConstrain || (measuredMemoryConstrains && policyConstrains)) {
    return "mixed";
  }
  return "policy";
}

function admissionConstraintNote(params: {
  constraint: Exclude<ExecMemoryAdmissionConstraint, "cancelled">;
  /** The most one command may reserve here: per-command share, pool and operator ceiling. */
  policyLimitBytes: number;
  activeReservedBytes: number;
  aggregateRemainingBytes: number;
  aggregatePoolBytes: number;
  safeHeadroomBytes: number;
  containerLimitBytes: number;
  containerWorkingSetBytes: number;
  reserveBytes: number;
  minimumBytes: number;
}): string {
  const reservationsConstrain = params.activeReservedBytes > 0 && params.aggregateRemainingBytes < params.minimumBytes;
  const measuredMemoryConstrains = params.safeHeadroomBytes < params.minimumBytes;
  // Each clause carries the numbers that produced the refusal. "0 MiB
  // remains" on its own reads as a broken counter (#724); with the pool, the
  // working set and the reserve beside it, it reads as the arithmetic it is.
  if (params.constraint === "reservations") {
    return (
      "Active protected-exec reservations consume the remaining shared budget " +
      `(${mib(params.activeReservedBytes)} MiB reserved of the ${mib(params.aggregatePoolBytes)} MiB pool).`
    );
  }
  if (params.constraint === "measured-memory") {
    return (
      "Measured cgroup memory leaves insufficient protected headroom " +
      `(working set ${mib(params.containerWorkingSetBytes)} MiB of the ${mib(params.containerLimitBytes)} MiB ` +
      `this instance can use, with ${mib(params.reserveBytes)} MiB kept back for Arc itself).`
    );
  }
  if (params.constraint === "policy") {
    return `One command may reserve at most ${mib(params.policyLimitBytes)} MiB on this instance under the configured protected-exec policy.`;
  }
  if (reservationsConstrain && measuredMemoryConstrains) {
    return (
      "Both measured cgroup memory and active protected-exec reservations consume the budget " +
      `(${mib(params.activeReservedBytes)} MiB reserved of the ${mib(params.aggregatePoolBytes)} MiB pool; ` +
      `working set ${mib(params.containerWorkingSetBytes)} MiB of ${mib(params.containerLimitBytes)} MiB with ` +
      `${mib(params.reserveBytes)} MiB kept back for Arc itself).`
    );
  }
  if (reservationsConstrain) {
    return (
      "Active protected-exec reservations and the configured policy both limit this command " +
      `(one command may reserve at most ${mib(params.policyLimitBytes)} MiB here).`
    );
  }
  if (measuredMemoryConstrains) {
    return (
      "Measured cgroup memory and the configured policy both limit this command " +
      `(one command may reserve at most ${mib(params.policyLimitBytes)} MiB here).`
    );
  }
  return "Multiple protected-exec limits constrain this command.";
}

/**
 * The pool and per-command share admission applies to a memory ceiling. One
 * formula for admission and for the exec scope caps, so the kernel's caps can't
 * drift below what Arc admits.
 */
export function resolveExecAdmissionLimits(
  resolved: ResolvedExecMemoryConfig,
  ceilingBytes: number,
): { perCommandBytes: number; aggregatePoolBytes: number; operatorCeilingBytes: number; policyLimitBytes: number } {
  const perCommandBytes = ceilingBytes * resolved.memoryFraction;
  const aggregatePoolBytes = ceilingBytes * resolved.aggregateMemoryFraction;
  const operatorCeilingBytes = resolved.maxMemoryMiB ? resolved.maxMemoryMiB * MIB : Number.POSITIVE_INFINITY;
  const policyLimitBytes = Math.min(perCommandBytes, aggregatePoolBytes, operatorCeilingBytes);
  return { perCommandBytes, aggregatePoolBytes, operatorCeilingBytes, policyLimitBytes };
}

/**
 * The most admission could ever allow on this instance: the limits at the
 * gateway's own cgroup limit (or host RAM where it has none, and never above
 * host RAM). Admission's own ceiling is never above that limit, so caps sized
 * from this sit at or above every admitted pool and command. Used by the exec
 * scope caps; null when the host size is unknown.
 */
export function resolveExecScopeAdmissionEnvelope(params: {
  cfg?: PlayerOneConfig;
  limitBytes: number | null | undefined;
  totalMemoryBytes: number;
}): { aggregatePoolBytes: number; perCommandLimitBytes: number } | null {
  const total =
    Number.isFinite(params.totalMemoryBytes) && params.totalMemoryBytes > 0 ? params.totalMemoryBytes : null;
  const limit = validBytes(params.limitBytes) && params.limitBytes > 0 ? params.limitBytes : null;
  const ceilingBytes = limit !== null && total !== null ? Math.min(limit, total) : (limit ?? total);
  if (ceilingBytes === null) {
    return null;
  }
  const limits = resolveExecAdmissionLimits(resolveExecMemoryConfig(params.cfg), ceilingBytes);
  return {
    aggregatePoolBytes: Math.floor(limits.aggregatePoolBytes),
    perCommandLimitBytes: Math.floor(limits.policyLimitBytes),
  };
}

export function resolveExecMemoryAdmission(params: ExecMemoryAdmissionInput): ExecMemoryAdmission {
  const resolved = resolveExecMemoryConfig(params.cfg);
  const containerLimitBytes = params.containerLimitBytes;
  const containerWorkingSetBytes = params.containerWorkingSetBytes;
  if (
    !resolved.enabled ||
    !validBytes(containerLimitBytes) ||
    containerLimitBytes <= 0 ||
    !validBytes(containerWorkingSetBytes)
  ) {
    // Fail open when the real envelope is unknowable. Operators can still
    // provide an explicit command policy once a reliable limit is available.
    return { allowed: true, budget: null };
  }

  const reserveBytes = Math.max(resolved.minReserveMiB * MIB, containerLimitBytes * resolved.reserveFraction);
  const { perCommandBytes, aggregatePoolBytes, operatorCeilingBytes, policyLimitBytes } = resolveExecAdmissionLimits(
    resolved,
    containerLimitBytes,
  );
  const isSmallCommand =
    typeof params.requestedMemoryMiB === "number" && params.requestedMemoryMiB <= DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB;
  const openPoolBytes = aggregatePoolBytes + (isSmallCommand ? EXEC_SMALL_COMMAND_ALLOWANCE_MIB * MIB : 0);
  const aggregateRemainingBytes = Math.max(0, openPoolBytes - Math.max(0, params.activeReservedBytes));
  const safeHeadroomBytes = Math.max(0, containerLimitBytes - containerWorkingSetBytes - reserveBytes);
  const requestedCeilingBytes =
    typeof params.requestedMemoryMiB === "number" && Number.isFinite(params.requestedMemoryMiB)
      ? Math.floor(Math.max(DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB, params.requestedMemoryMiB)) * MIB
      : Number.POSITIVE_INFINITY;
  const policyAvailableBytes = Math.min(policyLimitBytes, requestedCeilingBytes);
  const availableBytes = Math.floor(
    Math.min(perCommandBytes, aggregateRemainingBytes, safeHeadroomBytes, operatorCeilingBytes, requestedCeilingBytes),
  );
  const minimumBytes = Number.isFinite(requestedCeilingBytes) ? requestedCeilingBytes : resolved.minMemoryMiB * MIB;
  if (availableBytes < minimumBytes) {
    const constraint = resolveAdmissionConstraint({
      activeReservedBytes: params.activeReservedBytes,
      aggregateRemainingBytes,
      safeHeadroomBytes,
      policyAvailableBytes,
      minimumBytes,
    });
    return {
      allowed: false,
      availableBytes,
      minimumBytes,
      activeReservedBytes: Math.max(0, params.activeReservedBytes),
      constraint,
      reason:
        `Command not started: ${mib(availableBytes)} MiB remains in Arc's protected exec ` +
        `budget, below the ${mib(minimumBytes)} MiB command minimum. ` +
        `${admissionConstraintNote({
          constraint,
          policyLimitBytes,
          activeReservedBytes: params.activeReservedBytes,
          aggregateRemainingBytes,
          aggregatePoolBytes,
          safeHeadroomBytes,
          containerLimitBytes,
          containerWorkingSetBytes,
          reserveBytes,
          minimumBytes,
        })} ` +
        smallerCommandHint(availableBytes) +
        "This is an admission limit, not a report of free system memory. " +
        `${admissionNextStep(constraint)} ` +
        "Wait for other commands to finish or reduce memory load, then try again.",
    };
  }

  const budgetMiB = Math.max(1, Math.floor(availableBytes / MIB));
  const derivedNodeHeapMiB = Math.max(128, budgetMiB - EXEC_NODE_HEADROOM_MIB);
  return {
    allowed: true,
    budget: {
      memoryLimitBytes: availableBytes,
      nodeHeapMiB: resolved.nodeHeapMiB ? Math.min(resolved.nodeHeapMiB, derivedNodeHeapMiB) : derivedNodeHeapMiB,
      sampleMilliseconds: resolved.sampleMilliseconds,
    },
  };
}

/**
 * The way out when a command needs less than the standard minimum (#99): the
 * budget that is left can still admit a command capped to fit it. Without
 * this the only choices were a refused standard command and the 128 MiB
 * lightweight cap, which no Node script fits.
 */
function smallerCommandHint(availableBytes: number): string {
  if (availableBytes < DEFAULT_EXEC_LIGHTWEIGHT_MEMORY_MIB * MIB) {
    return "";
  }
  const fits = mib(availableBytes);
  return `A command that fits in ${fits} MiB can start now with memoryMiB set to ${fits} or less. `;
}

/**
 * What the reader can actually do about the refusal, by cause. The pool is
 * instance-wide by design, so "your chat ran nothing heavy" is not evidence
 * of a defect (#724): the share is held by whichever chat started the
 * command, until it exits.
 */
function admissionNextStep(constraint: Exclude<ExecMemoryAdmissionConstraint, "cancelled">): string {
  if (constraint === "reservations") {
    return (
      "The pool is shared by every chat on this instance: a command another chat started keeps its share until it exits. " +
      "Run resource_status with refresh: true to see who holds it, then finish or stop that command (the process tool, " +
      "or the heal-exec-reservation skill) or wait for it."
    );
  }
  if (constraint === "measured-memory") {
    return (
      "This is real memory in use, not a reservation: stopping exec sessions frees nothing unless they hold it. " +
      "Load resource-guard to see what does, and reduce that load."
    );
  }
  if (constraint === "mixed") {
    return (
      "Run resource_status with refresh: true: it shows both the reservations other chats hold and the memory in use, " +
      "so you can see which one to act on."
    );
  }
  return "Check resources.exec in the configuration if this command genuinely needs more than the policy allows.";
}

const EXEC_MEMORY_RESERVATIONS_KEY = Symbol.for("player-one.execMemoryReservations");

type ExecMemoryReservation = {
  reservedBytes: number;
  createdAtMs: number;
  state: ExecMemoryReservationState;
  owner: ExecMemoryReservationOwner;
};

type ExecMemoryReservationStateStore = {
  reservations: Map<string, ExecMemoryReservation>;
  releaseGeneration?: number;
  releaseWaiters?: Set<() => void>;
};

const reservationState = resolveGlobalSingleton<ExecMemoryReservationStateStore>(EXEC_MEMORY_RESERVATIONS_KEY, () => ({
  reservations: new Map<string, ExecMemoryReservation>(),
  releaseGeneration: 0,
  releaseWaiters: new Set(),
}));

function currentReleaseGeneration(): number {
  return reservationState.releaseGeneration ?? 0;
}

function releaseWaiters(): Set<() => void> {
  reservationState.releaseWaiters ??= new Set();
  return reservationState.releaseWaiters;
}

function notifyExecMemoryReservationReleased(): void {
  reservationState.releaseGeneration = currentReleaseGeneration() + 1;
  const waiters = releaseWaiters();
  const pending = Array.from(waiters);
  waiters.clear();
  for (const wake of pending) {
    wake();
  }
}

function activeReservedBytes(): number {
  let total = 0;
  for (const reservation of reservationState.reservations.values()) {
    total += reservation.reservedBytes;
  }
  return total;
}

function boundedOwnerValue(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // oxlint-disable-next-line no-control-regex -- stripping C0 controls and DEL out of a log line is the point.
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return normalized ? normalized.slice(0, EXEC_MEMORY_RESERVATION_OWNER_MAX_LENGTH) : undefined;
}

function normalizeReservationOwner(owner: ExecMemoryReservationOwner | undefined): ExecMemoryReservationOwner {
  const pid = typeof owner?.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0 ? owner.pid : undefined;
  const normalized: ExecMemoryReservationOwner = {};
  const agentId = boundedOwnerValue(owner?.agentId);
  const sessionKey = boundedOwnerValue(owner?.sessionKey);
  const runId = boundedOwnerValue(owner?.runId);
  if (agentId) {
    normalized.agentId = agentId;
  }
  if (sessionKey) {
    normalized.sessionKey = sessionKey;
  }
  if (runId) {
    normalized.runId = runId;
  }
  if (pid) {
    normalized.pid = pid;
  }
  return normalized;
}

type ReservationRunRecord = Pick<RunRecord, "state" | "pid">;

export interface ExecMemoryReservationReconciliationOptions {
  nowMs?: number;
  getRunRecord?: (runId: string) => ReservationRunRecord | undefined;
  isProcessAlive?: (pid: number) => boolean;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Reclaim reservations only when the process supervisor has recorded a settled
 * run, a bound PID is demonstrably dead, or an unbound reservation outlives the
 * short spawn window. A live but unrecognised PID remains reserved fail-closed.
 */
export function reconcileExecMemoryReservations(options: ExecMemoryReservationReconciliationOptions = {}): {
  checkedAtMs: number;
  released: ExecMemoryReservationReconciliation[];
} {
  const checkedAtMs = options.nowMs ?? Date.now();
  const getRunRecord = options.getRunRecord ?? ((runId: string) => getProcessSupervisor().getRecord(runId));
  const checkProcessAlive = options.isProcessAlive ?? isProcessAlive;
  const released: ExecMemoryReservationReconciliation[] = [];

  for (const [reservationId, reservation] of reservationState.reservations) {
    const ageMs = Math.max(0, checkedAtMs - reservation.createdAtMs);
    const runId = reservation.owner.runId;
    if (!runId) {
      if (ageMs >= EXEC_MEMORY_RESERVATION_PENDING_TTL_MS) {
        reservationState.reservations.delete(reservationId);
        released.push({ reservationId, reason: "invalid" });
      }
      continue;
    }

    const run = getRunRecord(runId);
    if (run) {
      if (run.state === "exited") {
        reservationState.reservations.delete(reservationId);
        released.push({ reservationId, reason: "settled" });
        continue;
      }
      if (typeof run.pid === "number" && run.pid > 0) {
        reservation.owner.pid = run.pid;
      }
      reservation.state = "running";
      continue;
    }

    if (reservation.owner.pid && !checkProcessAlive(reservation.owner.pid)) {
      reservationState.reservations.delete(reservationId);
      released.push({ reservationId, reason: "orphaned" });
      continue;
    }
    if (!reservation.owner.pid && ageMs >= EXEC_MEMORY_RESERVATION_PENDING_TTL_MS) {
      reservationState.reservations.delete(reservationId);
      released.push({ reservationId, reason: "invalid" });
    }
  }

  if (released.length > 0) {
    notifyExecMemoryReservationReleased();
  }
  return { checkedAtMs, released };
}

export function getExecMemoryReservationDiagnostics(
  options: ExecMemoryReservationReconciliationOptions = {},
): ExecMemoryReservationDiagnostics {
  const reconciliation = reconcileExecMemoryReservations(options);
  const nowMs = reconciliation.checkedAtMs;
  const reservations = Array.from(reservationState.reservations.entries())
    .map(([reservationId, reservation]) => ({
      reservationId,
      reservedBytes: reservation.reservedBytes,
      createdAtMs: reservation.createdAtMs,
      ageMs: Math.max(0, nowMs - reservation.createdAtMs),
      state: reservation.state,
      owner: { ...reservation.owner },
    }))
    .toSorted((left, right) => left.createdAtMs - right.createdAtMs);
  return {
    reservationCount: reservations.length,
    activeReservedBytes: activeReservedBytes(),
    reservations,
    reconciliation,
  };
}

const RESERVATION_HOLDERS_LISTED = 5;

function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
  }
  return minutes >= 1 ? `${minutes}m` : `${Math.floor(ms / 1000)}s`;
}

/**
 * The reservations currently held, oldest first, as safe-to-display
 * ownership only (agent, session key, run, pid: never command text). Empty
 * string when nothing is held, so a measured-memory refusal gains no clause.
 */
function describeReservationHolders(nowMs = Date.now()): string {
  const rows = Array.from(reservationState.reservations.values()).toSorted((a, b) => a.createdAtMs - b.createdAtMs);
  if (rows.length === 0) {
    return "";
  }
  const listed = rows.slice(0, RESERVATION_HOLDERS_LISTED).map((reservation) => {
    const who = [
      reservation.owner.agentId ? `agent ${reservation.owner.agentId}` : null,
      reservation.owner.sessionKey ? `session ${reservation.owner.sessionKey}` : null,
      reservation.owner.pid ? `pid ${reservation.owner.pid}` : null,
    ]
      .filter((part): part is string => part !== null)
      .join(", ");
    return `${mib(reservation.reservedBytes)} MiB ${reservation.state} for ${formatAge(nowMs - reservation.createdAtMs)} (${who || "owner unknown"})`;
  });
  const more = rows.length > listed.length ? `, and ${rows.length - listed.length} more` : "";
  const total = rows.reduce((sum, reservation) => sum + reservation.reservedBytes, 0);
  return `Held now: ${rows.length} reservation(s) totalling ${mib(total)} MiB: ${listed.join("; ")}${more}.`;
}

/** Atomically decide and reserve from the shared command pool. JavaScript's
 * run-to-completion semantics make concurrent exec admissions serialize here,
 * before either child has had time to appear in cgroup measurements. */
export function reserveExecMemoryBudget(
  params: Omit<ExecMemoryAdmissionInput, "activeReservedBytes">,
  owner?: ExecMemoryReservationOwner,
): ExecMemoryAdmission {
  // A new admission is the critical recovery point: reclaim only reservations
  // that can be proven settled, orphaned or invalid before calculating capacity.
  reconcileExecMemoryReservations();
  const admission = resolveExecMemoryAdmission({
    ...params,
    activeReservedBytes: activeReservedBytes(),
  });
  if (!admission.allowed) {
    // The refusal names its holders. The pure admission above only knows a
    // byte count; this is the one place that also knows whose the bytes are,
    // and "0 MiB remains" without a holder is the report of #724.
    const holders = describeReservationHolders();
    return holders ? { ...admission, reason: `${admission.reason} ${holders}` } : admission;
  }
  if (!admission.budget) {
    return admission;
  }
  const reservationId = randomUUID();
  reservationState.reservations.set(reservationId, {
    reservedBytes: admission.budget.memoryLimitBytes,
    createdAtMs: Date.now(),
    state: "pending",
    owner: normalizeReservationOwner(owner),
  });
  return { ...admission, reservationId };
}

type ExecMemoryReservationWaitOutcome = "released" | "timeout" | "aborted";

function waitForExecMemoryReservationRelease(params: {
  observedGeneration: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<ExecMemoryReservationWaitOutcome> {
  if (params.signal?.aborted) {
    return Promise.resolve("aborted");
  }
  if (currentReleaseGeneration() !== params.observedGeneration) {
    return Promise.resolve("released");
  }
  if (params.timeoutMs <= 0) {
    return Promise.resolve("timeout");
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiters = releaseWaiters();
    const finish = (outcome: ExecMemoryReservationWaitOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      waiters.delete(onRelease);
      params.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onRelease = () => finish("released");
    const onAbort = () => finish("aborted");

    waiters.add(onRelease);
    params.signal?.addEventListener("abort", onAbort, { once: true });
    if (currentReleaseGeneration() !== params.observedGeneration) {
      finish("released");
      return;
    }
    if (params.signal?.aborted) {
      finish("aborted");
      return;
    }
    timer = setTimeout(() => finish("timeout"), params.timeoutMs);
  });
}

function cancelledExecMemoryAdmission(
  previous: Extract<ExecMemoryAdmission, { allowed: false }> | undefined,
  waitedMs: number,
): ExecMemoryAdmission {
  return {
    allowed: false,
    reason: "Command not started because the request was cancelled before exec admission.",
    availableBytes: previous?.availableBytes ?? 0,
    minimumBytes: previous?.minimumBytes ?? 0,
    activeReservedBytes: activeReservedBytes(),
    constraint: "cancelled",
    waitedMs,
  };
}

function timedOutExecMemoryAdmission(
  admission: Extract<ExecMemoryAdmission, { allowed: false }>,
  waitedMs: number,
  maxWaitMs: number,
): ExecMemoryAdmission {
  const waitLabel =
    maxWaitMs >= 1000 ? `${Math.ceil(maxWaitMs / 1000)} seconds` : `${Math.max(1, Math.ceil(maxWaitMs))} ms`;
  return {
    ...admission,
    waitedMs,
    reason:
      `Arc waited up to ${waitLabel} for active protected-exec reservations to release, ` +
      `but capacity did not become available. ${admission.reason} ` +
      "The command was never started. A later resource status can show fewer reservations " +
      "because it reports the current snapshot, not this earlier admission attempt. " +
      "Do not immediately repeat the unchanged command.",
  };
}

/**
 * Wait briefly for reservation-only contention before refusing a command.
 * The command itself is never started or retried here. Every wake-up performs
 * a fresh cgroup/config read and an atomic reservation attempt.
 */
export async function reserveExecMemoryBudgetWithWait(params: {
  readAdmissionInput: () => Omit<ExecMemoryAdmissionInput, "activeReservedBytes">;
  owner?: ExecMemoryReservationOwner;
  signal?: AbortSignal;
  maxWaitMs?: number;
}): Promise<ExecMemoryAdmission> {
  const startedAtMs = Date.now();
  const maxWaitMs = Math.max(
    0,
    Math.min(60_000, Math.floor(finiteNumber(params.maxWaitMs, DEFAULT_EXEC_MEMORY_ADMISSION_WAIT_MS))),
  );
  const deadlineMs = startedAtMs + maxWaitMs;
  let previous: Extract<ExecMemoryAdmission, { allowed: false }> | undefined;
  let waitedForRelease = false;
  let waitTimedOut = false;

  while (true) {
    const waitedMs = Math.max(0, Date.now() - startedAtMs);
    if (params.signal?.aborted) {
      return cancelledExecMemoryAdmission(previous, waitedMs);
    }

    const admission = reserveExecMemoryBudget(params.readAdmissionInput(), params.owner);
    if (admission.allowed) {
      return waitedForRelease ? { ...admission, waitedMs } : admission;
    }
    previous = admission;
    if (admission.constraint !== "reservations" || maxWaitMs === 0) {
      return waitedForRelease ? { ...admission, waitedMs } : admission;
    }
    if (waitTimedOut || Date.now() >= deadlineMs) {
      return timedOutExecMemoryAdmission(admission, waitedMs, maxWaitMs);
    }

    const observedGeneration = currentReleaseGeneration();
    waitedForRelease = true;
    const outcome = await waitForExecMemoryReservationRelease({
      observedGeneration,
      timeoutMs: Math.max(0, deadlineMs - Date.now()),
      signal: params.signal,
    });
    if (outcome === "aborted") {
      return cancelledExecMemoryAdmission(previous, Math.max(0, Date.now() - startedAtMs));
    }
    waitTimedOut = outcome === "timeout";
  }
}

/** Bind the pre-spawn reservation to the supervisor run that now owns it. */
export function bindExecMemoryReservation(
  reservationId: string | undefined,
  owner: Pick<ExecMemoryReservationOwner, "runId" | "pid">,
): boolean {
  if (!reservationId) {
    return false;
  }
  const reservation = reservationState.reservations.get(reservationId);
  if (!reservation) {
    return false;
  }
  reservation.owner = { ...reservation.owner, ...normalizeReservationOwner(owner) };
  reservation.state = reservation.owner.runId ? "running" : "pending";
  return true;
}

export function releaseExecMemoryReservation(reservationId: string | undefined): void {
  if (reservationId && reservationState.reservations.delete(reservationId)) {
    notifyExecMemoryReservationReleased();
  }
}

/** Ensure every terminal process outcome, including an aborted or failed run, releases its budget. */
export function releaseExecMemoryReservationWhenSettled(
  reservationId: string | undefined,
  settled: Promise<unknown>,
): void {
  void settled.then(
    () => releaseExecMemoryReservation(reservationId),
    () => releaseExecMemoryReservation(reservationId),
  );
}

export function resetExecMemoryReservationsForTests(): void {
  const changed = reservationState.reservations.size > 0 || releaseWaiters().size > 0;
  reservationState.reservations.clear();
  if (changed) {
    notifyExecMemoryReservationReleased();
  }
}

const NODE_HEAP_FLAG = /(?:^|\s)--max-old-space-size(?:=|\s+)\d+(?=\s|$)/g;

export function applyExecNodeHeap(env: Record<string, string>, nodeHeapMiB: number): void {
  const existing = env.NODE_OPTIONS ?? env.Node_Options ?? env.node_options ?? "";
  const preserved = existing.replace(NODE_HEAP_FLAG, " ").replace(/\s+/g, " ").trim();
  env.NODE_OPTIONS = [preserved, `--max-old-space-size=${Math.floor(nodeHeapMiB)}`].filter(Boolean).join(" ");
  delete env.Node_Options;
  delete env.node_options;
}
