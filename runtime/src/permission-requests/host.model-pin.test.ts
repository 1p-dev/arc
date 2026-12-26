/**
 * The host's side of a `model-pin` request: the card is raised only for a model
 * the pin gate would refuse (blocked for chat, or on an account kept out of
 * chat), and approving stores one grant that the pin writer spends.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles.js";
import { readAccountPlace, readAccountYes, storedAccountPlace } from "../agents/auth-profiles/routability.js";
import { MODEL_PIN_GRANT_TTL_MS } from "../agents/model-pin-approval.js";
import { oneCallGrantKey } from "../agents/one-call-grant.js";
import { setCatalogChangedSink } from "../agents/providers/events.js";
import {
  closeRoutingStore,
  readModelSwitches,
  redeemModelPinGrant,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "../agents/routing/store.js";
import type { PermissionRequestChange } from "../canon/permission-requests.js";
import { currentProviderOrders } from "../gateway/server-methods/kind-positions.js";

const billingSpy = vi.hoisted(() => ({
  override: undefined as ((provider: string, kind: string, modelId?: string) => string | undefined) | undefined,
  switchError: undefined as Error | undefined,
}));

vi.mock("../agents/routing/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/routing/store.js")>();
  return {
    ...actual,
    setModelSwitch: (...args: Parameters<typeof actual.setModelSwitch>) => {
      if (billingSpy.switchError) {
        throw billingSpy.switchError;
      }
      return actual.setModelSwitch(...args);
    },
  };
});

vi.mock("../agents/model-billing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/model-billing.js")>();
  return {
    ...actual,
    billingPhraseServingKind: (
      provider: string,
      kind: Parameters<typeof actual.billingPhraseServingKind>[1],
      modelId?: string,
      opts?: Parameters<typeof actual.billingPhraseServingKind>[3],
    ) =>
      (billingSpy.override?.(provider, kind, modelId) as
        | ReturnType<typeof actual.billingPhraseServingKind>
        | undefined) ?? actual.billingPhraseServingKind(provider, kind, modelId, opts),
  };
});

import { createPermissionRequestHost } from "./host.js";
import type { PermissionRequestRecord } from "./registry.js";

const change: PermissionRequestChange = {
  kind: "model-pin",
  provider: "player-one-fixture-host",
  model: "fixture-flagship",
  label: "Fixture Flagship",
};
const key = "player-one-fixture-host/fixture-flagship";

const host = createPermissionRequestHost({
  appendSystemEntry: async () => undefined,
  deliverSystemSessionInput: async () => undefined,
  log: { info: () => {}, warn: () => {} },
});
const helper = { id: "helper", name: "Helper", sandboxed: false };

function record(asked: PermissionRequestChange = change): PermissionRequestRecord {
  return {
    id: "req-1",
    requesterId: "helper",
    requesterName: "Helper",
    targetId: "helper",
    targetName: "Helper",
    change: asked,
    question: "Helper asks to use Fixture Flagship",
    asked: "use Fixture Flagship",
    status: "pending",
    createdAtMs: 0,
    expiresAtMs: 1,
  };
}

describe("the host and a model-pin request", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("raises the card for a model that is kept out, and says so when it is not", async () => {
    setAgentsMayAskOutsideRouting(true);
    expect(await host.checkChange?.(helper, change)).toContain("needs no approval");
    setModelNotRoutable(key, true);
    expect(await host.checkChange?.(helper, change)).toBeNull();
  });

  it("raises no card while the operator has not let agents ask for models outside routing", async () => {
    setModelNotRoutable(key, true);
    expect(await host.checkChange?.(helper, change)).toContain("has not allowed agents to ask");
    const allow = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "openai",
      rowKey: "openai/gpt-6",
      label: "GPT-6",
    };
    expect(await host.checkChange?.(helper, allow as PermissionRequestChange)).toContain(
      "has not allowed agents to ask",
    );
    // An account's use_for card is the operator's own yes on its terms, as the last step of adding it is: not behind it.
    const place = {
      kind: "account-place",
      routingKind: "chat",
      profileId: "openai:key",
      provider: "openai",
      label: "openai:key",
    };
    expect(await host.checkChange?.(helper, place as PermissionRequestChange)).toBeNull();
  });

  it("stores one grant on approval, spent by the first pin and good for the window", async () => {
    setModelNotRoutable(key, true);
    await host.apply(record());
    expect(redeemModelPinGrant(key)).toBe(true);
    expect(redeemModelPinGrant(key)).toBe(false);
    await host.apply(record());
    expect(redeemModelPinGrant(key, Date.now() + MODEL_PIN_GRANT_TTL_MS + 1_000)).toBe(false);
  });
});

// Frank, 2026-11-16: a one-off call naming a model outside the routing asks first. The yes on a one-call card is that
// call's, under its own key: a pin never spends it, and it never lets a pin through.
describe("the host and a model-pin request for one call of a kind", () => {
  const once: PermissionRequestChange = {
    ...change,
    routingKind: "image-generation",
    rowKey: key,
    page: "Image Models > Generation",
  };
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("raises the card only while agents may ask, and stores one grant for that kind's call, not a pin's", async () => {
    setAgentsMayAskOutsideRouting(false);
    expect(await host.checkChange?.(helper, once)).toContain("has not allowed agents to ask");
    setAgentsMayAskOutsideRouting(true);
    expect(await host.checkChange?.(helper, once)).toBeNull();
    await host.apply({ ...record(once), sessionKey: "agent:helper:main" });
    expect(redeemModelPinGrant(key)).toBe(false);
    // Held by the chat that asked (the record's), so no other chat or agent spends it.
    expect(redeemModelPinGrant(oneCallGrantKey("image-generation", key, "agent:other:main"))).toBe(false);
    expect(redeemModelPinGrant(oneCallGrantKey("image-generation", key, "agent:helper:main"))).toBe(true);
    expect(redeemModelPinGrant(oneCallGrantKey("image-generation", key, "agent:helper:main"))).toBe(false);
    // A card with no chat on record is held by its agent.
    await host.apply(record(once));
    expect(redeemModelPinGrant(oneCallGrantKey("image-generation", key, "agent:helper"))).toBe(true);
  });

  it("raises no card for a row turned off for the kind", async () => {
    setAgentsMayAskOutsideRouting(true);
    setModelSwitch("image-generation", key, "off");
    expect(await host.checkChange?.(helper, once)).toContain("is turned off for");
  });
});

// The review of Turn off, 2026-11-15: approving a model-allow card wrote "always" over an off switch, turning the
// model back on although only the operator's Turn back on may. It stays off, and the card says so.
describe("the host and a model-allow request for a model turned off for the kind", () => {
  const rowKey = "openai/gpt-image-2";
  const allow: PermissionRequestChange = {
    kind: "model-allow",
    routingKind: "image-generation",
    provider: "openai",
    rowKey,
    label: "GPT Image 2",
  };

  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    setAgentsMayAskOutsideRouting(true);
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("raises no card for it, and allows it when it is not off", async () => {
    expect(await host.checkChange?.(helper, allow)).toBeNull();
    setModelSwitch("image-generation", rowKey, "off");
    expect(await host.checkChange?.(helper, allow)).toContain(`${rowKey} is turned off for`);
  });

  it("keeps it off when a card raised before it was turned off is approved, and says so", async () => {
    setModelSwitch("image-generation", rowKey, "off");
    await expect(host.apply(record(allow))).rejects.toThrow(/^Nothing was changed\. .* is turned off for/);
    expect(readModelSwitches("image-generation")).toMatchObject({ off: [rowKey], allowed: [] });
  });
});

// The routing experience: the gate refuses a pin to a model on an account kept
// out of chat, so the host must raise the card for it too, or the agent could
// never get the operator's yes.
describe("the host and a model-pin request on an account kept out of chat", () => {
  let restoreEnv: (() => void) | undefined;
  const keptOut: PermissionRequestChange = { kind: "model-pin", provider: "openai", model: "gpt-6", label: "GPT-6" };

  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "host-model-pin-account-"));
    restoreEnv = () => {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
    };
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "openai:key": { type: "api_key", provider: "openai", key: "sk-o" }, // secret-scan-ok
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      },
      accountPlace: { "openai:key": "not_routable" },
    });
    // The operator lets agents ask for models outside routing: with the switch off no card is raised at all.
    setAgentsMayAskOutsideRouting(true);
  });
  afterEach(() => {
    restoreEnv?.();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("raises the card for a model whose account is kept out, and not for one whose account is used automatically", async () => {
    expect(await host.checkChange?.(helper, keptOut)).toBeNull();
    const served: PermissionRequestChange = { ...keptOut, provider: "anthropic", model: "opus" };
    expect(await host.checkChange?.(helper, served)).toContain("needs no approval");
  });

  it("switches on the account matching the row phrase when approving a model-allow card", async () => {
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + 3_600_000,
        },
      },
      order: { anthropic: ["anthropic:key", "anthropic:plan"] },
      accountPlace: { "anthropic:key": "not_routable", "anthropic:plan": "not_routable" },
    });

    const allowCard: PermissionRequestChange = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "anthropic",
      rowKey: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet",
      accountGoesOn: "can_bill",
    };
    const changed = vi.fn();
    const readOrders = vi.fn(() => ({ purposes: {} }) as never);
    const now = Date.now();
    await currentProviderOrders({ now, read: readOrders });
    setCatalogChangedSink(changed);
    try {
      await host.apply(record(allowCard));
      // Already on: nothing is placed, so the pages have nothing to read again.
      await host.apply(record(allowCard));
    } finally {
      setCatalogChangedSink(null);
    }
    expect(changed.mock.calls).toEqual([["permission.model-allow"]]);
    // The orders kept a moment ago are read again.
    await currentProviderOrders({ now, read: readOrders });
    expect(readOrders).toHaveBeenCalledTimes(2);

    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    expect(readAccountPlace(store, "anthropic:plan", "chat")).toBe("routable");
    expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
  });

  it("refuses a model-allow card without writing the account or switch when no account matches the row phrase", async () => {
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      },
      accountPlace: { "anthropic:key": "not_routable" },
    });

    const allowCard: PermissionRequestChange = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "anthropic",
      rowKey: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet",
    };
    billingSpy.override = () => "in_your_plan";
    try {
      await expect(host.apply(record(allowCard))).rejects.toThrow(
        "No Claude account bills the way this model is shown, so nothing was switched on. To use one anyway, switch it on in Accounts & Pools, where you can see how each account bills.",
      );
    } finally {
      billingSpy.override = undefined;
    }

    expect(readModelSwitches("chat").allowed).toEqual([]);
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
  });

  it("writes nothing on a model-allow card for an account whose every use waits, and says where to answer", async () => {
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: Date.now() + 3_600_000,
        },
      },
      accountPlace: { "anthropic:plan": "not_routable" },
      accountKindPlaces: { "anthropic:plan": { places: {}, stepOpenAt: 1, everyUseWaits: true } },
    });
    const allowCard: PermissionRequestChange = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "anthropic",
      rowKey: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet",
    };
    await expect(host.apply(record(allowCard))).rejects.toThrow(
      "Switch the use on in the account's Used for panel on the Accounts page",
    );
    expect(readModelSwitches("chat").allowed).toEqual([]);
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    expect(readAccountPlace(store, "anthropic:plan", "chat")).toBe("not_routable");
  });

  it("restores the account's earlier place and yes without clearing other allowed models when setModelSwitch throws on a model-allow card", async () => {
    setModelSwitch("chat", "anthropic/claude-opus-4-6", "always");
    saveAuthProfileStore({
      version: 1,
      profiles: {
        "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
      },
      accountPlace: { "anthropic:key": "not_routable" },
    });

    const allowCard: PermissionRequestChange = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "anthropic",
      rowKey: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet",
      accountGoesOn: "can_bill",
    };
    billingSpy.switchError = new Error("routing store unavailable");
    try {
      await expect(host.apply(record(allowCard))).rejects.toThrow("routing store unavailable");
    } finally {
      billingSpy.switchError = undefined;
    }

    expect(readModelSwitches("chat").allowed).toEqual(["anthropic/claude-opus-4-6"]);
    clearRuntimeAuthProfileStoreSnapshots();
    const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    expect(storedAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
    expect(readAccountYes(store, "anthropic:key", "chat")).toBeUndefined();
    expect(readAccountPlace(store, "anthropic:key", "chat")).toBe("not_routable");
  });

  describe("a model-allow card whose account changed since it was raised", () => {
    const KEY = "anthropic:key";
    const PLAN = "anthropic:plan";
    const card: PermissionRequestChange = {
      kind: "model-allow",
      routingKind: "chat",
      provider: "anthropic",
      rowKey: "anthropic/claude-sonnet-4-6",
      label: "Claude Sonnet",
    };
    const seed = (withPlan: boolean) =>
      saveAuthProfileStore({
        version: 1,
        accountYesSince: 1,
        profiles: {
          [KEY]: { type: "api_key", provider: "anthropic", key: "sk-a" }, // secret-scan-ok
          ...(withPlan
            ? {
                [PLAN]: {
                  type: "oauth" as const,
                  provider: "anthropic",
                  access: "a",
                  refresh: "r",
                  expires: Date.now() + 3_600_000,
                },
              }
            : {}),
        },
        accountPlace: { [KEY]: "not_routable", ...(withPlan ? { [PLAN]: "not_routable" as const } : {}) },
      });
    const stored = () => {
      clearRuntimeAuthProfileStoreSnapshots();
      return ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
    };

    it.each([
      { name: "it named no account and one would go on", said: {} },
      { name: "it said nothing could bill and the account now can", said: { accountGoesOn: "cannot_bill" as const } },
    ])("writes nothing and asks again when $name", async ({ said }) => {
      seed(false);
      await expect(host.apply(record({ ...card, ...said }))).rejects.toMatchObject({
        name: "PermissionRequestStaleError",
        what: "uses",
        message:
          "Nothing was changed. The account has changed since this was asked, so approving would switch on more than the card says. Tell the agent to ask again.",
      });
      expect(readModelSwitches("chat").allowed).toEqual([]);
      expect(storedAccountPlace(stored(), KEY, "chat")).toBe("not_routable");
      expect(readAccountYes(stored(), KEY, "chat")).toBeUndefined();
    });

    it.each([
      {
        name: "was switched off",
        places: {},
        off: true,
        what: "uses",
        says: "would no longer run on the account this card names",
      },
      {
        name: "gave way to another one that is on",
        places: { "my-router:two": "routable" },
        off: true,
        what: "uses",
        says: "would no longer run on the account this card names",
      },
      {
        name: "bills anew",
        places: {},
        off: false,
        what: "billing",
        says: "Paid Y's billing changed since this was asked",
      },
    ] as const)(
      "writes nothing when the account a Pay per use model's card names $name",
      async ({ places, off, what, says }) => {
        const ONE = "my-router:one";
        const TWO = "my-router:two";
        const at = "2026-12-01T00:00:00.000Z";
        const by = "operator" as const;
        const key = { type: "api_key" as const, provider: "my-router", key: "fixture-router" }; // secret-scan-ok
        const flat = { default: { mode: "flat_rate" as const, by, at } };
        const paid = { ...flat, models: { "paid-y": { mode: "pay_per_use" as const, by, at } } };
        saveAuthProfileStore({
          version: 1,
          accountYesSince: 1,
          profiles: { [ONE]: key, [TWO]: key },
          accountPlace: { [ONE]: "routable", [TWO]: "not_routable", ...places },
          ...(off ? { arcUse: { [ONE]: { allowed: false, by, at } } } : {}),
          ownerBilling: { [ONE]: paid, [TWO]: flat },
        });
        const named = { profileId: ONE, label: "One", setAt: off ? at : "2026-11-01T00:00:00.000Z" };
        const paidCard = { ...card, provider: "my-router", rowKey: "my-router/paid-y", label: "Paid Y" };
        await expect(
          host.apply(record({ ...paidCard, accounts: [named], modelSwitch: "always" } as PermissionRequestChange)),
        ).rejects.toMatchObject({ name: "PermissionRequestStaleError", what, message: expect.stringContaining(says) });
        expect(readModelSwitches("chat").allowed).toEqual([]);
        expect(stored().ownerBilling?.[ONE]?.models?.["paid-y"]?.yes).toBeUndefined();
      },
    );

    it.each([
      { name: "no longer bills", third: "flat", place: "routable", named: true },
      { name: "bills anew", third: "again", place: "routable", named: true },
      { name: "was switched off", third: "paid", place: "not_routable", named: true },
      { name: "was removed", third: "gone", place: "routable", named: true },
      { name: "joined since, and was not named", third: "paid", place: "routable", named: false },
    ] as const)("gives the yes to the card's other account when one $name", async ({ third, place, named }) => {
      const [ONE, TWO] = ["my-router:one", "my-router:two"];
      const at = "2026-12-01T00:00:00.000Z";
      const by = "operator" as const;
      const key = { type: "api_key" as const, provider: "my-router", key: "fixture-router" }; // secret-scan-ok
      const flat = { default: { mode: "flat_rate" as const, by, at } };
      const paidSet = (setAt: string) => ({
        ...flat,
        models: { "paid-y": { mode: "pay_per_use" as const, by, at: setAt } },
      });
      const billing = { flat, paid: paidSet(at), again: paidSet("2026-12-02T00:00:00.000Z") };
      saveAuthProfileStore({
        version: 1,
        accountYesSince: 1,
        profiles: { [ONE]: key, ...(third === "gone" ? {} : { [TWO]: key }) },
        accountPlace: { [ONE]: "routable", ...(third === "gone" ? {} : { [TWO]: place }) },
        ownerBilling: { [ONE]: billing.paid, ...(third === "gone" ? {} : { [TWO]: billing[third] }) },
      });
      const accounts = [ONE, ...(named ? [TWO] : [])].map((profileId) => ({ profileId, label: profileId, setAt: at }));
      const rowKey = "my-router/paid-y";
      const paidCard = { ...card, provider: "my-router", rowKey, label: "Paid Y", accounts, modelSwitch: "always" };
      await host.apply(record(paidCard as PermissionRequestChange));
      const yes = (id: string) => stored().ownerBilling?.[id]?.models?.["paid-y"]?.yes?.chat;
      expect(yes(ONE)).toBeDefined();
      expect(yes(TWO)).toBeUndefined();
      expect(readModelSwitches("chat").allowed).toEqual([rowKey]);
    });

    it("goes through when it does less than the card said", async () => {
      seed(true);
      await host.apply(record({ ...card, accountGoesOn: "can_bill" }));
      expect(readModelSwitches("chat").allowed).toEqual([card.rowKey]);
      expect(readAccountYes(stored(), PLAN, "chat")?.phrase).toBe("in_your_plan");
      expect(storedAccountPlace(stored(), KEY, "chat")).toBe("not_routable");
    });
  });
});
