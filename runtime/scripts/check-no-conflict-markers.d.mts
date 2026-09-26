export type ConflictMarkerViolation = {
  filePath: string;
  lines: number[];
};

export function findConflictMarkerLines(content: string): number[];
export function listTrackedFiles(cwd?: string): string[];
export function findConflictMarkersInFiles(
  filePaths: string[],
  readFile?: (filePath: string) => Buffer | string,
): ConflictMarkerViolation[];
