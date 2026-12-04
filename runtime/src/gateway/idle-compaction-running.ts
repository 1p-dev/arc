import { setIdleCompactionTurnObserver } from "../agents/compaction-idle-turns.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { IdleCompactionChecks, IdleCompactionFailure, IdleCompactionTimer } from "./idle-compaction.js";

// The gateway's own idle timer (gateway/idle-compaction.ts), once it has
// started one: what reaches it from outside the turns. The read shows its
// checks, and a change to a session's compaction settings or to the
// configuration's default re-plans its checks at once, so switching idle on
// arms a chat that is already idle and over its threshold, switching it off
// cancels an armed check, and a new percent re-times or cancels one, none of
// them waiting for the chat's next turn.

const log = createSubsystemLogger("compaction/idle");

const running = resolveGlobalSingleton(Symbol.for("player-one.idleCompactionTimer"), () => ({
  timer: undefined as IdleCompactionTimer | undefined,
}));

/** Makes the timer the gateway's: turns reach it and the read shows its checks. Returns what stops it. */
export function installIdleCompactionTimer(timer: IdleCompactionTimer): () => void {
  running.timer?.stop();
  running.timer = timer;
  const clearObserver = setIdleCompactionTurnObserver(timer.observer);
  return () => {
    clearObserver();
    timer.stop();
    if (running.timer === timer) {
      running.timer = undefined;
    }
  };
}

/** The next and last idle check of a session under any of its keys, for `sessions.compaction.get`. */
export function readIdleCompactionChecks(sessionKeys: readonly string[]): IdleCompactionChecks {
  const timer = running.timer;
  if (!timer) {
    return {};
  }
  let found: IdleCompactionChecks = {};
  for (const key of sessionKeys) {
    const checks = timer.checks(key);
    found = { ...checks, ...found };
  }
  return found;
}

/** Sessions whose last idle compaction check failed and are held from retrying until their next turn. */
export function readIdleCompactionFailures(): IdleCompactionFailure[] {
  return running.timer?.failures() ?? [];
}

/**
 * A session's compaction settings changed (`sessions.patch { compaction }`,
 * from the chat settings modal, the agent's tool or a sub-agent's creation):
 * its check is planned again from its row now. Never throws.
 */
export function rearmIdleCompactionCheck(sessionKey: string): void {
  const timer = running.timer;
  if (!timer) {
    return;
  }
  try {
    timer.arm({ sessionKey });
  } catch (error) {
    log.warn(
      `evt=compaction_idle_arm_failed event=settings_changed session=${sessionKey} ` +
        `error=${error instanceof Error ? error.name : typeof error}`,
    );
  }
}

/** Pure. Whether a configuration change can move what idle comes to for a session that follows the default. */
export function configChangeConcernsIdle(changedPaths: readonly string[]): boolean {
  return changedPaths.some(
    (path) => path === "agents.defaults.compaction" || path.startsWith("agents.defaults.compaction."),
  );
}

/**
 * The configuration's compaction default changed: every recent session's
 * check is planned again from its row, so those that follow the default are
 * armed, re-timed or cancelled. Never rejects.
 */
export async function rearmIdleCompactionChecks(): Promise<void> {
  const timer = running.timer;
  if (!timer) {
    return;
  }
  try {
    await timer.rearmAll("config");
  } catch (error) {
    log.warn(`evt=compaction_idle_arm_failed event=config error=${error instanceof Error ? error.name : typeof error}`);
  }
}
