import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordAccountModelList, resetAccountModelListsForTests } from "../providers/router-account-lists.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { accountOffMessage, namedAccountOff } from "./named-account-off.js";
import { resolveAuthProfileOrder } from "./order.js";
import { pickedAccountOffAlone } from "./picked-account-hold.js";
import type { AuthProfileStore } from "./types.js";

const NAMED = "xai:a";
const OTHER = "xai:b";
const ask = { provider: "xai", modelId: "model-a", poolId: "team" };
type Place = "routable" | "not_routable";
let dir = "";

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "named-account-off-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  resetAccountModelListsForTests(path.join(dir, "account-lists.json"));
  writeAccountPool({
    id: "team",
    name: "Team",
    isDefault: false,
    accountOrder: [NAMED, OTHER],
    strategy: { kind: "inherit" },
  });
  // The named account's own list leaves the model out.
  await recordAccountModelList("xai", NAMED, { models: [], fetchedAt: 1 });
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  resetAccountModelListsForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const store = (named: Place, other: Place): AuthProfileStore => ({
  version: 1,
  profiles: {
    [NAMED]: { type: "api_key", provider: "xai", key: "key-a" }, // secret-scan-ok: inert fixture
    [OTHER]: { type: "api_key", provider: "xai", key: "key-b" }, // secret-scan-ok: inert fixture
  },
  accountPlace: { [NAMED]: named, [OTHER]: other },
});
const pick = { authProfileOverride: NAMED, authProfileOverrideSource: "user" as const };

describe("a named account that doesn't offer the model", () => {
  it.each(["routable", "not_routable"] as const)(
    "is not stood in for by one that is only when picked, itself %s",
    (named) => {
      const accounts = store(named, "not_routable");
      expect(resolveAuthProfileOrder({ store: accounts, ...ask, routableFor: "chat", named: [NAMED] })).toEqual([]);
      expect(pickedAccountOffAlone(pick, accounts, ask)).toBe(NAMED);
    },
  );

  it("is stood in for by one that is on for Chat", () => {
    const accounts = store("routable", "routable");
    expect(resolveAuthProfileOrder({ store: accounts, ...ask, routableFor: "chat", named: [NAMED] })).toEqual([OTHER]);
    expect(pickedAccountOffAlone(pick, accounts, ask)).toBeUndefined();
  });

  it("is named as the reason, for that model alone", () => {
    const accounts = store("routable", "not_routable");
    const off = namedAccountOff({ store: accounts, profileId: NAMED, ...ask });
    expect(off).toEqual({ profileId: NAMED, code: "model_not_offered" });
    expect(accountOffMessage(accounts, off!)).toMatch(/ doesn't offer this model\.$/);
    expect(namedAccountOff({ store: accounts, profileId: NAMED, provider: "xai", poolId: "team" })).toBeUndefined();
  });
});

describe("a router account that serves no model right now", () => {
  const accounts = store("routable", "not_routable");
  accounts.profiles[NAMED] = {
    type: "api_key",
    provider: "xai",
    key: "key-a", // secret-scan-ok: inert fixture
    accountKind: "subscription",
    servedModels: [],
    servedKinds: ["chat"],
    display: { status: "not_serving" },
    via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a", ref: "auth_a", label: "Router" },
  };

  it("is judged on its models only when a model is given", () => {
    const named = { store: accounts, profileId: NAMED, provider: "xai", poolId: "team" };
    expect(namedAccountOff(named)).toBeUndefined();
    expect(namedAccountOff({ ...named, modelId: "model-a" })).toEqual({ profileId: NAMED, code: "model_not_offered" });
  });
});

describe("a model picked with no account named", () => {
  it("may still use the provider's only account, though it is only when picked", () => {
    const accounts = store("not_routable", "not_routable");
    expect(resolveAuthProfileOrder({ store: accounts, ...ask, routableFor: "chat" })).toEqual([OTHER]);
  });
});
