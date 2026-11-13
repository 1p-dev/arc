/**
 * The state a prod tenant was left in when a config recovery put an older
 * 1p.json over the current one: the Anthropic sign-in's credential is in the
 * auth store and its `auth.profiles` registration is gone. The boot puts the
 * registration back (the router counts the store itself too, see
 * routing/router.stored-accounts.test.ts).
 */
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../config/config.js";
import { withTempHome, writePlayerOneConfig } from "../../config/test-helpers.js";
import { reconcileAuthProfileRegistrations } from "./registration-reconcile.js";

const store = vi.hoisted(() => ({
  profiles: {} as Record<string, { type: string; provider: string }>,
}));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  loadAuthProfileStore: () => ({ version: 1, profiles: store.profiles }),
}));

const onRegistered = vi.fn();
const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };

afterEach(() => {
  store.profiles = {};
  vi.clearAllMocks();
});

describe("registering the credentials the auth store holds", () => {
  it("restores a sign-in's registration that the config lost", async () => {
    store.profiles = {
      "anthropic:default": { type: "oauth", provider: "anthropic" },
      "player-one-voice:platform": { type: "api_key", provider: "player-one-voice" },
    };
    await withTempHome(async (home) => {
      await writePlayerOneConfig(home, { gateway: { port: 18789 } });
      expect(loadConfig().auth?.profiles).toBeUndefined();

      const added = await reconcileAuthProfileRegistrations(log, onRegistered);

      // The platform voice key stays unregistered: it is never an operator's connection.
      expect(added).toEqual(["anthropic:default"]);
      const cfg = loadConfig();
      expect(cfg.auth?.profiles?.["anthropic:default"]).toEqual({ provider: "anthropic", mode: "oauth" });
      expect(cfg.auth?.profiles?.["player-one-voice:platform"]).toBeUndefined();
      expect(cfg.gateway?.port).toBe(18789);
      expect(onRegistered).toHaveBeenCalledOnce();
      expect(JSON.stringify(log.info.mock.calls)).toContain("anthropic:default");
    });
  });

  it("leaves an existing registration alone and writes nothing when nothing is missing", async () => {
    store.profiles = { "anthropic:default": { type: "oauth", provider: "anthropic" } };
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, {
        auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "oauth" } } },
      });
      const before = fs.readFileSync(configPath, "utf-8");
      expect(await reconcileAuthProfileRegistrations(log)).toEqual([]);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    });
  });

  it("does nothing for an empty store", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, { gateway: { port: 18789 } });
      const before = fs.readFileSync(configPath, "utf-8");
      expect(await reconcileAuthProfileRegistrations(log)).toEqual([]);
      expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    });
  });
});
