/**
 * The provider access seam and "only when you pick it is never a fallback" (Frank, 7 Dec 12:55, T-1207): a side call
 * that names its provider or model on purpose (web search, image tools, embeddings) is not the pick of a kept-out
 * account. While another account of the provider is placed for the kind, off in Arc or cooling, the kept-out one
 * serves nothing and its key is never read; a provider whose only way in is a kept-out account still serves.
 */
import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  productionProviderAccessDeps,
  type ProviderAccessDeps,
  providerAccessStatus,
  resolveProviderAccess,
} from "./provider-access.js";

const HOUR = 60 * 60 * 1000;
const PLACED = "brave:placed";
const PICKED = "brave:picked";
const INSIDE = { outside: false, unattended: false };

function store(placed: "off" | "cooling" | "absent"): AuthProfileStore {
  const now = Date.now();
  return {
    version: 1,
    profiles: {
      ...(placed === "absent" ? {} : { [PLACED]: { type: "api_key", provider: "brave", key: "fixture-placed" } }), // secret-scan-ok: inert fixture
      [PICKED]: { type: "api_key", provider: "brave", key: "fixture-picked" }, // secret-scan-ok: inert fixture
    },
    order: { brave: placed === "absent" ? [PICKED] : [PLACED, PICKED] },
    accountKindPlaces: { [PICKED]: { places: { "web-search": "not_routable" } } },
    ...(placed === "off"
      ? { arcUse: { [PLACED]: { allowed: false, by: "operator", at: new Date(now).toISOString() } } }
      : {}),
    ...(placed === "cooling"
      ? { usageStats: { [PLACED]: { cooldownUntil: now + 3 * HOUR, usageCooldownUntil: now + 3 * HOUR } } }
      : {}),
  } as AuthProfileStore;
}

function deps(held: AuthProfileStore) {
  const resolveKey = vi.fn(async () => "fixture-key"); // secret-scan-ok: inert fixture
  const access: ProviderAccessDeps = {
    ...productionProviderAccessDeps,
    authStore: () => held,
    providerRow: () => undefined,
    resolveKey,
  };
  return { access, resolveKey };
}

const ON_PURPOSE = { provider: "brave", kind: "web-search" as const, onPurpose: true, turnContext: INSIDE };

describe("a side call named on purpose never falls back to an only-when-picked account (T-1207)", () => {
  it("the placed account off in Arc: refused in plain words, no key read", async () => {
    const { access, resolveKey } = deps(store("off"));
    const answer = await resolveProviderAccess(ON_PURPOSE, access);
    expect(answer).toMatchObject({ ok: false, reason: "only-when-picked" });
    expect(resolveKey).not.toHaveBeenCalled();
    const message = (answer as { message?: string }).message ?? "";
    expect(message).toContain("is switched off in Arc");
    expect(message).toContain("only when you pick it");
    expect(message).not.toContain(PICKED);
    // The pages read the same answer: the account is not shown as serving.
    expect(providerAccessStatus(ON_PURPOSE, access)).toMatchObject({ ok: false, reason: "only-when-picked" });
  });

  // osc-review's P2 at 48635b28c1 (T-1207 Done Gate): read by an outsider, the refusal is the reason only, never the
  // operator's account labels, the model picker or the Used for panel; the operator's own turn keeps today's words.
  it("an outsider's web search is told the reason only; the operator's keeps the accounts and where to pick", async () => {
    for (const placed of ["off", "cooling"] as const) {
      const { access, resolveKey } = deps(store(placed));
      const outsiders = await resolveProviderAccess(
        { ...ON_PURPOSE, turnContext: { outside: true, unattended: false } },
        access,
      );
      expect(outsiders).toMatchObject({
        ok: false,
        reason: "only-when-picked",
        message: "This isn't used automatically in this chat.",
      });
      expect((outsiders as { message?: string }).message).not.toMatch(/Brave|placed|picked|picker|Used for|Admin/);
      expect(resolveKey).not.toHaveBeenCalled();
      const operators = await resolveProviderAccess(ON_PURPOSE, access);
      expect((operators as { message?: string }).message).toMatch(/only when you pick it.*Used for panel/);
    }
  });

  it("the placed account cooling: refused the same way", async () => {
    const { access, resolveKey } = deps(store("cooling"));
    await expect(resolveProviderAccess(ON_PURPOSE, access)).resolves.toMatchObject({
      ok: false,
      reason: "only-when-picked",
    });
    expect(resolveKey).not.toHaveBeenCalled();
  });

  it("an allowed model chosen by itself does not lift it either", async () => {
    const { access, resolveKey } = deps(store("off"));
    await expect(
      resolveProviderAccess({ provider: "brave", kind: "web-search", allowed: true, turnContext: INSIDE }, access),
    ).resolves.toMatchObject({ ok: false, reason: "only-when-picked" });
    expect(resolveKey).not.toHaveBeenCalled();
  });

  it("the provider's only way in: its sole account, only when picked, serves a call named on purpose", async () => {
    const { access } = deps(store("absent"));
    await expect(resolveProviderAccess(ON_PURPOSE, access)).resolves.toMatchObject({ ok: true, profileId: PICKED });
  });

  it("the account named on purpose (preferredProfile) serves", async () => {
    const { access } = deps(store("off"));
    await expect(resolveProviderAccess({ ...ON_PURPOSE, preferredProfile: PICKED }, access)).resolves.toMatchObject({
      ok: true,
      profileId: PICKED,
    });
  });

  it("a kept-out account this turn may not use at all is named by the turn's refusal, not offered as a pick", async () => {
    const held = store("off");
    held.othersUse = { [PICKED]: { allowed: false, by: "operator", at: new Date().toISOString() } };
    const { access, resolveKey } = deps(held);
    const answer = await resolveProviderAccess(
      { ...ON_PURPOSE, turnContext: { outside: true, unattended: false } },
      access,
    );
    expect(answer).toMatchObject({ ok: false, reason: "not-for-others", refusal: "not_for_others" });
    expect(resolveKey).not.toHaveBeenCalled();
  });
});
