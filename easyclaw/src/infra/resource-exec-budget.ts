import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "../config/config.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const MIB = 1024 * 1024;

export const DEFAULT_EXEC_MEMORY_FRACTION = 0.4;
export const DEFAULT_EXEC_AGGREGATE_MEMORY_FRACTION = 0.5;
export const DEFAULT_EXEC_RESERVE_FRACTION = 0.25;
export const DEFAULT_EXEC_MIN_RESERVE_MIB = 1024;
export const DEFAULT_EXEC_MEMORY_MIN_MIB = 384;
export const DEFAULT_EXEC_MEMORY_SAMPLE_MS = 500;
const EXEC_NODE_HEADROOM_MIB = 256;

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
const reservationState = resolveGlobalSingleton(EXEC_MEMORY_RESERVATIONS_KEY, () => ({
  reservations: new Map<string, number>(),
}));

function activeReservedBytes(): number {
  let total = 0;
  for (const bytes of reservationState.reservations.values()) {
    total += bytes;
  }
  return total;
}

/** Atomically decide and reserve from the shared command pool. JavaScript's
 * run-to-completion semantics make concurrent exec admissions serialize here,
 * before either child has had time to appear in cgroup measurements. */
export function reserveExecMemoryBudget(
  params: Omit<ExecMemoryAdmissionInput, "activeReservedBytes">,
): ExecMemoryAdmission {
  const admission = resolveExecMemoryAdmission({
    ...params,
    activeReservedBytes: activeReservedBytes(),
  });
  if (!admission.allowed || !admission.budget) {
    return admission;
  }
  const reservationId = randomUUID();
  reservationState.reservations.set(reservationId, admission.budget.memoryLimitBytes);
  return { ...admission, reservationId };
}

export function releaseExecMemoryReservation(reservationId: string | undefined): void {
  if (reservationId) {
    reservationState.reservations.delete(reservationId);
  }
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
