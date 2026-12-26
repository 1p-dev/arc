import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const fixture = vi.hoisted(() => {
  const price = (input: number) => ({ input, output: input, cacheRead: 0, cacheWrite: 0 });
  return {
    key: "openai:key",
    rows: [] as Array<{ id: string; name: string; cost: ReturnType<typeof price> }>,
    price,
  };
});

vi.mock("../../catalog/curated-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../catalog/curated-models.js")>()),
  curatedBareModelCandidates: () => [],
  curatedProviderBilling: () => undefined,
  curatedRowsForProvider: (provider: string) => (provider === "openai" ? fixture.rows : []),
  isCuratedChatUnsupported: () => false,
  recommendedModelForProvider: () => undefined,
}));
vi.mock("../availability/evaluate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../availability/evaluate.js")>()),
  evaluateAvailability: () => ({ automatic: true, pickable: true, readyProfiles: [fixture.key] }),
}));
// The router's nearest model would be the dearer one whenever it may answer.
vi.mock("../routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/router.js")>()),
  nearestOfferedModel: ({ provider, only }: { provider: string; only?: ReadonlySet<string> }) => {
    const ids = [...(only ?? [])].map((ref) => ref.slice(provider.length + 1));
    const model = ids.includes("dearer") ? "dearer" : ids[0];
    return model ? { provider, model } : undefined;
  },
}));
vi.mock("../routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/store.js")>()),
  readUnavailableModelKeys: () => new Set<string>(),
}));
vi.mock("../routing/pools-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/pools-store.js")>()),
  readAccountPool: () => ({ accountOrder: [fixture.key] }),
}));
vi.mock("../auth-profiles/may-bill.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/may-bill.js")>()),
  storedProfileBill: () => "bills",
}));
vi.mock("../auth-profiles/routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/routability.js")>()),
  billingPhraseOfStoredProfile: () => "bills per use",
}));
vi.mock("../providers/model-declined-by-accounts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/model-declined-by-accounts.js")>()),
  accountDeclinesModel: () => false,
}));

import { resolvePaid } from "./next-step.js";

const store = {
  version: 1,
  profiles: {
    [fixture.key]: {
      type: "api_key",
      provider: "openai",
      key: "sk-test", // secret-scan-ok: inert fixture
      metadata: { displayName: "Spare" },
    },
  },
} as unknown as AuthProfileStore;

function paid() {
  return resolvePaid({
    cfg: undefined,
    store,
    poolId: "default",
    asked: { provider: "openai", model: "asked" },
    tried: new Set(["openai/asked"]),
    carries: () => true,
    keys: [],
    now: Date.now(),
  });
}

describe("resolvePaid on the asked provider's own models", () => {
  beforeEach(() => {
    fixture.rows = [];
  });

  it("offers one that lists no higher than the asked model, never a dearer one nearer to it", () => {
    fixture.rows = [
      { id: "asked", name: "Asked", cost: fixture.price(1) },
      { id: "dearer", name: "Dearer", cost: fixture.price(8) },
      { id: "level", name: "Level", cost: fixture.price(1) },
    ];
    expect(paid()).toMatchObject({ ref: "openai/level", profileId: fixture.key, bill: "bills" });
  });

  it("offers nothing when its only other model lists higher", () => {
    fixture.rows = [
      { id: "asked", name: "Asked", cost: fixture.price(1) },
      { id: "dearer", name: "Dearer", cost: fixture.price(8) },
    ];
    expect(paid()).toBeUndefined();
  });
});
