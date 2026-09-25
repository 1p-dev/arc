export type ThreadCandidateArgs = {
  config: string;
  limit: number;
  minDurationMs: number;
  minGainMs: number;
  minGainPct: number;
  json: boolean;
  files: string[];
};

export type ThreadBenchmarkRun = {
  exitCode: number;
  elapsedMs: number;
  stderr: string;
  stdout: string;
};

export type ThreadCandidateBehaviorEntry = { file: string };

export function parseArgs(argv: string[]): ThreadCandidateArgs;
export function getExistingThreadCandidateExclusions(behavior: {
  base?: {
    threadPinned?: ThreadCandidateBehaviorEntry[];
    threadSingleton?: ThreadCandidateBehaviorEntry[];
  };
  unit?: {
    isolated?: ThreadCandidateBehaviorEntry[];
    threadPinned?: ThreadCandidateBehaviorEntry[];
    threadSingleton?: ThreadCandidateBehaviorEntry[];
  };
}): Set<string>;
export function selectThreadCandidateFiles(params: {
  files: string[];
  timings: { files: Record<string, { durationMs: number }> };
  exclude?: Set<string>;
  limit: number;
  minDurationMs: number;
  includeUnknownDuration?: boolean;
}): string[];
export function summarizeThreadBenchmark(params: {
  file: string;
  forks: ThreadBenchmarkRun;
  threads: ThreadBenchmarkRun;
  minGainMs: number;
  minGainPct: number;
}): {
  file: string;
  forks: ThreadBenchmarkRun;
  threads: ThreadBenchmarkRun;
  gainMs: number;
  gainPct: number;
  recommended: boolean;
};
