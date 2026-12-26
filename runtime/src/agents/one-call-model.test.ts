import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KindOrder, KindRowState } from "./routing/kind-resolver.js";

// Frank, 2026-11-16: a one-off call naming a model outside the routing asks first, and the ask suggests adding it to
// the routing; the coordinator's ruling the same day: a row whose account bills and is not allowed for the kind is
// refused, allowed or not, with the way to the account's yes. The one gate (agents/one-call-model.ts), its whole
// table, and the names an agent could use to slip past it.

const mocks = vi.hoisted(() => ({
  storeReadable: true,
  agentsMayAsk: true,
  told: false,
  grants: new Set<string>(),
  asked: [] as Array<{ provider: string; model?: string }>,
}));

vi.mock("./routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./routing/store.js")>()),
  isRoutingStoreReadable: () => mocks.storeReadable,
  readAgentsMayAskOutsideRouting: () => mocks.agentsMayAsk,
  redeemModelPinGrant: (key: string) => mocks.grants.delete(key),
}));
vi.mock("./agent-model-choice.js", () => ({
  resolveAgentModelChoice: async (params: {
    provider: string;
    model?: string;
    honourExplicitPickWhenSwitchOff?: boolean;
  }) => {
    mocks.asked.push({ provider: params.provider, ...(params.model ? { model: params.model } : {}) });
    if (params.honourExplicitPickWhenSwitchOff && mocks.told) {
      return { outcome: "told", agentsMayAsk: mocks.agentsMayAsk, toldBy: "the operator's message in this turn" };
    }
    if (!mocks.agentsMayAsk) {
      return { outcome: "refused", agentsMayAsk: false };
    }
    return mocks.told
      ? { outcome: "told", agentsMayAsk: true, toldBy: "the operator's message in this turn" }
      : { outcome: "ask", agentsMayAsk: true };
  },
}));

// Whether the accounts behind a row can bill; undefined, no account tells.
const billing = vi.hoisted(() => ({ canBill: undefined as boolean | undefined }));
vi.mock("./availability/known-can-bill.js", () => ({ knownCanBill: () => billing.canBill }));

const { decideOneCallModel } = await import("./one-call-model.js");
const { namedRowOf } = await import("./routing/kind-resolver.js");
const { oneCallGrantKey } = await import("./one-call-grant.js");
const { runForSandboxedReader } = await import("./turn-use-scope.js");

const state = (key: string, extra: Partial<KindRowState> = {}): KindRowState => ({
  row: { key, provider: key.split("/")[0] ?? key },
  placed: true,
  decidedBy: "nothing",
  ...extra,
});

const ORDER: KindOrder = {
  routable: [
    state("openai/gpt-image-2"),
    // Allowed one by one on a plan kept out of the kind (it cannot bill): its siblings follow the account, kept out.
    state("plan/allowed-one", { decidedBy: "allowed" }),
  ],
  notRoutable: [
    // Kept out by an account that cannot bill (a plan kept out of the kind): used only when picked, asks.
    state("xai/grok-imagine", { decidedBy: "account" }),
    // Allowed, on an account that bills and was never allowed for the kind: held, refused.
    state("fal/flux-pro", {
      decidedBy: "allowed",
      needsOk: true,
      needsOkAccount: "fal:default",
      accountBills: true,
      billingAccount: "fal:default",
    }),
    // Never allowed, on an account that bills and is kept out: refused the same way.
    state("replicate/sdxl", { decidedBy: "account", accountBills: true, billingAccount: "replicate:default" }),
    // Blocked by the operator on an account allowed for the kind: used only when picked, asks.
    state("openai/dall-e-3", { decidedBy: "blocked" }),
  ],
  off: [state("google/imagen-5", { decidedBy: "off" })],
  customised: true,
  candidates: [],
  passedOver: [],
};

/** Each provider's account for Making images: kept out, and whether it can bill. Anything else is placed. */
const KEPT_OUT: Record<string, { bills: boolean; account?: string }> = {
  xai: { bills: false },
  plan: { bills: false },
  replicate: { bills: true, account: "replicate:default" },
  fal: { bills: true, account: "fal:default" },
  // A connection discovered live, with no row in the kind's lists.
  "custom-images": { bills: true, account: "custom-images:key" },
};
const ACCOUNT = {
  accountReason: (row: { provider: string }) => (KEPT_OUT[row.provider] ? ("placed_not_routable" as const) : undefined),
  accountCanBill: (row: { provider: string }) => KEPT_OUT[row.provider]?.bills ?? true,
  needsOkAccount: (row: { provider: string }) => KEPT_OUT[row.provider]?.account,
  storeReadable: () => true,
};

const decide = (named: string, account: typeof ACCOUNT = ACCOUNT) =>
  decideOneCallModel({
    kind: "image-generation",
    named,
    order: ORDER,
    caller: { runId: "r1", sessionKey: "s" },
    account,
  });

beforeEach(() => {
  mocks.storeReadable = true;
  mocks.agentsMayAsk = true;
  mocks.told = false;
  mocks.grants.clear();
  mocks.asked = [];
  billing.canBill = undefined;
});

describe("the one-call gate", () => {
  it("lets a row used automatically, or a name that is no row of the kind, through without asking", async () => {
    await expect(decide("openai/gpt-image-2")).resolves.toEqual({ go: true });
    await expect(decide("someone/else")).resolves.toEqual({ go: true });
    expect(mocks.asked).toEqual([]);
  });

  it("refuses a row turned off for the kind, whatever the switch says", async () => {
    const answer = await decide("google/imagen-5");
    expect(answer).toMatchObject({ go: false });
    expect(answer.go ? "" : answer.message).toContain("turned off for making images");
  });

  it("refuses a row held for the operator's OK with the way to the account's yes, never ask_pin", async () => {
    const answer = await decide("fal/flux-pro");
    const message = answer.go ? "" : answer.message;
    expect(message).toContain("they chose to use it automatically, but its account bills");
    expect(message).toContain('providers(action=use_for, profileId="fal:default", kinds=["image-generation"])');
    expect(message).toContain("ask_pin does not lift it");
    expect(mocks.asked).toEqual([]);
  });

  it("refuses a row never allowed on an account that bills the same way, with the switch on and the operator's words", async () => {
    mocks.told = true;
    const answer = await decide("replicate/sdxl");
    const message = answer.go ? "" : answer.message;
    expect(answer.go).toBe(false);
    expect(message).toContain("its account bills and is not allowed for making images");
    expect(message).toContain('providers(action=use_for, profileId="replicate:default", kinds=["image-generation"])');
    expect(message).toContain("ask_pin does not lift it");
    // Not even the operator's words in this turn lift it: the yes is the account's, for the kind.
    expect(mocks.asked).toEqual([]);
    // Nor a one-call card's yes waiting under its key.
    mocks.grants.add(oneCallGrantKey("image-generation", "replicate/sdxl", "s"));
    await expect(decide("replicate/sdxl")).resolves.toMatchObject({ go: false });
  });

  it("asks first for a row blocked on an account allowed for the kind, as for one kept out by a plan", async () => {
    const blocked = await decide("openai/dall-e-3");
    expect(blocked.go ? "" : blocked.message).toContain(
      'models(action=ask_pin, model="openai/dall-e-3", kind="image-generation"',
    );
    expect(mocks.asked).toEqual([{ provider: "openai", model: "dall-e-3" }]);
  });

  it("refuses a row used only when picked while the switch is off, without mentioning a chat model picker, and points at the Admin routing page", async () => {
    mocks.agentsMayAsk = false;
    const answer = await decide("xai/grok-imagine");
    const message = answer.go ? "" : answer.message;
    expect(message).toContain("Agents can ask to use models outside routing");
    expect(message).toContain('models(action=allow, model="xai/grok-imagine", kind="image-generation")');
    expect(message).toContain("Routing & Models → Other Uses → Images");
    expect(message).not.toContain("model picker");
    expect(message).not.toContain("Not changed:");
    expect(message).not.toContain("Image Models > Generation");
  });

  // Frank, 2026-12-05 (D-1205-non-chat-explicit-pick): honour explicit operator pick for non-chat tools
  // even while "Agents can ask to use models outside routing" is off, while still strictly refusing off
  // models/accounts and billing-approval (`needsOk`) accounts.
  it("honours an explicit operator pick for a blocked model on a routable account even when agentsMayAsk is off", async () => {
    mocks.agentsMayAsk = false;
    mocks.told = true;
    const orderWithXaiBlocked: KindOrder = {
      ...ORDER,
      notRoutable: [...ORDER.notRoutable, state("xai/grok-imagine-image-2.0", { decidedBy: "blocked" })],
    };
    const routableXaiAccount = {
      accountReason: () => undefined,
      accountCanBill: () => true,
      needsOkAccount: () => undefined,
      storeReadable: () => true,
    };
    const answer = await decideOneCallModel({
      kind: "image-generation",
      named: "xai/grok-imagine-image-2.0",
      order: orderWithXaiBlocked,
      caller: { runId: "r-xai", sessionKey: "s" },
      account: routableXaiAccount,
    });
    expect(answer).toMatchObject({ go: true });
    expect(answer.go ? answer.warning : "").toContain("the operator's message in this turn names it");
    expect(mocks.asked).toEqual([{ provider: "xai", model: "grok-imagine-image-2.0" }]);
  });

  it("still refuses a needsOk billing-approval account on explicit operator pick when agentsMayAsk is off", async () => {
    mocks.agentsMayAsk = false;
    mocks.told = true;
    const orderWithGoogleNeedsOk: KindOrder = {
      ...ORDER,
      notRoutable: [
        ...ORDER.notRoutable,
        state("google/gemini-3-pro-image", {
          decidedBy: "allowed",
          needsOk: true,
          needsOkAccount: "google:default",
          accountBills: true,
          billingAccount: "google:default",
        }),
      ],
    };
    const answer = await decideOneCallModel({
      kind: "image-generation",
      named: "google/gemini-3-pro-image",
      order: orderWithGoogleNeedsOk,
      caller: { runId: "r-google", sessionKey: "s" },
      account: ACCOUNT,
    });
    expect(answer).toMatchObject({ go: false });
    const message = answer.go ? "" : answer.message;
    expect(message).toContain('providers(action=use_for, profileId="google:default", kinds=["image-generation"])');
    expect(message).toContain("ask_pin does not lift it");
    expect(mocks.asked).toEqual([]);
  });

  it("still refuses a turned-off model on explicit operator pick when agentsMayAsk is off", async () => {
    mocks.agentsMayAsk = false;
    mocks.told = true;
    const orderWithXaiOff: KindOrder = {
      ...ORDER,
      off: [...ORDER.off, state("xai/grok-imagine-image-2.0", { decidedBy: "off" })],
    };
    const answer = await decideOneCallModel({
      kind: "image-generation",
      named: "xai/grok-imagine-image-2.0",
      order: orderWithXaiOff,
      caller: { runId: "r-xai-off", sessionKey: "s" },
      account: ACCOUNT,
    });
    expect(answer).toMatchObject({ go: false });
    const message = answer.go ? "" : answer.message;
    expect(message).toContain("xai/grok-imagine-image-2.0 is turned off for making images");
    expect(message).toContain("Routing & Models → Other Uses → Images");
    expect(mocks.asked).toEqual([]);
  });

  it("goes ahead with the billing warning when the operator's recorded words name it", async () => {
    mocks.told = true;
    const answer = await decide("xai/grok-imagine");
    expect(answer).toMatchObject({ go: true });
    expect(answer.go ? answer.warning : "").toContain("the operator's message in this turn names it");
    expect(mocks.asked).toEqual([{ provider: "xai", model: "grok-imagine" }]);
  });

  it("asks otherwise: refused with ask_pin for that kind, and the operator's yes covers exactly one call", async () => {
    const asked = await decide("xai/grok-imagine");
    const message = asked.go ? "" : asked.message;
    expect(message).toContain('models(action=ask_pin, model="xai/grok-imagine", kind="image-generation"');
    expect(message).toContain("covers one call within 30 minutes");
    expect(message).toContain("add it to the list on Routing & Models → Other Uses → Images");

    mocks.grants.add(oneCallGrantKey("image-generation", "xai/grok-imagine", "s"));
    await expect(decide("xai/grok-imagine")).resolves.toMatchObject({ go: true });
    // Spent: the next call asks again.
    await expect(decide("xai/grok-imagine")).resolves.toMatchObject({ go: false });
  });

  it("speaks of a bill unless no account behind the row can add to one, in the ask, the refusal and the warning", async () => {
    const texts = async () => {
      const asked = await decide("xai/grok-imagine");
      mocks.agentsMayAsk = false;
      const refused = await decide("xai/grok-imagine");
      mocks.told = true;
      const told = await decide("xai/grok-imagine");
      mocks.agentsMayAsk = true;
      mocks.told = false;
      return [asked.go ? "" : asked.message, refused.go ? "" : refused.message, told.go ? told.warning : ""];
    };
    for (const canBill of [undefined, true]) {
      billing.canBill = canBill;
      for (const text of await texts()) {
        expect(text).toContain("may bill per use");
      }
    }
    billing.canBill = false;
    for (const text of await texts()) {
      expect(text).toContain("used only when picked");
      expect(text).not.toMatch(/bill/);
    }
  });

  // The review of 16 Nov: another chat's agent could spend a yes raised in this one.
  it("lets only the chat the card was raised in spend its yes", async () => {
    mocks.grants.add(oneCallGrantKey("image-generation", "xai/grok-imagine", "agent:other:aa:9"));
    await expect(decide("xai/grok-imagine")).resolves.toMatchObject({ go: false });
    mocks.grants.add(oneCallGrantKey("image-generation", "xai/grok-imagine", "s"));
    await expect(decide("xai/grok-imagine")).resolves.toMatchObject({ go: true });
  });

  // The review of 16 Nov: dispatch takes any id on a usable provider, strips an account and a level, and resolves an
  // alias, so the gate judges what will run, never the string as typed.
  it("judges a model no row lists by its provider's account, and an unknown provider lets the tool answer", async () => {
    const bills = await decide("replicate/sdxl-next");
    expect(bills.go ? "" : bills.message).toContain("its account bills and is not allowed for making images");
    expect(bills.go ? "" : bills.message).toContain('profileId="replicate:default"');
    const kept = await decide("xai/grok-imagine-pro");
    expect(kept.go ? "" : kept.message).toContain('models(action=ask_pin, model="xai/grok-imagine-pro"');
    // openai's account is allowed (one row used automatically): an unlisted model on it follows that.
    await expect(decide("openai/gpt-image-9")).resolves.toEqual({ go: true });
    await expect(decide("nobody/model")).resolves.toEqual({ go: true });
  });

  // The re-review of 16 Nov: an unlisted model is judged by its provider's account, not its siblings' rows.
  it("asks for an unlisted model on a plan kept out of the kind, though a sibling was allowed one by one", async () => {
    const answer = await decide("plan/other-model");
    expect(answer.go ? "" : answer.message).toContain('models(action=ask_pin, model="plan/other-model"');
  });

  it("judges a provider with no row for the kind by its account: a connection discovered live", async () => {
    const answer = await decide("custom-images/flux-dev");
    expect(answer.go ? "" : answer.message).toContain('profileId="custom-images:key"');
    expect(answer.go ? "" : answer.message).toContain("is not allowed for making images");
  });

  it("shows a stand-in account id in a billing refusal for a sandboxed caller", async () => {
    const personal = {
      ...ACCOUNT,
      needsOkAccount: (row: { provider: string }) =>
        row.provider === "custom-images" ? "custom-images:sam@example.com" : ACCOUNT.needsOkAccount(row),
    };
    const byFlag = await decideOneCallModel({
      kind: "image-generation",
      named: "custom-images/flux-dev",
      order: ORDER,
      account: personal,
      caller: { runId: "r1", sessionKey: "s" },
      sandboxed: true,
    });
    expect(byFlag.go).toBe(false);
    expect(byFlag.go ? "" : byFlag.message).toMatch(/profileId="custom-images:acct-[0-9a-f]{10}"/);
    expect(byFlag.go ? "" : byFlag.message).not.toContain("sam@example.com");

    const byScope = await runForSandboxedReader(() =>
      decideOneCallModel({
        kind: "image-generation",
        named: "custom-images/flux-dev",
        order: ORDER,
        account: personal,
        caller: { runId: "r1", sessionKey: "s" },
      }),
    );
    expect(byScope.go).toBe(false);
    expect(byScope.go ? "" : byScope.message).toMatch(/profileId="custom-images:acct-[0-9a-f]{10}"/);
    expect(byScope.go ? "" : byScope.message).not.toContain("sam@example.com");
  });

  it("refuses a named model while the routing store or the accounts cannot be read", async () => {
    mocks.storeReadable = false;
    const lists = await decide("openai/gpt-image-2");
    expect(lists.go ? "" : lists.message).toContain("cannot be checked for making images now");
    mocks.storeReadable = true;
    const accounts = await decide("openai/gpt-image-2", { ...ACCOUNT, storeReadable: () => false });
    expect(accounts).toMatchObject({ go: false });
  });

  it("strips an account and a level off the name, and resolves a config alias, before judging", async () => {
    await expect(decide("replicate/sdxl@replicate:work")).resolves.toMatchObject({ go: false });
    await expect(decide("replicate/sdxl[high]")).resolves.toMatchObject({ go: false });
    const aliased = await decideOneCallModel({
      kind: "image-generation",
      named: "pix",
      order: ORDER,
      account: ACCOUNT,
      caller: {
        sessionKey: "s",
        cfg: { agents: { defaults: { models: { "replicate/sdxl": { alias: "pix" } } } } } as never,
      },
    });
    expect(aliased).toMatchObject({ go: false });
  });

  it("keeps a pin's yes and a call's yes apart, and one kind's from another's", () => {
    expect(oneCallGrantKey("image-generation", "XAI/Grok-Imagine", "S")).toBe(
      "once:image-generation:xai/grok-imagine|s",
    );
    expect(oneCallGrantKey("image-generation", "xai/grok-imagine", "s")).not.toBe("xai/grok-imagine");
    expect(oneCallGrantKey("judgement", "xai/grok-imagine", "s")).not.toBe(
      oneCallGrantKey("image-generation", "xai/grok-imagine", "s"),
    );
  });
});

describe("the names an agent could use for a row", () => {
  it("meets the gate under another case, as a bare model id, and with spaces round it", () => {
    expect(namedRowOf(ORDER, "XAI/GROK-IMAGINE")).toMatchObject({ state: "outside" });
    expect(namedRowOf(ORDER, "grok-imagine")).toMatchObject({ state: "outside" });
    expect(namedRowOf(ORDER, "  xai/grok-imagine  ")).toMatchObject({ state: "outside" });
    expect(namedRowOf(ORDER, "Imagen-5")).toMatchObject({ state: "off" });
  });

  it("does not take a provider's name for one of its rows, and an empty name is nothing", () => {
    expect(namedRowOf(ORDER, "xai")).toEqual({ state: "unknown" });
    expect(namedRowOf(ORDER, "")).toEqual({ state: "unknown" });
  });

  it("judges a bare id that several rows share by the first one not used automatically", () => {
    const shared: KindOrder = {
      ...ORDER,
      routable: [state("openai/shared-model")],
      notRoutable: [state("xai/shared-model", { decidedBy: "account" })],
      off: [],
    };
    expect(namedRowOf(shared, "shared-model")).toMatchObject({ state: "outside" });
    expect(namedRowOf(shared, "openai/shared-model")).toEqual({ state: "routable" });
  });

  it("reads a provider row of a provider kind (spoken replies) by its id", () => {
    const speech: KindOrder = {
      ...ORDER,
      routable: [state("microsoft")],
      notRoutable: [state("elevenlabs", { decidedBy: "account" })],
      off: [],
    };
    expect(namedRowOf(speech, "ElevenLabs")).toMatchObject({ state: "outside" });
    expect(namedRowOf(speech, "microsoft")).toEqual({ state: "routable" });
  });
});
