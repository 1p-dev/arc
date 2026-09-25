export type VitestFileDuration = {
  file: string;
  durationMs: number;
  testCount: number;
};

/** The parts of a Vitest JSON report this reads; each field is checked before use. */
export type VitestJsonReport = {
  testResults?: Array<{
    name?: unknown;
    startTime?: unknown;
    endTime?: unknown;
    assertionResults?: unknown;
  }>;
};

export function normalizeTrackedRepoPath(value: unknown): string;
export function tryReadJsonFile(filePath: string, fallback: unknown): unknown;
export function collectVitestFileDurations(
  report: VitestJsonReport,
  normalizeFile?: (value: string) => string,
): VitestFileDuration[];
