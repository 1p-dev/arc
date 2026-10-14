import path from "node:path";
import { findPlayerOneEnvAlias } from "../canon/env-names.js";

/**
 * Clearing a canon-paired name clears BOTH its spellings.
 *
 * A pair is one fact under two names, and `readPlayerOneEnv` falls back to the
 * Player One spelling, so removing only one of them leaves the fact standing:
 * the suite believes it isolated itself and did not. Setting is not mirrored
 * -- the Player One name is the one the read sites prefer, so setting it is enough
 * to decide the answer, while a value that must reach a bare `env.PLAYER_ONE_X`
 * read has to be written under that name by the caller.
 *
 * A record that names both spellings itself is left exactly as written: that
 * is how a compat-window fixture pins one spelling on purpose.
 *
 * This is the fault that put four `player-one-rename-171-jump` cases red on
 * 2026-09-03: the suite cleared `PLAYER_ONE_TEST_FAST` while `test-env.ts` sets
 * `PLAYER_ONE_TEST_FAST`, which is the spelling `canon/config-path.ts` reads, so the
 * fast-path short-circuit it meant to switch off stayed on and the resolver
 * answered the old names.
 */
function withClearedPairTwins(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const expanded: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      continue;
    }
    const pair = findPlayerOneEnvAlias(key);
    if (!pair) {
      continue;
    }
    const twin = key === pair.easy ? pair.legacy : pair.easy;
    if (twin in env) {
      continue;
    }
    expanded[twin] = undefined;
  }
  return expanded;
}

/** Both spellings of a canon-paired name, so a scrub removes the whole fact. */
export function playerOneEnvNamesToClear(name: string): string[] {
  const pair = findPlayerOneEnvAlias(name);
  return pair ? [pair.easy, pair.legacy] : [name];
}

export function captureEnv(keys: string[]) {
  const snapshot = new Map<string, string | undefined>();
  for (const key of keys) {
    snapshot.set(key, process.env[key]);
  }

  return {
    restore() {
      for (const [key, value] of snapshot) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
  };
}

function applyEnvValues(env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/**
 * The overrides a path-resolution fixture has to take out of the way. The
 * three canon-paired names expand to both spellings, because the resolver
 * falls back to the OpenClaw one: an Easy-only scrub left a developer's
 * `PLAYER_ONE_STATE_DIR` answering inside a fixture that thought it had a bare
 * home.
 */
const PATH_RESOLUTION_OVERRIDE_NAMES = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_BUNDLED_PLUGINS_DIR"] as const;

const PATH_RESOLUTION_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  ...PATH_RESOLUTION_OVERRIDE_NAMES.flatMap(playerOneEnvNamesToClear),
];

function resolveWindowsHomeParts(homeDir: string): { homeDrive?: string; homePath?: string } {
  if (process.platform !== "win32") {
    return {};
  }
  const match = homeDir.match(/^([A-Za-z]:)(.*)$/);
  if (!match) {
    return {};
  }
  return {
    homeDrive: match[1],
    homePath: match[2] || "\\",
  };
}

export function createPathResolutionEnv(
  homeDir: string,
  env: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const resolvedHome = path.resolve(homeDir);
  const nextEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: resolvedHome,
    USERPROFILE: resolvedHome,
  };
  for (const name of PATH_RESOLUTION_OVERRIDE_NAMES.flatMap(playerOneEnvNamesToClear)) {
    nextEnv[name] = undefined;
  }

  const windowsHome = resolveWindowsHomeParts(resolvedHome);
  nextEnv.HOMEDRIVE = windowsHome.homeDrive;
  nextEnv.HOMEPATH = windowsHome.homePath;

  for (const [key, value] of Object.entries(env)) {
    nextEnv[key] = value;
  }

  return nextEnv;
}

export function withPathResolutionEnv<T>(
  homeDir: string,
  env: Record<string, string | undefined>,
  fn: (resolvedEnv: NodeJS.ProcessEnv) => T,
): T {
  const resolvedEnv = createPathResolutionEnv(homeDir, env);
  const scopedEnv: Record<string, string | undefined> = {};
  for (const key of new Set([...PATH_RESOLUTION_ENV_KEYS, ...Object.keys(env)])) {
    scopedEnv[key] = resolvedEnv[key];
  }
  return withEnv(scopedEnv, () => fn(resolvedEnv));
}

export function captureFullEnv() {
  const snapshot: Record<string, string | undefined> = { ...process.env };

  return {
    restore() {
      for (const key of Object.keys(process.env)) {
        if (!(key in snapshot)) {
          delete process.env[key];
        }
      }
      for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
  };
}

export function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const values = withClearedPairTwins(env);
  const snapshot = captureEnv(Object.keys(values));
  try {
    applyEnvValues(values);
    return fn();
  } finally {
    snapshot.restore();
  }
}

export async function withEnvAsync<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const values = withClearedPairTwins(env);
  const snapshot = captureEnv(Object.keys(values));
  try {
    applyEnvValues(values);
    return await fn();
  } finally {
    snapshot.restore();
  }
}
