import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createAsyncLock, writeJsonAtomic } from "./json-files.js";

/**
 * Development Testing injection for CPU throttling (#432), the mirror of the
 * disk override.
 *
 * It exists because the CPU posture ladder cannot otherwise be exercised on a
 * live gateway. Reaching the escalation thresholds needs demand well beyond
 * the cgroup quota, which starves the gateway's own cgroup -- and #223's
 * incident record shows where that ends: a process that "died uncleanly,
 * plausibly a probe kill under starvation". Proving the ladder works must not
 * risk the outage the ladder exists to prevent.
 *
 * SAFETY: the injected value joins the real reading with max(), never
 * replaces it, so a simulation can only ever make the instance look WORSE.
 * There is no combination of override values that hides genuine throttling,
 * which is the same property the disk override gets from keeping
 * worst-mount evaluation authoritative.
 *
 * Unlike disk, clearing needs no drain: the CPU tracker owns its own
 * hysteresis and de-escalates on the normal schedule once real readings
 * return. Nothing latches, so nothing needs releasing.
 */

export const CPU_TEST_OVERRIDE_FILENAME = "cpu-test-override.json";

interface PersistedCpuTestOverride {
  v: 1;
  throttledPercent: number;
  updatedAtMs: number;
}

export interface CpuTestOverrideStatus {
  active: boolean;
  /** The persisted simulated throttling percentage; null when inactive. */
  throttledPercent: number | null;
  updatedAtMs: number | null;
}

const CPU_TEST_OVERRIDE_STATE_KEY = Symbol.for("openclaw.cpuTestOverrideState");
const sharedState = resolveGlobalSingleton<{ value: PersistedCpuTestOverride | null }>(
  CPU_TEST_OVERRIDE_STATE_KEY,
  () => ({ value: null }),
);
const withLock = createAsyncLock();

function resolveOverridePath(stateDir?: string): string {
  return path.join(stateDir ?? resolveStateDir(), "resource-monitor", CPU_TEST_OVERRIDE_FILENAME);
}

function normalizeThrottledPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    return null;
  }
  return Math.round(value * 100) / 100;
}

function parsePersisted(value: unknown): PersistedCpuTestOverride | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Partial<PersistedCpuTestOverride>;
  const throttledPercent = normalizeThrottledPercent(raw.throttledPercent);
  if (raw.v !== 1 || throttledPercent === null) {
    return null;
  }
  return {
    v: 1,
    throttledPercent,
    updatedAtMs:
      typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : 0,
  };
}

/** Load the persisted value before the monitor takes its first sample. */
export function loadCpuTestOverrideSync(stateDir?: string): CpuTestOverrideStatus {
  const filePath = resolveOverridePath(stateDir);
  let value: PersistedCpuTestOverride | null = null;
  try {
    value = parsePersisted(JSON.parse(fsSync.readFileSync(filePath, "utf8")) as unknown);
  } catch {
    value = null;
  }
  sharedState.value = value;
  return getCpuTestOverrideStatus();
}

export function getCpuTestOverrideStatus(): CpuTestOverrideStatus {
  return {
    active: sharedState.value !== null,
    throttledPercent: sharedState.value?.throttledPercent ?? null,
    updatedAtMs: sharedState.value?.updatedAtMs ?? null,
  };
}

export async function setCpuTestOverride(
  throttledPercent: number,
  options?: { stateDir?: string; nowMs?: number },
): Promise<CpuTestOverrideStatus> {
  const normalized = normalizeThrottledPercent(throttledPercent);
  if (normalized === null) {
    throw new RangeError("throttledPercent must be a finite number from 0 to 100");
  }
  const filePath = resolveOverridePath(options?.stateDir);
  return await withLock(async () => {
    const next: PersistedCpuTestOverride = {
      v: 1,
      throttledPercent: normalized,
      updatedAtMs: options?.nowMs ?? Date.now(),
    };
    await writeJsonAtomic(filePath, next, { trailingNewline: true });
    sharedState.value = next;
    return getCpuTestOverrideStatus();
  });
}

export async function clearCpuTestOverride(options?: {
  stateDir?: string;
}): Promise<CpuTestOverrideStatus> {
  const filePath = resolveOverridePath(options?.stateDir);
  return await withLock(async () => {
    await fs.rm(filePath, { force: true });
    sharedState.value = null;
    return getCpuTestOverrideStatus();
  });
}

/**
 * Join the injected value with the real reading. Returns the real value
 * untouched when no override is active, and never returns less than the real
 * value, so an injection cannot mask genuine throttling.
 *
 * A null real reading (no quota, or the first sample of a run) with an active
 * override yields the injected value: simulating a throttled container on an
 * unquota'd dev box is the main reason this exists.
 */
export function applyCpuTestOverride(realThrottledPercent: number | null): number | null {
  const injected = sharedState.value?.throttledPercent ?? null;
  if (injected === null) {
    return realThrottledPercent;
  }
  return realThrottledPercent === null ? injected : Math.max(realThrottledPercent, injected);
}

export function resetCpuTestOverrideForTests(): void {
  sharedState.value = null;
}
