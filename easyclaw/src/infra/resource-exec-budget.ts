import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "../config/config.js";
import { getProcessSupervisor, type RunRecord } from "../process/supervisor/index.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const MIB = 1024 * 1024;

export const DEFAULT_EXEC_MEMORY_FRACTION = 0.4;
export const DEFAULT_EXEC_AGGREGATE_MEMORY_FRACTION = 0.5;
export const DEFAULT_EXEC_RESERVE_FRACTION = 0.25;
export const DEFAULT_EXEC_MIN_RESERVE_MIB = 1024;
export const DEFAULT_EXEC_MEMORY_MIN_MIB = 384;
export const DEFAULT_EXEC_MEMORY_SAMPLE_MS = 500;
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

export type ExecMemoryAdmission =
  | {
      allowed: true;
      /** Null means protection is disabled or cgroup readings are unavailable. */
      budget: ExecMemoryBudget | null;
      reservationId?: string;
    }
  | {
      allowed: false;
      reason: string;
      availableBytes: number;
      minimumBytes: number;
    };

export interface ExecMemoryAdmissionInput {
  cfg?: OpenClawConfig;
  containerLimitBytes: number | null | undefined;
  containerWorkingSetBytes: number | null | undefined;
  activeReservedBytes: number;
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

export function resolveExecMemoryConfig(cfg?: OpenClawConfig): ResolvedExecMemoryConfig {
  const resources = (cfg as { resources?: Record<string, unknown> } | undefined)?.resources ?? {};
  const raw = (resources.exec ?? {}) as Record<string, unknown>;
  return {
    enabled: raw.enabled !== false,
    memoryFraction: Math.min(
      0.8,
      Math.max(0.05, finiteNumber(raw.memoryFraction, DEFAULT_EXEC_MEMORY_FRACTION)),
    ),
    aggregateMemoryFraction: Math.min(
      0.8,
      Math.max(
        0.1,
        finiteNumber(raw.aggregateMemoryFraction, DEFAULT_EXEC_AGGREGATE_MEMORY_FRACTION),
      ),
    ),
    reserveFraction: Math.min(
      0.8,
      Math.max(0.1, finiteNumber(raw.reserveFraction, DEFAULT_EXEC_RESERVE_FRACTION)),
    ),
    minReserveMiB: Math.floor(
      Math.min(
        65_536,
        Math.max(128, finiteNumber(raw.minReserveMiB, DEFAULT_EXEC_MIN_RESERVE_MIB)),
      ),
    ),
    minMemoryMiB: Math.floor(
      Math.min(65_536, Math.max(128, finiteNumber(raw.minMemoryMiB, DEFAULT_EXEC_MEMORY_MIN_MIB))),
    ),
    maxMemoryMiB: optionalMiB(raw.maxMemoryMiB),
    nodeHeapMiB: optionalMiB(raw.nodeHeapMiB),
    sampleMilliseconds: Math.floor(
      Math.min(
        5000,
        Math.max(100, finiteNumber(raw.sampleMilliseconds, DEFAULT_EXEC_MEMORY_SAMPLE_MS)),
      ),
    ),
  };
}

function validBytes(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function mib(bytes: number): number {
  return Math.max(0, Math.floor(bytes / MIB));
}

function admissionConstraintNote(params: {
  aggregateRemainingBytes: number;
  safeHeadroomBytes: number;
  minimumBytes: number;
}): string {
  const reservationsConstrain = params.aggregateRemainingBytes < params.minimumBytes;
  const measuredMemoryConstrains = params.safeHeadroomBytes < params.minimumBytes;
  if (reservationsConstrain && measuredMemoryConstrains) {
    return "Both measured cgroup memory and active protected-exec reservations consume the budget.";
  }
  if (reservationsConstrain) {
    return "Active protected-exec reservations consume the remaining shared budget.";
  }
  if (measuredMemoryConstrains) {
    return "Measured cgroup memory leaves insufficient protected headroom.";
  }
  return "The configured per-command protected-exec policy limits this command.";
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

  const reserveBytes = Math.max(
    resolved.minReserveMiB * MIB,
    containerLimitBytes * resolved.reserveFraction,
  );
  const perCommandBytes = containerLimitBytes * resolved.memoryFraction;
  const aggregateRemainingBytes = Math.max(
    0,
    containerLimitBytes * resolved.aggregateMemoryFraction -
      Math.max(0, params.activeReservedBytes),
  );
  const safeHeadroomBytes = Math.max(
    0,
    containerLimitBytes - containerWorkingSetBytes - reserveBytes,
  );
  const operatorCeilingBytes = resolved.maxMemoryMiB
    ? resolved.maxMemoryMiB * MIB
    : Number.POSITIVE_INFINITY;
  const availableBytes = Math.floor(
    Math.min(perCommandBytes, aggregateRemainingBytes, safeHeadroomBytes, operatorCeilingBytes),
  );
  const minimumBytes = resolved.minMemoryMiB * MIB;
  if (availableBytes < minimumBytes) {
    return {
      allowed: false,
      availableBytes,
      minimumBytes,
      reason:
        `Command not started: ${mib(availableBytes)} MiB remains in Easy's protected exec ` +
        `budget, below the ${resolved.minMemoryMiB} MiB command minimum. ` +
        `${admissionConstraintNote({ aggregateRemainingBytes, safeHeadroomBytes, minimumBytes })} ` +
        "This is an admission limit, not a report of free system memory. " +
        "Wait for other commands to finish or reduce memory load, then try again.",
    };
  }

  const budgetMiB = Math.max(1, Math.floor(availableBytes / MIB));
  const derivedNodeHeapMiB = Math.max(128, budgetMiB - EXEC_NODE_HEADROOM_MIB);
  return {
    allowed: true,
    budget: {
      memoryLimitBytes: availableBytes,
      nodeHeapMiB: resolved.nodeHeapMiB
        ? Math.min(resolved.nodeHeapMiB, derivedNodeHeapMiB)
        : derivedNodeHeapMiB,
      sampleMilliseconds: resolved.sampleMilliseconds,
    },
  };
}

const EXEC_MEMORY_RESERVATIONS_KEY = Symbol.for("openclaw.execMemoryReservations");

type ExecMemoryReservation = {
  reservedBytes: number;
  createdAtMs: number;
  state: ExecMemoryReservationState;
  owner: ExecMemoryReservationOwner;
};

const reservationState = resolveGlobalSingleton(EXEC_MEMORY_RESERVATIONS_KEY, () => ({
  reservations: new Map<string, ExecMemoryReservation>(),
}));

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
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return normalized ? normalized.slice(0, EXEC_MEMORY_RESERVATION_OWNER_MAX_LENGTH) : undefined;
}

function normalizeReservationOwner(
  owner: ExecMemoryReservationOwner | undefined,
): ExecMemoryReservationOwner {
  const pid =
    typeof owner?.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0
      ? owner.pid
      : undefined;
  const normalized: ExecMemoryReservationOwner = {};
  const agentId = boundedOwnerValue(owner?.agentId);
  const sessionKey = boundedOwnerValue(owner?.sessionKey);
  const runId = boundedOwnerValue(owner?.runId);
  if (agentId) normalized.agentId = agentId;
  if (sessionKey) normalized.sessionKey = sessionKey;
  if (runId) normalized.runId = runId;
  if (pid) normalized.pid = pid;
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
export function reconcileExecMemoryReservations(
  options: ExecMemoryReservationReconciliationOptions = {},
): { checkedAtMs: number; released: ExecMemoryReservationReconciliation[] } {
  const checkedAtMs = options.nowMs ?? Date.now();
  const getRunRecord =
    options.getRunRecord ?? ((runId: string) => getProcessSupervisor().getRecord(runId));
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
    .sort((left, right) => left.createdAtMs - right.createdAtMs);
  return {
    reservationCount: reservations.length,
    activeReservedBytes: activeReservedBytes(),
    reservations,
    reconciliation,
  };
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
  if (!admission.allowed || !admission.budget) {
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
  if (reservationId) {
    reservationState.reservations.delete(reservationId);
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
  reservationState.reservations.clear();
}

const NODE_HEAP_FLAG = /(?:^|\s)--max-old-space-size(?:=|\s+)\d+(?=\s|$)/g;

export function applyExecNodeHeap(env: Record<string, string>, nodeHeapMiB: number): void {
  const existing = env.NODE_OPTIONS ?? env.Node_Options ?? env.node_options ?? "";
  const preserved = existing.replace(NODE_HEAP_FLAG, " ").replace(/\s+/g, " ").trim();
  env.NODE_OPTIONS = [preserved, `--max-old-space-size=${Math.floor(nodeHeapMiB)}`]
    .filter(Boolean)
    .join(" ");
  delete env.Node_Options;
  delete env.node_options;
}
