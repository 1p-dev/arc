import type { ChildProcess } from "node:child_process";

// Browsers we asked to stop. An exit outside this set is the browser dying on
// its own, which is the case worth the reader's attention.
const stopRequestedProcesses = new WeakSet<ChildProcess>();

export function markManagedBrowserStopRequested(proc: ChildProcess): void {
  stopRequestedProcesses.add(proc);
}

export function isManagedBrowserStopRequested(proc: ChildProcess): boolean {
  return stopRequestedProcesses.has(proc);
}
