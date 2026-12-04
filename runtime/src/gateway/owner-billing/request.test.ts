// The `account-billing` card (review-693 fix (a)): its check, its Allow through the shared path as the agent's change
// the operator allowed, Allow writing nothing when the account's billing changed since the card showed it, and the
// shared path refusing an agent's Flat rate or Free that carries no operator Allow, whatever brought it there.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerBillingView } from "../../canon/owner-billing.js";
import {
  normalizeAccountBillingRequestChange,
  type AccountBillingRequestChange,
} from "../../canon/permission-requests-billing.js";
import {
  applyConnectionBilling,
  applyModelBilling,
  ownerBillingChangeNeedsOperator,
  ownerBillingDigest,
} from "./apply.js";
import { applyAccountBillingRequest, checkAccountBillingChange } from "./request.js";

const AT = "2026-11-30T20:00:00.000Z";

const ok = (mode: string | null) => ({
  ok: true as const,
  ownerBilling: {
    configurable: true as const,
    ...(mode ? { default: { mode, by: "agent", at: AT, session: "s" } } : {}),
    models: {},
  },
});
const writers = {
  setAccount: vi.fn(async (params: { mode: string | null }) => ok(params.mode) as never),
  setModel: vi.fn(async (params: { mode: string | null }) => ok(params.mode) as never),
  clearModels: vi.fn(async () => ok(null) as never),
};
const invalidate = vi.fn();

const PAYING: OwnerBillingView = {
  configurable: true,
  default: { mode: "pay_per_use", by: "operator", at: AT },
  models: {},
};

/** `null` stands for an account that is no longer a router or custom connection. */
function deps(view: OwnerBillingView | null = PAYING) {
  return { ...writers, invalidate, agentDir: () => "/tmp/agent", readView: () => view ?? undefined };
}

function card(overrides: Partial<AccountBillingRequestChange> = {}): AccountBillingRequestChange {
  return {
    kind: "account-billing",
    profileId: "cliproxy:default",
    provider: "cliproxy",
    label: "CLIProxyAPI",
    mode: "flat_rate",
    before: "pay_per_use",
    digest: ownerBillingDigest("cliproxy:default", PAYING),
    ...overrides,
  };
}

const RECORD = { sessionKey: "agent:main:main", requesterId: "main", reason: "it runs on subscriptions" };

beforeEach(() => {
  for (const fn of [writers.setAccount, writers.setModel, writers.clearModels, invalidate]) {
    fn.mockClear();
  }
});

describe("the account-billing card", () => {
  it("is checked against the account as it stands", () => {
    expect(checkAccountBillingChange(card(), deps())).toBeNull();
    expect(checkAccountBillingChange(card(), deps(null))).toContain("not a router or custom connection");
    expect(checkAccountBillingChange(card({ digest: "0".repeat(64) }), deps())).toContain("changed since you read it");
  });

  it("Allow writes through the shared path as the agent's change the operator allowed", async () => {
    await applyAccountBillingRequest(card(), RECORD, deps());
    expect(writers.setAccount).toHaveBeenCalledWith({
      profileId: "cliproxy:default",
      mode: "flat_rate",
      agentDir: "/tmp/agent",
      setBy: { by: "agent", session: "agent:main:main", reason: "it runs on subscriptions", allowedBy: "operator" },
    });
    expect(invalidate).toHaveBeenCalledWith("providers.setBilling");
  });

  it("Allow writes nothing when the account's billing changed since the card showed it", async () => {
    const changed: OwnerBillingView = { ...PAYING, models: { "gpt-x": { mode: "free", by: "operator", at: AT } } };
    await expect(applyAccountBillingRequest(card(), RECORD, deps(changed))).rejects.toThrow(
      "billing changed since this was asked",
    );
    // Review-801 P2-1: marked stale, so the card drops Allow and says billing changed, as a use_for card does.
    await expect(applyAccountBillingRequest(card(), RECORD, deps(changed))).rejects.toMatchObject({
      name: "PermissionRequestStaleError",
      what: "billing",
    });
    await expect(applyAccountBillingRequest(card(), RECORD, deps(null))).rejects.toThrow("Nothing was changed");
    expect(writers.setAccount).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("Allow sets one model, or drops the overrides, as the card says", async () => {
    await applyAccountBillingRequest(card({ modelId: "gpt-x", mode: "free" }), RECORD, deps());
    expect(writers.setModel).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "gpt-x",
        mode: "free",
        setBy: expect.objectContaining({ allowedBy: "operator" }),
      }),
    );
    await applyAccountBillingRequest(card({ mode: undefined, clearModelOverrides: true }), RECORD, deps());
    expect(writers.clearModels).toHaveBeenCalledTimes(1);
  });
});

describe("the shared path refuses an agent's Flat rate or Free without the operator's Allow", () => {
  const agent = { by: "agent" as const, session: "agent:main:main", reason: "trust me" };

  it("for the connection and for one model, writing nothing", async () => {
    const conn = await applyConnectionBilling({ profileId: "cliproxy:default", mode: "free" }, agent, deps());
    expect(conn.ok).toBe(false);
    expect(conn.ok ? "" : conn.error.message).toContain("operator's Allow");
    const model = await applyModelBilling(
      { profileId: "cliproxy:default", modelId: "m", mode: "flat_rate" },
      agent,
      deps(),
    );
    expect(model.ok).toBe(false);
    expect(writers.setAccount).not.toHaveBeenCalled();
    expect(writers.setModel).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("takes the agent's Pay per use and Not set, and the operator's own choice, as before", async () => {
    expect((await applyConnectionBilling({ profileId: "cliproxy:default", mode: null }, agent, deps())).ok).toBe(true);
    expect(
      (await applyConnectionBilling({ profileId: "cliproxy:default", mode: "free" }, { by: "operator" }, deps())).ok,
    ).toBe(true);
  });
});

describe("ownerBillingChangeNeedsOperator", () => {
  const flat: OwnerBillingView = {
    configurable: true,
    default: { mode: "flat_rate", by: "operator", at: AT },
    models: {
      "gpt-x": { mode: "pay_per_use", by: "operator", at: AT },
      "gpt-f": { mode: "free", by: "operator", at: AT },
    },
  };
  it("is true only for a change that stops something counting as able to bill", () => {
    const p = "cliproxy:default";
    expect(ownerBillingChangeNeedsOperator(PAYING, { profileId: p, mode: "flat_rate" })).toBe(true);
    expect(ownerBillingChangeNeedsOperator(PAYING, { profileId: p, mode: "free", modelId: "m" })).toBe(true);
    expect(ownerBillingChangeNeedsOperator(PAYING, { profileId: p, mode: null })).toBe(false);
    expect(ownerBillingChangeNeedsOperator(flat, { profileId: p, mode: "pay_per_use" })).toBe(false);
    expect(ownerBillingChangeNeedsOperator(flat, { profileId: p, mode: "free" })).toBe(false);
    expect(ownerBillingChangeNeedsOperator(flat, { profileId: p, mode: null, modelId: "gpt-x" })).toBe(true);
    expect(ownerBillingChangeNeedsOperator(flat, { profileId: p, mode: null, modelId: "gpt-f" })).toBe(false);
    expect(ownerBillingChangeNeedsOperator(flat, { profileId: p, clearModelOverrides: true })).toBe(true);
    expect(ownerBillingChangeNeedsOperator(PAYING, { profileId: p, clearModelOverrides: true })).toBe(false);
  });
});

describe("the card's change, as the canon reads it", () => {
  it("keeps a well-formed card and refuses a malformed one", () => {
    const raw = { ...card(), modelId: "gpt-x" };
    expect(normalizeAccountBillingRequestChange(raw)).toEqual({ ok: true, change: raw });
    expect(normalizeAccountBillingRequestChange({ ...raw, digest: "short" }).ok).toBe(false);
    expect(normalizeAccountBillingRequestChange({ ...raw, mode: "included" }).ok).toBe(false);
    expect(normalizeAccountBillingRequestChange({ ...raw, clearModelOverrides: true }).ok).toBe(false);
    expect(normalizeAccountBillingRequestChange({ ...raw, label: "two\nlines" }).ok).toBe(false);
    const { mode: _m, modelId: _id, ...noMode } = raw;
    expect(normalizeAccountBillingRequestChange(noMode).ok).toBe(false);
  });
});
