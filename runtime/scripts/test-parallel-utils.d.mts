export type WorkerBudget = {
  unit: number;
  unitIsolated: number;
  extensions: number;
  gateway: number;
  /** Set only by profiles that measured the channels sub-lane apart from `unit`. */
  channels?: number;
};

export function appendCapturedOutput(current: string, chunk: string, limit?: number): string;
export function hasFatalTestRunOutput(output: string): boolean;
export function resolveTestRunExitCode(params: {
  code: number | null;
  signal: string | null;
  output: string;
  fatalSeen?: boolean;
  childError?: unknown;
}): number;
export function formatSubLanePlanLine(entries: Array<{ name?: string }>): string;
export function resolveDefaultWorkerBudget(params: {
  testProfile: string;
  isMacMiniProfile?: boolean;
  highMemLocalHost?: boolean;
  lowMemLocalHost?: boolean;
  localWorkers: number;
}): WorkerBudget;
export function resolveMaxWorkersForRun(
  name: string,
  options: {
    budget: WorkerBudget;
    resolvedOverride?: number | null;
    isCI?: boolean;
    isMacOS?: boolean;
  },
): number | null;
export type EntryShardPlan = { skip: boolean; runs: string[][] };
export function planEntryShards(params: {
  explicitFilterCount: number | null;
  assignedShard: number | null | undefined;
  shardCount: number;
  shardIndex: number | null;
}): EntryShardPlan;
export function entrySelectionKey(entry: { name: string }, index: number): string;
export function applyTestSelection<T extends { name: string }>(
  entries: T[],
  selection: unknown,
): { run: Array<T & { selectedFiles: string[] }>; skipped: T[]; unknownKeys: string[] };
