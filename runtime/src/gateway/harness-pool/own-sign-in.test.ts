import { describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import googlePlugin from "../../../extensions/google/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { pluginFamilyReader } from "./list-store.js";
import { harnessPoolList } from "./list.js";
import { harnessPoolProviders } from "./providers.js";

// Bundled plugins through vitest's own import, not the plugin loader:
// pluginFamilyReader asks each provider's plugin for its familyHarnesses,
// which would jiti-transpile the runtime's source graph behind them, 40-120 s
// on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, googlePlugin, googleAntigravityPlugin]);

/**
 * The account Arc keeps for Antigravity CLI's own sign-in on each computer (`google-antigravity:<nodeId>`, plan
 * A-1126-42) joins Antigravity CLI's list by itself, from canon (`login.provider`), with no plugin to name it; and the
 * list's providers are that sign-in's alone. Every other harness's providers and family are as they were.
 */

const NODE = "node-7f3a";
const ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);

function store(profiles: Record<string, unknown>): AuthProfileStore {
  return { version: 1, profiles } as unknown as AuthProfileStore;
}

const machine = {
  type: "machine",
  provider: GOOGLE_ANTIGRAVITY_PROVIDER,
  nodeId: NODE,
  status: "signed-in",
  statusAt: 1,
};

describe("Antigravity CLI's list", () => {
  it("names Antigravity CLI as the family of Google Antigravity's accounts, from canon", () => {
    const family = pluginFamilyReader(undefined);
    expect(family(GOOGLE_ANTIGRAVITY_PROVIDER)).toEqual(["antigravity"]);
    // Every other provider's family is its plugin's alone.
    expect(family("google")).not.toContain("antigravity");
    expect(family("anthropic")).not.toContain("antigravity");
  });

  it("is served by Google Antigravity's accounts alone, whatever a rule says", () => {
    const reads = { ruleModels: () => ["google/gemini-3-pro"], providerOfEntry: () => "google" };
    expect(harnessPoolProviders("antigravity", undefined, reads)).toEqual([GOOGLE_ANTIGRAVITY_PROVIDER]);
    expect(
      harnessPoolProviders(
        "antigravity",
        { scope: "harness:antigravity", use: ["google/gemini-3-pro"] } as never,
        reads,
      ),
    ).toEqual([GOOGLE_ANTIGRAVITY_PROVIDER]);
  });

  it("leaves every other harness's providers as they were", () => {
    const reads = { ruleModels: () => [], providerOfEntry: () => undefined };
    expect(harnessPoolProviders("claude", undefined, reads)).toEqual(["anthropic"]);
    expect(harnessPoolProviders("claude", undefined, reads)).not.toContain(GOOGLE_ANTIGRAVITY_PROVIDER);
  });

  it("takes in the computer's account by itself, until someone takes it out, and no other harness's list does", () => {
    const s = store({ [ID]: machine });
    const family = pluginFamilyReader(undefined);
    const joined = harnessPoolList({
      harness: "antigravity",
      record: undefined,
      store: s,
      familyHarnessesOf: family,
    });
    expect(joined.map((account) => account.profileId)).toEqual([ID]);
    expect(joined[0]).toMatchObject({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, family: true, canBill: false });
    expect(
      harnessPoolList({
        harness: "antigravity",
        record: { accounts: [], out: [ID] },
        store: s,
        familyHarnessesOf: family,
      }),
    ).toEqual([]);
    expect(harnessPoolList({ harness: "claude", record: undefined, store: s, familyHarnessesOf: family })).toEqual([]);
  });
});
