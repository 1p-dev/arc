/** Switching a key off holds when the models allowed one by one can't be read, and the caller hears of the failure. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  clearAllowedModelsOfProvider: () => {
    throw new Error("the routing store can't be read");
  },
}));

const { placeAccountForKind } = await import("./account-place.js");
const { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } = await import("./store.js");

const KEY = "volcengine-plan:default";
let dir: string;

beforeEach(() => {
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "key-off-unread-models-"));
  fs.writeFileSync(
    path.join(dir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: { [KEY]: { type: "api_key", provider: "volcengine-plan", key: "fixture-key" } }, // secret-scan-ok
      accountPlace: { [KEY]: "routable" },
    }),
  );
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("keeps the key off and reports that its allowed models could not be read", async () => {
  await expect(
    placeAccountForKind({ profileId: KEY, kind: "chat", place: "not_routable", agentDir: dir }),
  ).rejects.toThrow("the routing store can't be read");
  expect(ensureAuthProfileStore(dir, { allowKeychainPrompt: false }).accountPlace?.[KEY]).toBe("not_routable");
});
