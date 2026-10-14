import { describe, expect, it } from "vitest";
import {
  LEGACY_ENV_NAMES,
  LEGACY_EXEC_ENV_NAMES,
  LEGACY_FLOW_PROVIDER_ENV_NAMES,
  normalizeLegacyConfig,
  normalizeLegacyConfigEnv,
  normalizeLegacyEnvName,
  normalizeLegacyEnvNames,
  withLegacyEnvNames,
} from "./legacy-names.js";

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

// The config's env names (RULES C1 by D5). The keys are literal on purpose:
// they are what `env.vars` holds on the hosts, and what the code that reads
// each setting names (`gateway/server-methods/system.ts` stamps
// PLAYER_ONE_RESTART_AT; the old build stamped EASY_RESTART_AT, with
// OPENCLAW_RESTART_AT as its alias).
describe("normalizeLegacyEnvNames", () => {
  it("swaps each old prefix for PLAYER_ONE_, in the key's place", () => {
    const out = normalizeLegacyEnvNames({
      GOG_ACCOUNT: "a",
      EASY_RESTART_AT: "2026-10-01T00:00:00.000Z",
      FOLD_URL: "b",
      OPENCLAW_SKIP_CHANNELS: "1",
      CLAWDBOT_STATE_DIR: "c",
    });
    expect(Object.entries(out)).toEqual([
      ["GOG_ACCOUNT", "a"],
      ["PLAYER_ONE_RESTART_AT", "2026-10-01T00:00:00.000Z"],
      ["FOLD_URL", "b"],
      ["PLAYER_ONE_SKIP_CHANNELS", "1"],
      ["PLAYER_ONE_STATE_DIR", "c"],
    ]);
  });

  it("reads OPENCLAW_RESTART_AT as PLAYER_ONE_RESTART_AT too", () => {
    expect(normalizeLegacyEnvNames({ OPENCLAW_RESTART_AT: "t" })).toEqual({ PLAYER_ONE_RESTART_AT: "t" });
  });

  it("applies D5's named exceptions, and never merges the two gateway URLs", () => {
    expect(LEGACY_ENV_NAMES).toEqual({
      OPENCLAW_GATEWAY_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
      CLAWDBOT_GATEWAY_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
      EASY_GATEWAY_LISTEN_URL: "PLAYER_ONE_GATEWAY_LISTEN_URL",
      EASY_GATEWAY_URL: "PLAYER_ONE_GATEWAY_URL",
    });
    expect(
      normalizeLegacyEnvNames({
        OPENCLAW_GATEWAY_URL: "https://public.example",
        EASY_GATEWAY_URL: "http://127.0.0.1:8081",
      }),
    ).toEqual({
      PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
      PLAYER_ONE_GATEWAY_URL: "http://127.0.0.1:8081",
    });
    expect(
      normalizeLegacyEnvNames({ OPENCLAW_GATEWAY_URL: "https://old.example", EASY_GATEWAY_LISTEN_URL: "https://easy" }),
    ).toEqual({ PLAYER_ONE_GATEWAY_LISTEN_URL: "https://easy" });
  });

  // CLAWDBOT_GATEWAY_URL was OPENCLAW_GATEWAY_URL's older twin, the public
  // origin. The plain prefix swap would land it on the internal sidecar URL.
  it("reads CLAWDBOT_GATEWAY_URL as the listen URL, after OPENCLAW_GATEWAY_URL", () => {
    expect(normalizeLegacyEnvNames({ CLAWDBOT_GATEWAY_URL: "https://public.example" })).toEqual({
      PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
    });
    expect(
      normalizeLegacyEnvNames({
        CLAWDBOT_GATEWAY_URL: "https://clawd.example",
        OPENCLAW_GATEWAY_URL: "https://public.example",
        EASY_GATEWAY_URL: "http://127.0.0.1:8081",
      }),
    ).toEqual({
      PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
      PLAYER_ONE_GATEWAY_URL: "http://127.0.0.1:8081",
    });
  });

  it("lets the new name win over an old one, wherever it sits", () => {
    expect(
      Object.entries(normalizeLegacyEnvNames({ EASY_RESTART_AT: "old", PLAYER_ONE_RESTART_AT: "new", X: "x" })),
    ).toEqual([
      ["PLAYER_ONE_RESTART_AT", "new"],
      ["X", "x"],
    ]);
    expect(normalizeLegacyEnvNames({ PLAYER_ONE_RESTART_AT: "new", OPENCLAW_RESTART_AT: "old" })).toEqual({
      PLAYER_ONE_RESTART_AT: "new",
    });
  });

  it("ranks old names as the old build did: EASY_, then OPENCLAW_, then CLAWDBOT_", () => {
    expect(normalizeLegacyEnvNames({ CLAWDBOT_STATE_DIR: "c", OPENCLAW_STATE_DIR: "o", EASY_STATE_DIR: "e" })).toEqual({
      PLAYER_ONE_STATE_DIR: "e",
    });
    expect(normalizeLegacyEnvNames({ CLAWDBOT_STATE_DIR: "c", OPENCLAW_STATE_DIR: "o" })).toEqual({
      PLAYER_ONE_STATE_DIR: "o",
    });
  });

  // D5: CLAWDBOT_GATEWAY_TOKEN only when no other spelling of the gateway
  // token is set, as the old readers had it (EASY_GATEWAY_TOKEN ||
  // CLAWDBOT_GATEWAY_TOKEN). A losing one is dropped like any other loser, so
  // the old name never reaches the process. Other tokens are other settings.
  it("reads CLAWDBOT_GATEWAY_TOKEN only when no other spelling of the gateway token is set", () => {
    expect(normalizeLegacyEnvNames({ CLAWDBOT_GATEWAY_TOKEN: "t" })).toEqual({ PLAYER_ONE_GATEWAY_TOKEN: "t" });
    for (const other of ["EASY_GATEWAY_TOKEN", "OPENCLAW_GATEWAY_TOKEN", "PLAYER_ONE_GATEWAY_TOKEN"]) {
      expect(normalizeLegacyEnvNames({ CLAWDBOT_GATEWAY_TOKEN: "c", [other]: "o" })).toEqual({
        PLAYER_ONE_GATEWAY_TOKEN: "o",
      });
    }
    expect(
      normalizeLegacyEnvNames({
        CLAWDBOT_GATEWAY_TOKEN: "c",
        PLAYER_ONE_ANDROID_GATEWAY_TOKEN: "a",
        FLOWDOWN_AGENT_GATEWAY_TOKEN: "f",
      }),
    ).toEqual({
      PLAYER_ONE_GATEWAY_TOKEN: "c",
      PLAYER_ONE_ANDROID_GATEWAY_TOKEN: "a",
      FLOWDOWN_AGENT_GATEWAY_TOKEN: "f",
    });
  });

  // A blank value is no value: the applier skips it, and so did the old
  // build's env reads, so it must not hide a value set under another name.
  it("does not let a blank name hide a value set under another", () => {
    expect(Object.entries(normalizeLegacyEnvNames({ PLAYER_ONE_FOO: "", X: "x", EASY_FOO: "v" }))).toEqual([
      ["X", "x"],
      ["PLAYER_ONE_FOO", "v"],
    ]);
    expect(normalizeLegacyEnvNames({ PLAYER_ONE_FOO: "  ", OPENCLAW_FOO: "v" })).toEqual({ PLAYER_ONE_FOO: "v" });
    expect(normalizeLegacyEnvNames({ EASY_FOO: "", OPENCLAW_FOO: "o" })).toEqual({ PLAYER_ONE_FOO: "o" });
    expect(normalizeLegacyEnvNames({ PLAYER_ONE_FOO: "", EASY_FOO: "" })).toEqual({ PLAYER_ONE_FOO: "" });
    expect(normalizeLegacyEnvNames({ PLAYER_ONE_FOO: "new", EASY_FOO: "" })).toEqual({ PLAYER_ONE_FOO: "new" });
  });

  it("never touches a name outside the old prefixes", () => {
    const own = {
      GOG_KEYRING_PASSWORD: "a",
      MY_EASY_TOKEN: "b",
      EASYCLAW_X: "c",
      easy_lower: "d",
      EASY_: "e",
      "EASY_not-portable": "f",
      SEARCH_INDEXER_OPENCLAW_CONFIG: "g",
      PLAYER_ONE_RESTART_AT: "h",
    };
    expect(normalizeLegacyEnvNames(own)).toBe(own);
    for (const name of Object.keys(own)) {
      expect(normalizeLegacyEnvName(name)).toBe(name);
    }
  });

  it("copies on write, is idempotent, and keeps a stored __proto__ key a key", () => {
    const vars = JSON.parse('{"__proto__":"p","EASY_RESTART_AT":"t"}') as Record<string, string>;
    const before = JSON.stringify(vars);
    const once = normalizeLegacyEnvNames(vars);
    expect(JSON.stringify(vars)).toBe(before);
    expect(Object.keys(once)).toEqual(["__proto__", "PLAYER_ONE_RESTART_AT"]);
    expect(Object.getPrototypeOf(once)).toBe(Object.prototype);
    expect(normalizeLegacyEnvNames(once)).toBe(once);
  });
});

describe("normalizeLegacyConfigEnv", () => {
  it("renames the names on env itself and in env.vars, and leaves shellEnv alone", () => {
    const env = {
      shellEnv: { enabled: true, timeoutMs: 1500 },
      EASY_RESTART_AT: "1",
      vars: { OPENCLAW_SKIP_CHANNELS: "2", GOG_ACCOUNT: "x" },
    };
    expect(normalizeLegacyConfigEnv(env)).toEqual({
      shellEnv: { enabled: true, timeoutMs: 1500 },
      PLAYER_ONE_RESTART_AT: "1",
      vars: { PLAYER_ONE_SKIP_CHANNELS: "2", GOG_ACCOUNT: "x" },
    });
    // EASY_ on env beats OPENCLAW_ in env.vars, as one environment would.
    expect(normalizeLegacyConfigEnv({ EASY_RESTART_AT: "1", vars: { OPENCLAW_RESTART_AT: "2" } })).toEqual({
      PLAYER_ONE_RESTART_AT: "1",
      vars: {},
    });
  });

  // One environment receives both, so a new name in either beats an old name
  // in either, and the old ranking holds across them.
  it("ranks the names on env and in env.vars together", () => {
    expect(normalizeLegacyConfigEnv({ EASY_FOO: "old", vars: { PLAYER_ONE_FOO: "new" } })).toEqual({
      vars: { PLAYER_ONE_FOO: "new" },
    });
    expect(normalizeLegacyConfigEnv({ PLAYER_ONE_FOO: "new", vars: { EASY_FOO: "old", X: "x" } })).toEqual({
      PLAYER_ONE_FOO: "new",
      vars: { X: "x" },
    });
    expect(
      normalizeLegacyConfigEnv({ CLAWDBOT_GATEWAY_TOKEN: "clawd", vars: { OPENCLAW_GATEWAY_TOKEN: "oc" } }),
    ).toEqual({ vars: { PLAYER_ONE_GATEWAY_TOKEN: "oc" } });
    expect(normalizeLegacyConfigEnv({ OPENCLAW_FOO: "o", vars: { EASY_FOO: "e" } })).toEqual({
      vars: { PLAYER_ONE_FOO: "e" },
    });
    expect(normalizeLegacyConfigEnv({ PLAYER_ONE_FOO: "", vars: { EASY_FOO: "v" } })).toEqual({
      PLAYER_ONE_FOO: "",
      vars: { PLAYER_ONE_FOO: "v" },
    });
    // The same old name in both: each is renamed, and the config's own order
    // (env over env.vars) decides, as it did before.
    expect(normalizeLegacyConfigEnv({ EASY_FOO: "a", vars: { EASY_FOO: "b" } })).toEqual({
      PLAYER_ONE_FOO: "a",
      vars: { PLAYER_ONE_FOO: "b" },
    });
  });

  it("is idempotent, and leaves no old name behind", () => {
    const blocks = [
      { EASY_FOO: "old", vars: { PLAYER_ONE_FOO: "new", CLAWDBOT_GATEWAY_TOKEN: "c", EASY_GATEWAY_TOKEN: "e" } },
      { CLAWDBOT_GATEWAY_URL: "u", vars: { OPENCLAW_RESTART_AT: "t", EASY_RESTART_AT: "", GOG_ACCOUNT: "me" } },
      { shellEnv: { enabled: true }, OPENCLAW_X: "o", vars: { CLAWDBOT_X: "c", PLAYER_ONE_X: " " } },
    ];
    for (const block of blocks) {
      const once = normalizeLegacyConfigEnv(block);
      expect(normalizeLegacyConfigEnv(once)).toBe(once);
      const names = [...Object.keys(once), ...Object.keys(once.vars)];
      expect(names.filter((name) => normalizeLegacyEnvName(name) !== name)).toEqual([]);
    }
  });

  it("returns the same block when it holds no old name, and passes a non-object through", () => {
    const env = { vars: { GOG_ACCOUNT: "x", PLAYER_ONE_RESTART_AT: "t" } };
    expect(normalizeLegacyConfigEnv(env)).toBe(env);
    expect(normalizeLegacyConfigEnv(undefined)).toBeUndefined();
  });

  it("runs as part of normalizeLegacyConfig", () => {
    const config = { env: { vars: { EASY_RESTART_AT: "t", GOG_ACCOUNT: "x" } }, gateway: { port: 18789 } };
    const out = normalizeLegacyConfig(config);
    expect(out.env.vars).toEqual({ PLAYER_ONE_RESTART_AT: "t", GOG_ACCOUNT: "x" });
    expect(out.gateway).toBe(config.gateway);
    expect(config.env.vars).toEqual({ EASY_RESTART_AT: "t", GOG_ACCOUNT: "x" });
  });
});
