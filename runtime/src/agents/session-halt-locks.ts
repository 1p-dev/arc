/**
 * The locks the sessions of a halted branch still wait for (`session-branch-halt.ts`): every queue they are in, and
 * every grant whose turn has not started, which would put its session back in the queue and start it later.
 *
 * Two passes. A grant that is given up serves the next in line, which must not be another session of the same halt, so
 * all of them leave their queues first.
 */

export type HaltLockDeps = {
  /**
   * Take the session out of every lock queue it waits in, with no notice to
   * it; its held claims stay. The resources it left.
   */
  leaveLockQueues: (sessionKey: string) => Promise<string[]>;
  /** Give up the locks it was granted whose turn has not started, with no notice to it. The resources it gave up. */
  giveUpUnstartedLocks: (sessionKey: string) => Promise<string[]>;
};

/** Each session's resources, for those that waited for any. One that cannot be read is reported and does not stop the rest. */
export async function leaveLocksOfHaltedSessions(
  sessionKeys: readonly string[],
  deps: HaltLockDeps,
  onFailed: (sessionKey: string, error: unknown) => void,
): Promise<Map<string, string[]>> {
  const left = new Map<string, string[]>();
  for (const step of [deps.leaveLockQueues, deps.giveUpUnstartedLocks]) {
    for (const key of sessionKeys) {
      // A turn of the event loop per session: a session with no lock settles without yielding.
      await new Promise((resolve) => setImmediate(resolve));
      try {
        const resources = await step(key);
        if (resources.length > 0) {
          left.set(key, [...new Set([...(left.get(key) ?? []), ...resources])]);
        }
      } catch (error) {
        onFailed(key, error);
      }
    }
  }
  return left;
}
