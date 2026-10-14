import { describe, expect, it } from "vitest";
import { LEGACY_EXEC_ENV_NAMES, LEGACY_FLOW_PROVIDER_ENV_NAMES, withLegacyEnvNames } from "./legacy-names.js";

// The environment a process an older build started may read under either
// spelling (rulings 45 and 46): the old names mirror the new ones they are
// keyed under, and only those that are set.
describe("withLegacyEnvNames", () => {
  it("sets every old name beside the new one it is keyed under", () => {
    expect(
      withLegacyEnvNames(
        { PLAYER_ONE_SHELL: "exec", PLAYER_ONE_CRON_JOB_ID: "job-1", PATH: "/bin" },
        LEGACY_EXEC_ENV_NAMES,
      ),
    ).toEqual({
      PLAYER_ONE_SHELL: "exec",
      EASY_SHELL: "exec",
      OPENCLAW_SHELL: "exec",
      PLAYER_ONE_CRON_JOB_ID: "job-1",
      EASY_CRON_JOB_ID: "job-1",
      OPENCLAW_CRON_JOB_ID: "job-1",
      PATH: "/bin",
    });
  });

  it("sets nothing for a new name that is not set", () => {
    const env = { PATH: "/bin" };
    expect(withLegacyEnvNames(env, LEGACY_EXEC_ENV_NAMES)).toBe(env);
  });

  it("copies on write and is idempotent", () => {
    const env = { PLAYER_ONE_WORKSPACE_ID: "ws-1" };
    const once = withLegacyEnvNames(env, LEGACY_FLOW_PROVIDER_ENV_NAMES);
    expect(once).not.toBe(env);
    expect(env).toEqual({ PLAYER_ONE_WORKSPACE_ID: "ws-1" });
    expect(withLegacyEnvNames(once, LEGACY_FLOW_PROVIDER_ENV_NAMES)).toBe(once);
  });

  it("lets the value this build set win over a stale old one", () => {
    expect(
      withLegacyEnvNames({ PLAYER_ONE_TOOLS: "/new/tools", EASY_TOOLS: "/stale/tools" }, LEGACY_EXEC_ENV_NAMES),
    ).toEqual({ PLAYER_ONE_TOOLS: "/new/tools", EASY_TOOLS: "/new/tools" });
  });

  it("names only old spellings on the left and new ones on the right", () => {
    for (const map of [LEGACY_EXEC_ENV_NAMES, LEGACY_FLOW_PROVIDER_ENV_NAMES]) {
      for (const [name, legacy] of Object.entries(map)) {
        expect(name).toMatch(/^PLAYER_ONE_/u);
        for (const old of typeof legacy === "string" ? [legacy] : legacy) {
          expect(old).toMatch(/^(EASY|OPENCLAW)_/u);
          expect(old.replace(/^(EASY|OPENCLAW)_/u, "PLAYER_ONE_")).toBe(name);
        }
      }
    }
  });
});
