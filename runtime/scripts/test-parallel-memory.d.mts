export type CompletedTestFileLine = {
  file: string;
  durationMs: number | null;
};

export type MemoryTraceSummary = {
  lane: string;
  files: number;
  peakRssKb: number;
  totalDeltaKb: number;
  peakAt: string;
  top: Array<{ file: string; deltaKb: number }>;
};

export function parseMemoryValueKb(rawValue: string): number | null;
export function parseCompletedTestFileLines(text: string): CompletedTestFileLine[];
export function parseMemoryTraceSummaryLines(text: string): MemoryTraceSummary[];
