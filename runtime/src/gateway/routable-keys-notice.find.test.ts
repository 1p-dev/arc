import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveAuthProfileStore } from "../agents/auth-profiles.js";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import { playerOneStatePath } from "../canon/paths.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { findKeysToPlace, placeExistingKeys } from "./routable-keys-notice.js";

// The upgrade places each API key that has no place, once, by the add-time rule;
// a provider an operator-written chain names stays routable.
const HOUR = 60 * 60 * 1000;

const profiles = (): AuthProfileStore["profiles"] => ({
  "anthropic:max": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: Date.now() + HOUR },
  "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
  "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
  "google:key": { type: "api_key", provider: "google", key: "sk-g" }, // secret-scan-ok
  "elevenlabs:key": { type: "api_key", provider: "elevenlabs", key: "sk-e" }, // secret-scan-ok
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  flushRouterCaches();
});

function freshRouting(): void {
  setRoutingDbPathForTests(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "routable-find-")), "routing.db"));
  flushRouterCaches();
}

describe("the keys the upgrade finds", () => {
  it("places a key beside a subscription not routable, a key of a provider a chain names routable, and skips a provider with no chat", async () => {
    await withStateDirEnv("routable-find-", async () => {
      freshRouting();
      writeRoutingTable({ default: { models: ["openai/gpt-test", "anthropic/claude-test"] } });
      saveAuthProfileStore({ version: 1, profiles: profiles() });
      const found = Object.fromEntries(findKeysToPlace().map((key) => [key.profileId, key.place]));
      expect(found).toEqual({
        // Named by the written chain: stays routable, though a subscription serves chat.
        "anthropic:work": "routable",
        "openai:key": "routable",
        // Not named: placed by the rule, beside the Claude subscription.
        "google:key": "not_routable",
      });
    });
  });

  it("never places a local endpoint's stand-in key", async () => {
    await withStateDirEnv("routable-find-local-", async () => {
      freshRouting();
      saveAuthProfileStore({
        version: 1,
        profiles: {
          ...profiles(),
          "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" }, // secret-scan-ok
        },
      });
      expect(findKeysToPlace().map((key) => key.profileId)).not.toContain("ollama:default");
    });
  });

  it("places every key routable on an instance with only keys, and finds a placed key no more", async () => {
    await withStateDirEnv("routable-find-keys-", async () => {
      freshRouting();
      const keys = profiles();
      delete keys["anthropic:max"];
      saveAuthProfileStore({ version: 1, profiles: keys, accountPlace: { "google:key": "not_routable" } });
      const found = Object.fromEntries(findKeysToPlace().map((key) => [key.profileId, key.place]));
      expect(found).toEqual({ "anthropic:work": "routable", "openai:key": "routable" });
    });
  });

  it("reads an accounts file it can't read as no answer, and places the keys at the next boot", async () => {
    await withStateDirEnv("routable-find-unreadable-", async () => {
      freshRouting();
      saveAuthProfileStore({ version: 1, profiles: profiles() });
      const file = resolveAuthStorePath();
      const good = fs.readFileSync(file, "utf8");
      const placed = () => {
        const record = playerOneStatePath("routable-keys-notice.json");
        return fs.existsSync(record) && JSON.parse(fs.readFileSync(record, "utf8")).placed === true;
      };

      fs.writeFileSync(file, "{ not json", "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      expect(() => findKeysToPlace()).toThrow("can't be read");
      expect((await placeExistingKeys()).keptOut).toEqual([]);
      expect(placed()).toBe(false);

      fs.writeFileSync(file, good, "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      expect((await placeExistingKeys()).keptOut.map((key) => key.profileId)).toContain("google:key");
      expect(placed()).toBe(true);
      clearRuntimeAuthProfileStoreSnapshots();
      expect(ensureAuthProfileStore().accountPlace?.["google:key"]).toBe("not_routable");
    });
  });
});
