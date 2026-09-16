/**
 * The tab a job page opens on, remembered per job.
 *
 * A bare `/jobs/<id>` landing restores the tab the person last chose. Team is
 * where the page opens anyway, so remembering it says nothing: the browser
 * filled with `oc:jobs:tab:<job id>` entries reading "Team", one per job ever
 * opened (operator, 2026-09-16). Only a tab that differs from the default is
 * worth a key, and an entry already holding the default is cleared as it is
 * read.
 */

/** The tab a job page opens on when nothing says otherwise. */
export const JOBS_DEFAULT_TAB = "Team";

export function jobsTabStorageKey(jobId: string): string {
  return `oc:jobs:tab:${jobId}`;
}

/** The Coordinator tab was renamed Team; old entries still name it. */
function normaliseTab(tab: string): string {
  return tab === "Coordinator" ? JOBS_DEFAULT_TAB : tab;
}

/**
 * The remembered tab, or null when there is nothing to restore -- no entry, an
 * entry naming the default, or a browser that refuses storage.
 */
export function readJobsTab(jobId: string): string | null {
  const key = jobsTabStorageKey(jobId);
  try {
    const stored = localStorage.getItem(key);
    if (!stored) return null;
    const tab = normaliseTab(stored);
    if (tab === JOBS_DEFAULT_TAB) {
      localStorage.removeItem(key);
      return null;
    }
    return tab;
  } catch {
    return null;
  }
}

/** Remembers a tab, and forgets the job entirely when it is the default. */
export function writeJobsTab(jobId: string, tab: string): void {
  const key = jobsTabStorageKey(jobId);
  try {
    if (normaliseTab(tab) === JOBS_DEFAULT_TAB) localStorage.removeItem(key);
    else localStorage.setItem(key, tab);
  } catch { /* ignore */ }
}

/**
 * One pass over every remembered job tab, dropping the entries that only name
 * the default. The per-job read above cleans an entry when that job's page is
 * opened; jobs never opened again would keep their entries forever (operator,
 * 2026-09-16: "jobs still remain"). Runs once when the jobs page mounts.
 */
export function sweepJobsTabStorage(): number {
  const prefix = jobsTabStorageKey("");
  let removed = 0;
  try {
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const stored = localStorage.getItem(key);
      if (!stored || normaliseTab(stored) === JOBS_DEFAULT_TAB) stale.push(key);
    }
    for (const key of stale) {
      localStorage.removeItem(key);
      removed += 1;
    }
  } catch { /* ignore */ }
  return removed;
}
