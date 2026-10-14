import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type EnvValue = string | undefined | ((home: string) => string | undefined);

type EnvSnapshot = {
  home: string | undefined;
  userProfile: string | undefined;
  homeDrive: string | undefined;
  homePath: string | undefined;
  playerOneHome: string | undefined;
  stateDir: string | undefined;
};

type SharedHomeRootState = {
  rootPromise: Promise<string>;
  nextCaseId: number;
};

const SHARED_HOME_ROOTS = new Map<string, SharedHomeRootState>();

function snapshotEnv(): EnvSnapshot {
  return {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    homeDrive: process.env.HOMEDRIVE,
    homePath: process.env.HOMEPATH,
    playerOneHome: process.env.PLAYER_ONE_HOME,
    stateDir: process.env.PLAYER_ONE_STATE_DIR,
  };
}

function restoreEnv(snapshot: EnvSnapshot) {
  const restoreKey = (key: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  restoreKey("HOME", snapshot.home);
  restoreKey("USERPROFILE", snapshot.userProfile);
  restoreKey("HOMEDRIVE", snapshot.homeDrive);
  restoreKey("HOMEPATH", snapshot.homePath);
  restoreKey("PLAYER_ONE_HOME", snapshot.playerOneHome);
  restoreKey("PLAYER_ONE_STATE_DIR", snapshot.stateDir);
}

function snapshotExtraEnv(keys: string[]): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of keys) {
    snapshot[key] = process.env[key];
  }
  return snapshot;
}

function restoreExtraEnv(snapshot: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function setTempHome(base: string) {
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  // Ensure tests using HOME isolation aren't affected by leaked PLAYER_ONE_HOME.
  delete process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_STATE_DIR = path.join(base, ".1p");

  if (process.platform !== "win32") {
    return;
  }
  const match = base.match(/^([A-Za-z]:)(.*)$/);
  if (!match) {
    return;
  }
  process.env.HOMEDRIVE = match[1];
  process.env.HOMEPATH = match[2] || "\\";
}

async function allocateTempHomeBase(prefix: string): Promise<string> {
  let state = SHARED_HOME_ROOTS.get(prefix);
  if (!state) {
    state = {
      rootPromise: fs.mkdtemp(path.join(os.tmpdir(), prefix)),
      nextCaseId: 0,
    };
    SHARED_HOME_ROOTS.set(prefix, state);
  }
  const root = await state.rootPromise;
  const base = path.join(root, `case-${state.nextCaseId++}`);
  await fs.mkdir(base, { recursive: true });
  return base;
}

/**
 * The frames that currently own the home environment, oldest first.
 *
 * `testTimeout` REJECTS a test's promise; it does not cancel the async function
 * behind it. So a timed-out `withTempHome` keeps running, and its `finally`
 * restores HOME and PLAYER_ONE_STATE_DIR whenever its body finally settles -- by
 * which time vitest has started the next test, which installed its own temp
 * home and is midway through reading a fixture inside it. The next test then
 * reads the WRONG root, finds nothing, and reports its caller's fallback: a
 * plausible product failure with no defect behind it (agency-agent#693, run
 * 33784096559, where status.test.ts:916 timed out and :952 immediately
 * afterwards received `3 tokens` and an epoch timestamp for a 1.0k fixture).
 *
 * A frame that is no longer the live one therefore restores nothing. The last
 * frame to unwind restores the environment as it was before ANY frame ran,
 * which is why the pristine snapshot is kept here rather than per call: a
 * superseded frame's own snapshot holds another frame's temp home, and
 * restoring that would swap one stale root for another.
 */
const activeHomes: string[] = [];
let pristineEnv: EnvSnapshot | undefined;

export async function withTempHome<T>(
  fn: (home: string) => Promise<T>,
  opts: { env?: Record<string, EnvValue>; prefix?: string } = {},
): Promise<T> {
  const prefix = opts.prefix ?? "player-one-test-home-";
  const base = await allocateTempHomeBase(prefix);
  const snapshot = snapshotEnv();
  const envKeys = Object.keys(opts.env ?? {});
  for (const key of envKeys) {
    if (key === "HOME" || key === "USERPROFILE" || key === "HOMEDRIVE" || key === "HOMEPATH") {
      throw new Error(`withTempHome: use built-in home env (got ${key})`);
    }
  }
  const envSnapshot = snapshotExtraEnv(envKeys);

  if (activeHomes.length === 0) {
    pristineEnv = snapshot;
  }
  activeHomes.push(base);
  setTempHome(base);
  await fs.mkdir(path.join(base, ".1p", "agents", "main", "sessions"), { recursive: true });
  if (opts.env) {
    for (const [key, raw] of Object.entries(opts.env)) {
      const value = typeof raw === "function" ? raw(base) : raw;
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }

  try {
    return await fn(base);
  } finally {
    const wasLive = activeHomes.at(-1) === base;
    const index = activeHomes.lastIndexOf(base);
    if (index !== -1) {
      activeHomes.splice(index, 1);
    }
    const stillLive = activeHomes.at(-1);
    if (stillLive === undefined) {
      // The last frame out: put the environment back the way it was found.
      restoreExtraEnv(envSnapshot);
      restoreEnv(pristineEnv ?? snapshot);
      pristineEnv = undefined;
    } else if (wasLive) {
      // A nested frame closing: hand the environment back to the frame around
      // it, exactly as this helper always has. This frame's own snapshot IS
      // the outer frame's environment, so it is the right one here and the
      // wrong one above.
      restoreExtraEnv(envSnapshot);
      restoreEnv(snapshot);
    }
    // Otherwise this frame was superseded -- vitest gave up on it and moved on
    // -- so it touches no environment at all. Its own extra keys are left as
    // they are on purpose: overwriting them would reach into the LIVE test,
    // which is the failure being fixed, and the reverse leak has never been
    // seen. Its directory is still its own to remove.
    try {
      if (process.platform === "win32") {
        await fs.rm(base, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        });
      } else {
        await fs.rm(base, {
          recursive: true,
          force: true,
        });
      }
    } catch {
      // ignore cleanup failures in tests
    }
  }
}
