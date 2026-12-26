import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import type { HarnessPoolRecord } from "./list.js";
import { seedHarnessPools, type HarnessPoolSeedDeps } from "./seed.js";

// The upgrade to harness lists: each harness's pool as it stood before (the accounts routing offered for chat for each
// provider its rule's models name, in the operator's order) is kept as its list, less the keys that bill, so what
// served a harness still serves it. Once, and never over a list already there.

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const NOW = 1_800_000_000_000;
const signIn = (provider: string) => ({
  type: "oauth",
  provider,
  access: "tok",
  refresh: "r",
  expires: NOW + 3_600_000,
});
const key = (provider: string) => ({ type: "api_key", provider, key: "sk-test" }); // secret-scan-ok: a test fixture

function world(table: ModelRoutingConfig = {}) {
  const records = new Map<string, HarnessPoolRecord>();
  let seededAt: number | undefined;
  const store = {
    version: 1,
    profiles: {
      "anthropic:home": signIn("anthropic"),
      "anthropic:work": signIn("anthropic"),
      "anthropic:key": key("anthropic"),
      "openai-codex:chatgpt": signIn("openai-codex"),
    },
    order: { anthropic: ["anthropic:work", "anthropic:key", "anthropic:home"] },
  } as unknown as AuthProfileStore;
  const providers: Record<string, string[]> = { claude: ["anthropic"], codex: ["openai-codex"] };
  const deps: HarnessPoolSeedDeps = {
    now: NOW,
    store: () => store,
    table: () => table,
    providers: (harness) => providers[harness] ?? [],
    seededAt: () => seededAt,
    mark: (at) => {
      seededAt = at;
    },
    add: (harness, record) => {
      if (records.has(harness)) {
        return false;
      }
      records.set(harness, record);
      return true;
    },
  };
  return { records, deps, providers, seeded: () => seededAt };
}

const ids = (record: HarnessPoolRecord | undefined) => record?.accounts.map((entry) => entry.profileId);

describe("the upgrade to harness lists", () => {
  it("keeps each harness's plan accounts in the order they were tried, and not the key that billed", () => {
    const w = world();

    expect(seedHarnessPools(w.deps)).toEqual(["claude", "codex"]);
    expect(ids(w.records.get("claude"))).toEqual(["anthropic:work", "anthropic:home"]);
    expect(ids(w.records.get("codex"))).toEqual(["openai-codex:chatgpt"]);
    expect(w.seeded()).toBe(NOW);
  });

  it("keeps another family's plan accounts that served a harness's rule, as on mai's Codex rule naming a Claude model", () => {
    const w = world({
      rules: [
        {
          id: "harness-codex",
          when: [{ provider: "scope", value: "harness:codex" }],
          use: { models: ["anthropic/claude-opus-5-5"] },
        },
      ],
    });
    w.providers.codex = ["anthropic"];

    seedHarnessPools(w.deps);
    expect(ids(w.records.get("codex"))).toEqual(["anthropic:work", "anthropic:home"]);
  });

  it("gives a harness only a rule names a list too", () => {
    const w = world({
      rules: [
        {
          id: "harness-kimi",
          when: [{ provider: "scope", value: ["harness:kimi"] }],
          use: { models: ["anthropic/claude-opus-5-5"] },
        },
      ],
    });
    w.providers.kimi = ["anthropic"];

    expect(seedHarnessPools(w.deps)).toContain("kimi");
  });

  it("keeps a plan account the operator parked, which serves again once they turn it back on", () => {
    const w = world();
    w.deps.store().operatorDisabled = { "anthropic:home": { at: NOW - 1000 } } as never;

    seedHarnessPools(w.deps);
    expect(ids(w.records.get("claude"))).toEqual(["anthropic:work", "anthropic:home"]);
  });

  it("never writes over a list already there, and runs once", () => {
    const w = world();
    w.records.set("claude", { accounts: [{ profileId: "anthropic:home" }] });

    expect(seedHarnessPools(w.deps)).toEqual(["codex"]);
    expect(ids(w.records.get("claude"))).toEqual(["anthropic:home"]);

    w.records.clear();
    expect(seedHarnessPools(w.deps)).toEqual([]);
    expect(w.records.size).toBe(0);
  });
});
