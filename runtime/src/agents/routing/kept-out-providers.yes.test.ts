import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";

// Frank, 2026-11-16 (the production sweep's answer 2): once the operator's yes is kept, a key with no place and no
// yes is kept out of a use that bills, even on a store that stores no place at all (the reader's short-circuit).

const mocks = vi.hoisted(() => ({ store: { version: 1, profiles: {} } as AuthProfileStore }));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => mocks.store,
}));

const { resolveKeptOutProviders, resetKeptOutProviderCache } = await import("./kept-out-providers.js");

const key = { type: "api_key" as const, provider: "openai", key: "sk-o" }; // secret-scan-ok

describe("a key with no place and no yes, on a store with no places", () => {
  beforeEach(() => resetKeptOutProviderCache());

  it("is kept out once the yes is kept, and was not before", () => {
    mocks.store = { version: 1, profiles: { "openai:key": key } };
    expect(resolveKeptOutProviders({ connectedIds: ["openai"] }).has("openai")).toBe(false);
    resetKeptOutProviderCache();
    mocks.store = { version: 1, profiles: { "openai:key": key }, accountYesSince: 1 };
    expect(resolveKeptOutProviders({ connectedIds: ["openai"] }).get("openai")).toMatchObject({ canBill: true });
  });
});
