import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals, noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "../providers/router-account-lists.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { setModelSwitch, setRoutingDbPathForTests } from "../routing/store.js";
import { anotherAccountServesNow, sayWhenItBills } from "./another-account.js";
import type { AuthProfileStore } from "./types.js";

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

const NOW = Date.UTC(2026, 0, 5, 10, 0, 0);
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "another-account-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  resetAccountModelListsForTests(path.join(dir, "account-lists.json"));
  clearModelAccountRefusals();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  resetAccountModelListsForTests();
  clearModelAccountRefusals();
  fs.rmSync(dir, { recursive: true, force: true });
});

function twoAccounts(provider: string, over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  writeAccountPool({
    id: "team",
    name: "Team",
    isDefault: false,
    accountOrder: [`${provider}:a`, `${provider}:b`],
    strategy: { kind: "inherit" },
  });
  return {
    version: 1,
    profiles: {
      [`${provider}:a`]: { type: "api_key", provider, key: "key-a" }, // secret-scan-ok: inert fixture
      [`${provider}:b`]: { type: "api_key", provider, key: "key-b" }, // secret-scan-ok: inert fixture
    },
    ...over,
  };
}

const ask = (provider: string, store: AuthProfileStore) => ({
  store,
  namedAccount: `${provider}:a`,
  provider,
  modelId: "model-a",
  poolId: "team" as string | undefined,
  context: { unattended: false, outside: false },
  now: NOW,
});

describe("anotherAccountServesNow", () => {
  it("is true for another account of the chat's pool, and false with no pool known or a pool that is gone", () => {
    const question = ask("xai", twoAccounts("xai"));
    expect(anotherAccountServesNow(question)).toBe(true);
    expect(anotherAccountServesNow({ ...question, poolId: undefined })).toBe(false);
    expect(anotherAccountServesNow({ ...question, poolId: "gone" })).toBe(false);
  });

  it("leaves out an account switched off for the kind of turn the chat has", () => {
    const off = { "xai:b": { allowed: false, by: "operator", at: "2026-01-01T00:00:00.000Z" } };
    const question = ask("xai", twoAccounts("xai", { othersUse: off } as Partial<AuthProfileStore>));
    expect(anotherAccountServesNow(question)).toBe(true);
    expect(anotherAccountServesNow({ ...question, context: { unattended: false, outside: true } })).toBe(false);
  });

  it("leaves out an account whose own model list lacks the model", async () => {
    const question = ask("xai", twoAccounts("xai"));
    expect(anotherAccountServesNow(question)).toBe(true);
    await recordAccountModelList("xai", "xai:b", { models: [], fetchedAt: NOW });
    expect(anotherAccountServesNow(question)).toBe(false);
  });

  it("leaves out an account that has just refused the model", () => {
    const question = ask("xai", twoAccounts("xai"));
    noteModelRefusedByAccount({ provider: "xai", modelId: "model-a", profileId: "xai:b", now: NOW });
    expect(anotherAccountServesNow(question)).toBe(false);
  });

  it("leaves out an account used only when picked, on a plan and with the model always allowed too", () => {
    const onPlan = (name: string) => ({ type: "token", provider: "anthropic", token: `token-${name}` }); // secret-scan-ok: inert fixture
    const profiles = { "anthropic:a": onPlan("a"), "anthropic:b": onPlan("b") } as AuthProfileStore["profiles"];
    const placed = (place: "routable" | "not_routable") =>
      ask(
        "anthropic",
        twoAccounts("anthropic", { profiles, accountPlace: { "anthropic:a": "routable", "anthropic:b": place } }),
      );
    setModelSwitch("chat", "anthropic/model-a", "always");
    expect(anotherAccountServesNow(placed("routable"))).toBe(true);
    expect(anotherAccountServesNow(placed("not_routable"))).toBe(false);
  });

  it("is false for a provider that allows no move between accounts", () => {
    expect(anotherAccountServesNow(ask("google-antigravity", twoAccounts("google-antigravity")))).toBe(false);
  });
});

describe("sayWhenItBills", () => {
  const store = {
    version: 1,
    profiles: {
      "xai:key": { type: "api_key", provider: "xai", key: "key" }, // secret-scan-ok: inert fixture
      "anthropic:plan": { type: "token", provider: "anthropic", token: "token" }, // secret-scan-ok: inert fixture
    },
  } as unknown as AuthProfileStore;
  const lineFor = (profileId: string) => {
    const notice = { text: "Moved.", operatorText: "Moved to B." };
    sayWhenItBills(notice, { store, profileId, modelId: "model-a" });
    return notice;
  };

  it("adds that the account bills per use to both wordings, and nothing for one on a plan", () => {
    expect(lineFor("xai:key")).toEqual({
      text: "Moved. The account serving now bills per use.",
      operatorText: "Moved to B. The account serving now bills per use.",
    });
    expect(lineFor("anthropic:plan")).toEqual({ text: "Moved.", operatorText: "Moved to B." });
  });
});
