import { describe, expect, it } from "vitest";
import { validateConfigObjectRaw } from "./validation.js";

/**
 * A `1p.json` an older build wrote still validates, and reads as this build
 * writes it (operator ruling 45: read old spellings, write new ones). The
 * spellings below are literal on purpose: they are what the files on the
 * hosts hold.
 */
describe("a config written before the rename", () => {
  const older = {
    browser: {
      defaultProfile: "openclaw",
      profiles: {
        openclaw: { cdpPort: 18800, driver: "openclaw", color: "#FF4500" },
        work: { cdpPort: 18801, color: "#00AA00" },
      },
    },
    nodeHost: { browserProxy: { allowProfiles: ["openclaw", "work"] } },
    plugins: { allow: ["easy-models", "slack"], entries: { "easy-models": { enabled: true } } },
    skills: { allowBundled: ["easy-system"], entries: { "easy-system": { enabled: true } } },
    auth: {
      profiles: { "easy-voice:platform": { provider: "easy-voice", mode: "api_key" } },
      order: { "easy-voice": ["easy-voice:platform"] },
    },
    models: {
      providers: {
        "easy-dev-fake": {
          baseUrl: "http://127.0.0.1:9/v1",
          // A reference anywhere in the config, here a behaviour header's (a
          // provider's key is its connection's, never the config's).
          headers: { "X-Tenant-Route": { source: "vault", provider: "easy", id: "fake-key" } },
          models: [{ id: "fast", name: "fast" }],
        },
      },
    },
    env: { vars: { GOG_ACCOUNT: "me", EASY_RESTART_AT: "2026-10-01T00:00:00.000Z" } },
  };

  it("validates, every old value read as this build's", () => {
    const result = validateConfigObjectRaw(older);
    expect(result.ok, JSON.stringify(result.ok ? [] : result.issues)).toBe(true);
    if (!result.ok) {
      return;
    }
    const config = result.config;
    expect(config.browser?.defaultProfile).toBe("player-one");
    expect(Object.keys(config.browser?.profiles ?? {}).toSorted()).toEqual(["player-one", "work"]);
    expect(config.browser?.profiles?.["player-one"]?.driver).toBe("player-one");
    expect(config.nodeHost?.browserProxy?.allowProfiles).toEqual(["player-one", "work"]);
    expect(config.plugins?.allow).toEqual(["player-one-models", "slack"]);
    expect(Object.keys(config.plugins?.entries ?? {})).toEqual(["player-one-models"]);
    expect(config.skills?.allowBundled).toEqual(["player-one-system"]);
    expect(Object.keys(config.skills?.entries ?? {})).toEqual(["player-one-system"]);
    expect(config.auth?.profiles?.["player-one-voice:platform"]?.provider).toBe("player-one-voice");
    expect(config.auth?.order).toEqual({ "player-one-voice": ["player-one-voice:platform"] });
    expect(config.models?.providers?.["player-one-dev-fake"]?.headers?.["X-Tenant-Route"]).toEqual({
      source: "vault",
      provider: "player-one",
      id: "fake-key",
    });
    expect(config.env?.vars).toEqual({ GOG_ACCOUNT: "me", PLAYER_ONE_RESTART_AT: "2026-10-01T00:00:00.000Z" });
  });

  it("leaves the input as it was, and an operator's own names alone", () => {
    const own = {
      browser: { defaultProfile: "easy-work", profiles: { "easy-work": { cdpPort: 18802, color: "#123456" } } },
      plugins: { allow: ["my-easy-models"] },
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            headers: { "X-Tenant-Route": { source: "env", provider: "easy", id: "OPENAI_TENANT_ROUTE" } },
            models: [{ id: "gpt-5", name: "gpt-5" }],
          },
        },
      },
    };
    const before = JSON.stringify(own);
    const result = validateConfigObjectRaw(own);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(own)).toBe(before);
    if (result.ok) {
      expect(result.config.browser?.defaultProfile).toBe("easy-work");
      expect(result.config.plugins?.allow).toEqual(["my-easy-models"]);
      // An env ref's provider is the operator's own alias, never a vault name.
      expect(result.config.models?.providers?.openai?.headers?.["X-Tenant-Route"]).toEqual({
        source: "env",
        provider: "easy",
        id: "OPENAI_TENANT_ROUTE",
      });
    }
    expect(JSON.stringify(older)).toContain('"defaultProfile":"openclaw"');
  });
});
