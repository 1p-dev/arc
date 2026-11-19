/**
 * Which repository rule files each session has already been pointed to.
 *
 * Kept per session and per file, not per repository: a session first pointed to
 * a repository's root `AGENTS.md` must still be pointed to `ui/AGENTS.md` the
 * first time it works in `ui/`. In memory only, so a gateway restart points a
 * session once more, which is accepted.
 *
 * A compaction forgets the session's set (`forgetRepoRulesTold`): the summary
 * keeps neither the line nor what the agent read, so its next command in the
 * repository brings the line again, on purpose.
 *
 * No imports, so the compaction paths can clear it without loading the rest of
 * the feature.
 */

/** Sessions kept before the oldest is dropped; a dropped session is told again, which is harmless. */
const MAX_SESSIONS = 2_000;

const toldBySession = new Map<string, Set<string>>();

/**
 * The files of `files` this session has not been pointed to on `where` (the
 * gateway host, or one paired computer), now marked as told.
 */
export function takeUntoldRuleFiles(params: {
  sessionKey: string;
  where: string;
  files: readonly string[];
}): string[] {
  let told = toldBySession.get(params.sessionKey);
  if (!told) {
    told = new Set();
    toldBySession.set(params.sessionKey, told);
    if (toldBySession.size > MAX_SESSIONS) {
      const oldest = toldBySession.keys().next().value;
      if (oldest !== undefined) {
        toldBySession.delete(oldest);
      }
    }
  }
  const untold: string[] = [];
  for (const file of params.files) {
    const key = `${params.where}\0${file}`;
    if (!told.has(key)) {
      told.add(key);
      untold.push(file);
    }
  }
  return untold;
}

/** The session compacted: point it to every rule file again. */
export function forgetRepoRulesTold(sessionKey: string | undefined): void {
  if (sessionKey) {
    toldBySession.delete(sessionKey);
  }
}

export function resetRepoRulesToldForTests(): void {
  toldBySession.clear();
}
