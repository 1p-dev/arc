import path from "node:path";
import { describe, expect, it } from "vitest";
import { readEasyEnv, requireEasyEnvAlias } from "../canon/env-names.js";
import {
  captureEnv,
  captureFullEnv,
  createPathResolutionEnv,
  withEnv,
  withEnvAsync,
  easyEnvNamesToClear,
  withPathResolutionEnv,
} from "./env.js";

function restoreEnvKey(key: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = previous;
  }
}

describe("env test utils", () => {
  it("captureEnv restores mutated keys", () => {
    const keyA = "OPENCLAW_ENV_TEST_A";
    const keyB = "OPENCLAW_ENV_TEST_B";
    const snapshot = captureEnv([keyA, keyB]);
    const prevA = process.env[keyA];
    const prevB = process.env[keyB];
    process.env[keyA] = "mutated";
    delete process.env[keyB];

    snapshot.restore();

    expect(process.env[keyA]).toBe(prevA);
    expect(process.env[keyB]).toBe(prevB);
  });

  it("captureFullEnv restores added keys and baseline values", () => {
    const key = "OPENCLAW_ENV_TEST_ADDED";
    const prevHome = process.env.HOME;
    const snapshot = captureFullEnv();
    process.env[key] = "1";
    delete process.env.HOME;

    snapshot.restore();

    expect(process.env[key]).toBeUndefined();
    expect(process.env.HOME).toBe(prevHome);
  });

  it("withEnv applies values only inside callback", () => {
    const key = "OPENCLAW_ENV_TEST_SYNC";
    const prev = process.env[key];

    const seen = withEnv({ [key]: "inside" }, () => process.env[key]);

    expect(seen).toBe("inside");
    expect(process.env[key]).toBe(prev);
  });

  it("withEnv restores values when callback throws", () => {
    const key = "OPENCLAW_ENV_TEST_SYNC_THROW";
    const prev = process.env[key];

    expect(() =>
      withEnv({ [key]: "inside" }, () => {
        expect(process.env[key]).toBe("inside");
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(process.env[key]).toBe(prev);
  });

  it("withEnv can delete a key only inside callback", () => {
    const key = "OPENCLAW_ENV_TEST_SYNC_DELETE";
    const prev = process.env[key];
    process.env[key] = "outer";

    const seen = withEnv({ [key]: undefined }, () => process.env[key]);

    expect(seen).toBeUndefined();
    expect(process.env[key]).toBe("outer");
    restoreEnvKey(key, prev);
  });

  it("withEnvAsync restores values when callback throws", async () => {
    const key = "OPENCLAW_ENV_TEST_ASYNC";
    const prev = process.env[key];

    await expect(
      withEnvAsync({ [key]: "inside" }, async () => {
        expect(process.env[key]).toBe("inside");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(process.env[key]).toBe(prev);
  });

  it("withEnvAsync applies values only inside async callback", async () => {
    const key = "OPENCLAW_ENV_TEST_ASYNC_OK";
    const prev = process.env[key];

    const seen = await withEnvAsync({ [key]: "inside" }, async () => process.env[key]);

    expect(seen).toBe("inside");
    expect(process.env[key]).toBe(prev);
  });

  it("withEnvAsync can delete a key only inside callback", async () => {
    const key = "OPENCLAW_ENV_TEST_ASYNC_DELETE";
    const prev = process.env[key];
    process.env[key] = "outer";

    const seen = await withEnvAsync({ [key]: undefined }, async () => process.env[key]);

    expect(seen).toBeUndefined();
    expect(process.env[key]).toBe("outer");
    restoreEnvKey(key, prev);
  });

  it("createPathResolutionEnv clears leaked path overrides before applying explicit ones", () => {
    const homeDir = path.join(path.sep, "tmp", "openclaw-home");
    const resolvedHomeDir = path.resolve(homeDir);
    const previousEasyHome = process.env.EASY_HOME;
    const previousStateDir = process.env.EASY_STATE_DIR;
    const previousBundledDir = process.env.EASY_BUNDLED_PLUGINS_DIR;
    process.env.EASY_HOME = "/srv/openclaw-home";
    process.env.EASY_STATE_DIR = "/srv/openclaw-state";
    process.env.EASY_BUNDLED_PLUGINS_DIR = "/srv/openclaw-bundled";

    try {
      const env = createPathResolutionEnv(homeDir, {
        EASY_STATE_DIR: "~/state",
      });

      expect(env.HOME).toBe(resolvedHomeDir);
      expect(env.EASY_HOME).toBeUndefined();
      expect(env.EASY_BUNDLED_PLUGINS_DIR).toBeUndefined();
      expect(env.EASY_STATE_DIR).toBe("~/state");
    } finally {
      restoreEnvKey("EASY_HOME", previousEasyHome);
      restoreEnvKey("EASY_STATE_DIR", previousStateDir);
      restoreEnvKey("EASY_BUNDLED_PLUGINS_DIR", previousBundledDir);
    }
  });

  it("withPathResolutionEnv only applies the explicit path env inside the callback", () => {
    const homeDir = path.join(path.sep, "tmp", "openclaw-home");
    const resolvedHomeDir = path.resolve(homeDir);
    const previousEasyHome = process.env.EASY_HOME;
    process.env.EASY_HOME = "/srv/openclaw-home";

    try {
      const seen = withPathResolutionEnv(
        homeDir,
        { EASY_BUNDLED_PLUGINS_DIR: "~/bundled" },
        (env) => ({
          processHome: process.env.HOME,
          processEasyHome: process.env.EASY_HOME,
          processBundledDir: process.env.EASY_BUNDLED_PLUGINS_DIR,
          envBundledDir: env.EASY_BUNDLED_PLUGINS_DIR,
        }),
      );

      expect(seen).toEqual({
        processHome: resolvedHomeDir,
        processEasyHome: undefined,
        processBundledDir: "~/bundled",
        envBundledDir: "~/bundled",
      });
      expect(process.env.EASY_HOME).toBe("/srv/openclaw-home");
    } finally {
      restoreEnvKey("EASY_HOME", previousEasyHome);
    }
  });
});

/**
 * A canon pair is ONE fact under two spellings, and `readEasyEnv` falls back
 * to the OpenClaw name, so a fixture that clears one spelling has cleared
 * nothing. That is what put four `easy-rename-171-jump` cases red on
 * 2026-09-03: the suite cleared `OPENCLAW_TEST_FAST` while the setup sets
 * `EASY_TEST_FAST` -- the spelling `canon/config-path.ts` actually reads --
 * so the fast-path short-circuit stayed on and the resolver answered the
 * retired names for the whole file.
 */
describe("env test utils: canon-paired names", () => {
  const testFast = requireEasyEnvAlias("EASY_TEST_FAST");
  const stateDir = requireEasyEnvAlias("EASY_STATE_DIR");

  it("clearing the legacy spelling clears the Easy twin the read sites use", () => {
    const prevEasy = process.env[testFast.easy];
    const prevLegacy = process.env[testFast.legacy];
    process.env[testFast.easy] = "1";
    process.env[testFast.legacy] = "1";

    try {
      const seen = withEnv({ [testFast.legacy]: undefined }, () => ({
        easy: process.env[testFast.easy],
        legacy: process.env[testFast.legacy],
      }));

      expect(seen).toEqual({ easy: undefined, legacy: undefined });
      // Restored on the way out, both of them.
      expect(process.env[testFast.easy]).toBe("1");
      expect(process.env[testFast.legacy]).toBe("1");
    } finally {
      restoreEnvKey(testFast.easy, prevEasy);
      restoreEnvKey(testFast.legacy, prevLegacy);
    }
  });

  it("clearing the Easy spelling clears the legacy twin a canon read falls back to", () => {
    const prevEasy = process.env[stateDir.easy];
    const prevLegacy = process.env[stateDir.legacy];
    process.env[stateDir.easy] = "/easy-state";
    process.env[stateDir.legacy] = "/legacy-state";

    try {
      const seen = withEnv({ [stateDir.easy]: undefined }, () =>
        readEasyEnv(process.env, stateDir),
      );

      expect(seen).toBeUndefined();
      expect(process.env[stateDir.easy]).toBe("/easy-state");
      expect(process.env[stateDir.legacy]).toBe("/legacy-state");
    } finally {
      restoreEnvKey(stateDir.easy, prevEasy);
      restoreEnvKey(stateDir.legacy, prevLegacy);
    }
  });

  it("honours a record that names both spellings, so a legacy-only fixture stays possible", () => {
    const prevEasy = process.env[stateDir.easy];
    const prevLegacy = process.env[stateDir.legacy];

    try {
      const seen = withEnv(
        { [stateDir.easy]: undefined, [stateDir.legacy]: "/legacy-only" },
        () => ({
          read: readEasyEnv(process.env, stateDir),
          legacy: process.env[stateDir.legacy],
        }),
      );

      expect(seen).toEqual({ read: "/legacy-only", legacy: "/legacy-only" });
    } finally {
      restoreEnvKey(stateDir.easy, prevEasy);
      restoreEnvKey(stateDir.legacy, prevLegacy);
    }
  });

  it("sets only the name it was given: an unpaired key invents no twin", () => {
    const key = "OPENCLAW_ENV_TEST_UNPAIRED";
    expect(easyEnvNamesToClear(key)).toEqual([key]);

    const seen = withEnv({ [key]: "value" }, () => process.env[key]);
    expect(seen).toBe("value");
  });

  it("expands a paired name to both spellings for a scrub", () => {
    expect(easyEnvNamesToClear(stateDir.easy)).toEqual([stateDir.easy, stateDir.legacy]);
    expect(easyEnvNamesToClear(stateDir.legacy)).toEqual([stateDir.easy, stateDir.legacy]);
  });

  it("createPathResolutionEnv takes the legacy path overrides out of the way too", () => {
    const home = requireEasyEnvAlias("EASY_HOME");
    const prevLegacyHome = process.env[home.legacy];
    const prevLegacyState = process.env[stateDir.legacy];
    process.env[home.legacy] = "/srv/legacy-home";
    process.env[stateDir.legacy] = "/srv/legacy-state";

    try {
      const env = createPathResolutionEnv(path.join(path.sep, "tmp", "easy-home"));

      expect(env[home.legacy]).toBeUndefined();
      expect(env[stateDir.legacy]).toBeUndefined();
    } finally {
      restoreEnvKey(home.legacy, prevLegacyHome);
      restoreEnvKey(stateDir.legacy, prevLegacyState);
    }
  });
});
