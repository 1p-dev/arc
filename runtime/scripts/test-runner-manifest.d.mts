export const behaviorManifestPath: string;
export const unitTimingManifestPath: string;
export const unitMemoryHotspotManifestPath: string;

export type TestRunnerManifestEntry = {
  file: string;
  reason: string;
};

export type TestRunnerBehavior = {
  base: { threadPinned: TestRunnerManifestEntry[] };
  channels: { isolated: TestRunnerManifestEntry[]; isolatedPrefixes: string[] };
  extensions: { isolated: TestRunnerManifestEntry[] };
  unit: { isolated: TestRunnerManifestEntry[]; threadPinned: TestRunnerManifestEntry[] };
};

export type UnitTimings = {
  defaultDurationMs: number;
  files: Record<string, { durationMs: number; testCount?: number }>;
};

export type UnitMemoryHotspots = {
  files: Record<string, { deltaKb: number; sources?: string[] }>;
};

export function loadTestRunnerBehavior(): TestRunnerBehavior;
export function selectTimedHeavyFiles(params: {
  candidates: string[];
  limit: number;
  minDurationMs: number;
  exclude?: Set<string>;
  timings: UnitTimings;
}): string[];
export function selectMemoryHeavyFiles(params: {
  candidates: string[];
  limit: number;
  minDeltaKb: number;
  exclude?: Set<string>;
  hotspots: UnitMemoryHotspots;
}): string[];
export function selectUnitHeavyFileGroups(params: {
  candidates: string[];
  behaviorOverrides?: Set<string>;
  timedLimit: number;
  timedMinDurationMs: number;
  memoryLimit: number;
  memoryMinDeltaKb: number;
  timings: UnitTimings;
  hotspots: UnitMemoryHotspots;
}): { memoryHeavyFiles: string[]; timedHeavyFiles: string[] };
export function packFilesByDuration(
  files: string[],
  bucketCount: number,
  estimateDurationMs: (file: string) => number,
): string[][];
export function dedupeFilesPreserveOrder(files: string[], exclude?: Set<string>): string[];
