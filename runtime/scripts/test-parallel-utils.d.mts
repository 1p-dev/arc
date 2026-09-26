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
