import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createAsyncLock, writeJsonAtomic } from "./json-files.js";
import type { DiskMountSample } from "./resource-disk.js";

export const DISK_TEST_OVERRIDE_MOUNT_PATH = "development-testing://disk-space-override";
export const DISK_TEST_OVERRIDE_FILENAME = "disk-test-override.json";

const TEST_MOUNT_TOTAL_BYTES = 100 * 1024 ** 3;

interface PersistedDiskTestOverride {
  v: 1;
  freePercent: number;
  updatedAtMs: number;
}

export interface DiskTestOverrideStatus {
  active: boolean;
  /** The persisted simulated value. Null while an already-cleared value drains from the latch. */
  freePercent: number | null;
  updatedAtMs: number | null;
  /** True only while a cleared synthetic mount supplies healthy recovery samples. */
  clearing: boolean;
}

interface DiskTestOverrideState {
  value: PersistedDiskTestOverride | null;
  clearing: boolean;
}

const DISK_TEST_OVERRIDE_STATE_KEY = Symbol.for("openclaw.diskTestOverrideState");
const sharedState = resolveGlobalSingleton<DiskTestOverrideState>(
  DISK_TEST_OVERRIDE_STATE_KEY,
  () => ({ value: null, clearing: false }),
);
const withLock = createAsyncLock();

function resolveOverridePath(stateDir?: string): string {
  return path.join(stateDir ?? resolveStateDir(), "resource-monitor", DISK_TEST_OVERRIDE_FILENAME);
}

function normalizeFreePercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    return null;
  }
  return Math.round(value * 100) / 100;
}

function parsePersisted(value: unknown): PersistedDiskTestOverride | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Partial<PersistedDiskTestOverride>;
  const freePercent = normalizeFreePercent(raw.freePercent);
  if (raw.v !== 1 || freePercent === null) {
    return null;
  }
  return {
    v: 1,
    freePercent,
    updatedAtMs:
      typeof raw.updatedAtMs === "number" && Number.isFinite(raw.updatedAtMs) ? raw.updatedAtMs : 0,
  };
}

/** Load the persistent test value before the monitor takes its first sample. */
export function loadDiskTestOverrideSync(stateDir?: string): DiskTestOverrideStatus {
  const filePath = resolveOverridePath(stateDir);
  let value: PersistedDiskTestOverride | null = null;
  try {
    value = parsePersisted(JSON.parse(fsSync.readFileSync(filePath, "utf8")) as unknown);
  } catch {
    value = null;
  }
  sharedState.value = value;
  sharedState.clearing = false;
  return getDiskTestOverrideStatus();
}

export function getDiskTestOverrideStatus(): DiskTestOverrideStatus {
  return {
    active: sharedState.value !== null,
    freePercent: sharedState.value?.freePercent ?? null,
    updatedAtMs: sharedState.value?.updatedAtMs ?? null,
    clearing: sharedState.clearing,
  };
}

export async function setDiskTestOverride(
  freePercent: number,
  options?: { stateDir?: string; nowMs?: number },
): Promise<DiskTestOverrideStatus> {
  const normalized = normalizeFreePercent(freePercent);
  if (normalized === null) {
    throw new RangeError("freePercent must be a finite number from 0 to 100");
  }
  const filePath = resolveOverridePath(options?.stateDir);
  return await withLock(async () => {
    const next: PersistedDiskTestOverride = {
      v: 1,
      freePercent: normalized,
      updatedAtMs: options?.nowMs ?? Date.now(),
    };
    await writeJsonAtomic(filePath, next, { trailingNewline: true });
    sharedState.value = next;
    sharedState.clearing = false;
    return getDiskTestOverrideStatus();
  });
}

/**
 * Remove the persisted value. If its synthetic mount participates in an
 * active safeguard episode, keep an in-memory 100%-free sample just long
 * enough for the normal two-sample recovery rule to release that episode.
 */
export async function clearDiskTestOverride(options?: {
  stateDir?: string;
  holdForSafeguardRecovery?: boolean;
}): Promise<DiskTestOverrideStatus> {
  const filePath = resolveOverridePath(options?.stateDir);
  return await withLock(async () => {
    await fs.rm(filePath, { force: true });
    sharedState.value = null;
    sharedState.clearing = options?.holdForSafeguardRecovery === true;
    return getDiskTestOverrideStatus();
  });
}

/** Drop the healthy tombstone after the latch has consumed its recovery samples. */
export function completeDiskTestOverrideRecovery(): void {
  sharedState.clearing = false;
}

/** Add this sample to real statfs readings; worst-mount evaluation remains authoritative. */
export function getDiskTestOverrideMount(): DiskMountSample | null {
  const freePercent = sharedState.value?.freePercent ?? (sharedState.clearing ? 100 : null);
  if (freePercent === null) {
    return null;
  }
  const freeBytes = Math.round((freePercent / 100) * TEST_MOUNT_TOTAL_BYTES);
  return {
    path: DISK_TEST_OVERRIDE_MOUNT_PATH,
    label: "development test override",
    totalBytes: TEST_MOUNT_TOTAL_BYTES,
    freeBytes,
    fraction: 1 - freeBytes / TEST_MOUNT_TOTAL_BYTES,
  };
}

export function resetDiskTestOverrideForTests(): void {
  sharedState.value = null;
  sharedState.clearing = false;
}
