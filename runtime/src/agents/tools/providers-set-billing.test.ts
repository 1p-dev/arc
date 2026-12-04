// `providers` action=set_billing (T-d2857f130598, review-693 fix (a)). Pay per use and Not set: the agent's own confirm,
// then the page's own server path (`gateway/owner-billing/apply.ts`): the same writer, args, refusals, cache flush and
// log line as `providers.setBilling` / `providers.setModelBilling`, with the confirming session recorded. Flat rate and
// Free stop an account counting as able to bill, so they raise the operator's `account-billing` card instead, and the
// agent's own token never writes them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";
import { clearRouterManagementViews, setRouterManagementView } from "../providers/router-management-view.js";

const AT = "2026-11-30T20:00:00.000Z";

const writers = vi.hoisted(() => {
  const view = (params: { mode?: string | null; modelId?: string; setBy?: unknown }) => ({
    ok: true as const,
    ownerBilling: {
      configurable: true as const,
      ...(params.mode && !params.modelId ? { default: { mode: params.mode, by: "agent", at: "x", session: "s" } } : {}),
      models: params.mode && params.modelId ? { [params.modelId]: { mode: params.mode, by: "agent", at: "x" } } : {},
    },
  });
  return {
    setAccountOwnerBilling: vi.fn(async (params: { mode: string | null; setBy?: unknown }) => view(params)),
    setModelOwnerBilling: vi.fn(async (params: { modelId: string; mode: string | null; setBy?: unknown }) =>
      view(params),
    ),
    clearModelOwnerBillingOverrides: vi.fn(async () => ({
      ok: true as const,
      ownerBilling: { configurable: true as const, models: {} },
    })),
  };
});
const events = vi.hoisted(() => ({ emitCatalogChanged: vi.fn() }));
const picks = vi.hoisted(() => ({ clearModelPicksPlanCache: vi.fn() }));
const positions = vi.hoisted(() => ({ forgetProviderOrders: vi.fn() }));
const record = vi.hoisted(() => ({ recordConfirmedCall: vi.fn(async () => {}) }));

vi.mock("../auth-profiles/owner-billing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/owner-billing.js")>()),
  ...writers,
}));
vi.mock("../providers/events.js", () => events);
vi.mock("../model-picks.js", () => picks);
vi.mock("../../gateway/server-methods/kind-positions.js", () => positions);
vi.mock("../confirm/record.js", () => record);

const { executeSetBilling, formatSetBillingAccountName } = await import("./providers-set-billing.js");
type SetBillingToolContext = import("./providers-set-billing.js").SetBillingToolContext;

/** The change the n-th card asked for. */
function askedChange(n: number): Record<string, unknown> {
  const call = ask.mock.calls[n];
  if (!call) {
    throw new Error(`no card number ${n} was raised`);
  }
  return (call[0] as { change: Record<string, unknown> }).change;
}
const { providerBillingHandlers } = await import("../../gateway/server-methods/providers-billing.js");

type StoreShape = { version: number; profiles: Record<string, unknown>; ownerBilling?: Record<string, unknown> };

function storeWith(ownerBilling?: Record<string, unknown>): StoreShape {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fake-test-key" }, // secret-scan-ok: fake
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "fake-test-key" }, // secret-scan-ok: fake
    },
    ...(ownerBilling ? { ownerBilling } : {}),
  };
}

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

const ask = vi.hoisted(() =>
  vi.fn(async (_params: Record<string, unknown>) => ({
    ok: true as const,
    message: "Asked.",
    requestId: "req-1",
    question: "Nova asks to set how Cliproxy bills",
    alreadyAsked: false,
  })),
);

/** An account that bills Flat rate by the operator's own choice, with one model on Pay per use. */
const FLAT = {
  "cliproxy:default": {
    default: { mode: "flat_rate", by: "operator", at: AT },
    models: { "gpt-x": { mode: "pay_per_use", by: "operator", at: AT } },
  },
};

function deps(store: StoreShape = storeWith(FLAT)) {
  return { read: () => store as never, agentDir: () => "/tmp/agent", now: () => Date.parse(AT), ask: ask as never };
}

const tokenOf = (answer: Record<string, unknown>) => /confirm: "(confirm-[^"]+)"/.exec(String(answer.message))?.[1];

async function confirmThenSet(params: Record<string, unknown>, d = deps()) {
  const first = (await executeSetBilling(params, CTX, d)) as Record<string, unknown>;
  expect(first.error).toBe("confirm_required");
  const ticket = tokenOf(first);
  expect(ticket).toBeTruthy();
  return (await executeSetBilling(
    { ...params, confirm: ticket, reason: "it runs on subscriptions" },
    CTX,
    d,
  )) as Record<string, unknown>;
}

afterEach(() => {
  clearRouterManagementViews();
});

beforeEach(() => {
  clearConfirmTokensForTest();
  for (const fn of [
    writers.setAccountOwnerBilling,
    writers.setModelOwnerBilling,
    writers.clearModelOwnerBillingOverrides,
    events.emitCatalogChanged,
    picks.clearModelPicksPlanCache,
    positions.forgetProviderOrders,
    record.recordConfirmedCall,
    ask,
  ]) {
    fn.mockClear();
  }
});

type Answer = Record<string, unknown>;
const run = async (params: Record<string, unknown>, d = deps(), ctx: SetBillingToolContext = CTX) =>
  (await executeSetBilling({ action: "set_billing", ...params }, ctx, d)) as Answer;

describe("set_billing: Pay per use and Not set, on the agent's own confirm", () => {
  it("asks to confirm first, naming the change, and writes nothing before the yes", async () => {
    const answer = await run({ profileId: "cliproxy:default", billing: "pay_per_use" });
    expect(answer.error).toBe("confirm_required");
    expect(String(answer.message)).toContain("from Flat rate to Pay per use");
    expect(String(answer.message)).toContain("never switches a use on or off");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it("sets it after the confirm, recording the confirming session and its why, and records the confirm", async () => {
    const done = await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "pay_per_use" });
    expect(done.status).toBe("ok");
    expect(writers.setAccountOwnerBilling).toHaveBeenCalledWith({
      profileId: "cliproxy:default",
      mode: "pay_per_use",
      agentDir: "/tmp/agent",
      setBy: { by: "agent", session: "agent:main:main", reason: "it runs on subscriptions" },
    });
    expect(events.emitCatalogChanged).toHaveBeenCalledWith("providers.setBilling");
    expect(picks.clearModelPicksPlanCache).toHaveBeenCalledTimes(1);
    expect(positions.forgetProviderOrders).toHaveBeenCalledTimes(1);
    expect(record.recordConfirmedCall).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "providers:set-billing", reason: "it runs on subscriptions" }),
    );
  });

  it("clears it to Not set on the agent's confirm, which only adds holds", async () => {
    await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "not_set" });
    expect(writers.setAccountOwnerBilling).toHaveBeenCalledWith(
      expect.objectContaining({ mode: null, setBy: expect.objectContaining({ by: "agent" }) }),
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks for a reason with the token, and spends nothing without one", async () => {
    const params = { profileId: "cliproxy:default", billing: "pay_per_use" };
    const ticket = tokenOf(await run(params));
    const noReason = await run({ ...params, confirm: ticket });
    expect(noReason.error).toBe("confirm_reason_required");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("asks again when the connection's setting changed between the ask and the yes", async () => {
    const params = { profileId: "cliproxy:default", billing: "pay_per_use" };
    const ticket = tokenOf(await run(params));
    const changed = storeWith({
      "cliproxy:default": { ...FLAT["cliproxy:default"], default: { mode: "free", by: "operator", at: AT } },
    });
    const again = await run({ ...params, confirm: ticket, reason: "x" }, deps(changed));
    expect(again.error).toBe("confirm_required");
    expect(String(again.message)).toContain("billing setting changed");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("asks again when one model's own setting changed between the ask and the yes", async () => {
    const params = { profileId: "cliproxy:default", billing: "not_set", modelId: "gpt-y" };
    const store = storeWith({
      "cliproxy:default": { models: { "gpt-y": { mode: "free", by: "operator", at: AT } } },
    });
    const ticket = tokenOf(await run(params, deps(store)));
    expect(ticket).toBeTruthy();
    const changed = storeWith({
      "cliproxy:default": { models: { "gpt-y": { mode: "flat_rate", by: "operator", at: AT } } },
    });
    const again = await run({ ...params, confirm: ticket, reason: "x" }, deps(changed));
    expect(again.error).toBe("confirm_required");
    expect(writers.setModelOwnerBilling).not.toHaveBeenCalled();
  });

  it("asks again for one model when the connection default changed between the ask and the yes", async () => {
    const params = { profileId: "cliproxy:default", billing: "pay_per_use", modelId: "gpt-y" };
    const before = storeWith({ "cliproxy:default": { default: { mode: "pay_per_use", by: "operator", at: AT } } });
    const ticket = tokenOf(await run(params, deps(before)));
    expect(ticket).toBeTruthy();
    const after = storeWith({ "cliproxy:default": { default: { mode: "free", by: "operator", at: AT } } });
    const again = await run({ ...params, confirm: ticket, reason: "x" }, deps(after));
    expect(again.error).toBe("confirm_required");
    expect(writers.setModelOwnerBilling).not.toHaveBeenCalled();
  });

  it("a token for one connection or mode does not set another", async () => {
    const ticket = tokenOf(await run({ profileId: "cliproxy:default", billing: "pay_per_use" }));
    const other = await run({ profileId: "cliproxy:default", billing: "not_set", confirm: ticket, reason: "x" });
    expect(other.error).toBe("confirm_required");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("refuses a sandboxed session, and a curated or unknown account, before any confirm or card", async () => {
    expect(
      (await run({ profileId: "cliproxy:default", billing: "pay_per_use" }, deps(), { ...CTX, sandboxed: true })).error,
    ).toBe("sandboxed");
    expect((await run({ profileId: "anthropic:default", billing: "flat_rate" })).error).toBe("not_configurable");
    expect((await run({ profileId: "nope:default", billing: "flat_rate" })).error).toBe("unknown_account");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it("changes nothing and asks nothing when it already bills that way", async () => {
    const same = await run({ profileId: "cliproxy:default", billing: "flat_rate" });
    expect(same.status).toBe("ok");
    expect(String(same.note)).toContain("Nothing to change");
    expect(ask).not.toHaveBeenCalled();
  });

  it("writes exactly what the page's RPC writes for the same choice, apart from who set it", async () => {
    await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "pay_per_use" });
    const fromTool = writers.setAccountOwnerBilling.mock.calls[0]?.[0] as Record<string, unknown>;
    const respond = vi.fn();
    await providerBillingHandlers["providers.setBilling"]({
      params: { profileId: "cliproxy:default", mode: "pay_per_use" },
      respond: respond as never,
      context: {} as never,
      client: {
        connect: {
          client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "t", mode: "ui" },
        },
      } as GatewayClient,
      req: { type: "req", id: "1", method: "providers.setBilling" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    const fromPage = writers.setAccountOwnerBilling.mock.calls[1]?.[0] as Record<string, unknown>;
    const { setBy: toolSetBy, agentDir: _a, ...toolRest } = fromTool;
    const { setBy: pageSetBy, agentDir: _b, ...pageRest } = fromPage;
    expect(toolRest).toEqual(pageRest);
    expect(toolSetBy).toMatchObject({ by: "agent" });
    expect(pageSetBy).toEqual({ by: "operator" });
  });

  it("a refusal from the shared path is the agent's answer, and the confirm is not recorded", async () => {
    writers.setAccountOwnerBilling.mockResolvedValueOnce({ ok: false, error: "unwritten" } as never);
    const done = await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "pay_per_use" });
    expect(done.error).toBe("not_set");
    expect(String(done.message)).toContain("could not be written");
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });
});

describe("set_billing: Flat rate and Free, on the operator's card", () => {
  const PAYING = storeWith({ "cliproxy:default": { default: { mode: "pay_per_use", by: "operator", at: AT } } });

  it("raises the account-billing card with the setting's digest, and writes nothing", async () => {
    const answer = await run(
      { profileId: "cliproxy:default", billing: "flat_rate", reason: "subscriptions only" },
      deps(PAYING),
    );
    expect(answer).toMatchObject({ status: "ok", asked: true, pending: true, requestId: "req-1" });
    expect(String(answer.note)).toContain("your own confirm does not stand in for it");
    expect(ask).toHaveBeenCalledTimes(1);
    const asked = ask.mock.calls[0]?.[0] as { change: Record<string, unknown>; reason: string; sessionKey: string };
    expect(asked.change).toMatchObject({
      kind: "account-billing",
      profileId: "cliproxy:default",
      provider: "cliproxy",
      mode: "flat_rate",
      before: "pay_per_use",
    });
    expect(String(asked.change.digest)).toMatch(/^[0-9a-f]{64}$/u);
    expect(asked.reason).toBe("subscriptions only");
    expect(asked.sessionKey).toBe("agent:main:main");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });

  it("an agent's own token never writes Flat rate or Free: the mode and the holds stay as they were", async () => {
    // Even a real confirm token for the same call, from a Pay per use ask, does not stand in for the card.
    const payParams = { profileId: "cliproxy:default", billing: "flat_rate" };
    const fake = await run({ ...payParams, confirm: "confirm-0000000000000000", reason: "trust me" }, deps(PAYING));
    expect(fake.asked).toBe(true);
    const ticket = tokenOf(await run({ profileId: "cliproxy:default", billing: "not_set" }, deps(PAYING)));
    const reused = await run({ ...payParams, confirm: ticket, reason: "trust me" }, deps(PAYING));
    expect(reused.asked).toBe(true);
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(writers.setModelOwnerBilling).not.toHaveBeenCalled();
    expect(picks.clearModelPicksPlanCache).not.toHaveBeenCalled();
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
  });

  it("asks the operator for one model put on Free, and for a model cleared under a Flat rate default", async () => {
    await run({ profileId: "cliproxy:default", billing: "free", modelId: "gpt-z" }, deps(PAYING));
    expect(askedChange(0)).toMatchObject({
      modelId: "gpt-z",
      mode: "free",
      before: "pay_per_use",
    });
    // gpt-x is Pay per use under a Flat rate default: clearing it makes it Flat rate.
    await run({ profileId: "cliproxy:default", billing: "not_set", modelId: "gpt-x" });
    expect(askedChange(1)).toMatchObject({
      modelId: "gpt-x",
      mode: "not_set",
      before: "pay_per_use",
    });
    expect(writers.setModelOwnerBilling).not.toHaveBeenCalled();
  });

  it("asks the operator to drop Pay per use overrides under a Flat rate default", async () => {
    await run({ profileId: "cliproxy:default", clearModelOverrides: true });
    expect(askedChange(0)).toMatchObject({
      clearModelOverrides: true,
      overrides: 1,
    });
    expect(writers.clearModelOwnerBillingOverrides).not.toHaveBeenCalled();
  });

  it("passes the card's refusal on, and writes nothing", async () => {
    ask.mockResolvedValueOnce({ ok: false, message: "Refused: not from the operator's chat." } as never);
    const refused = await run({ profileId: "cliproxy:default", billing: "free" }, deps(PAYING));
    expect(refused.error).toBe("ask_refused");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("review-813 P2-1: asks the operator when setting Free or per-model Flat rate on a derived account inheriting Flat rate", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [
        {
          ref: "ref-a1",
          type: "claude",
          signIn: true,
          label: "label-a1",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-opus-4-6" }],
          prefix: "a1",
        },
      ],
    });
    const routerStore: StoreShape = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fake-test-key" }, // secret-scan-ok: fake
        "cliproxy:a1": {
          type: "api_key",
          provider: "cliproxy",
          key: "fake-test-key", // secret-scan-ok: fake
          metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
        },
      },
      ownerBilling: {
        "cliproxy:default": { default: { mode: "flat_rate", by: "operator", at: AT } },
      },
    };

    // Case 1: agent tries `set_billing a1 free` -> MUST raise operator card, never agent-only confirm.
    const freeRes = await run({ profileId: "cliproxy:a1", billing: "free" }, deps(routerStore));
    expect(freeRes.asked).toBe(true);
    expect(askedChange(0)).toMatchObject({ profileId: "cliproxy:a1", mode: "free" });

    // Case 2: agent tries `set_billing a1 modelId=claude-opus-4-6 flat_rate` -> MUST raise operator card.
    const modelRes = await run(
      { profileId: "cliproxy:a1", modelId: "claude-opus-4-6", billing: "flat_rate" },
      deps(routerStore),
    );
    expect(modelRes.asked).toBe(true);
    expect(askedChange(1)).toMatchObject({
      profileId: "cliproxy:a1",
      modelId: "claude-opus-4-6",
      mode: "flat_rate",
    });
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(writers.setModelOwnerBilling).not.toHaveBeenCalled();
  });

  it("does not report inheriting router accounts after router billing inheritance removal", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: 1,
      accounts: [
        {
          ref: "ref-a1",
          type: "claude",
          signIn: true,
          label: "label-a1",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-sonnet-4-6" }],
          prefix: "a1",
        },
        {
          ref: "ref-a2",
          type: "antigravity",
          signIn: true,
          label: "label-a2",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-sonnet-4-6" }],
          prefix: "a2",
        },
        {
          ref: "ref-a7",
          type: "claude",
          signIn: false,
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-sonnet-4-6" }],
          prefix: "a7",
        },
      ],
    });
    const baseProfiles = {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fake-test-key" }, // secret-scan-ok: fake
      "anthropic:via:cliproxy:a1": {
        type: "api_key",
        provider: "anthropic",
        key: "fake-test-key", // secret-scan-ok: fake
        accountKind: "subscription",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "ref-a1",
          label: "CLIProxyAPI",
        },
      },
      "google-antigravity:via:cliproxy:a2": {
        type: "api_key",
        provider: "google-antigravity",
        key: "fake-test-key", // secret-scan-ok: fake
        accountKind: "subscription",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "ref-a2",
          label: "CLIProxyAPI",
        },
      },
      "anthropic:via:cliproxy:a7": {
        type: "api_key",
        provider: "anthropic",
        key: "fake-test-key", // secret-scan-ok: fake
        accountKind: "api",
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a7",
          ref: "ref-a7",
          label: "CLIProxyAPI",
        },
      },
    };

    // Flat rate on router -> operator Allow card carries no inheritingAccounts list (each :via: account owns its own kind/billing).
    const cardRes = await run(
      { profileId: "cliproxy:default", billing: "flat_rate" },
      deps({ version: 1, profiles: baseProfiles }),
    );
    expect(cardRes.asked).toBe(true);
    expect(askedChange(0)).toMatchObject({ profileId: "cliproxy:default", mode: "flat_rate" });
    expect(askedChange(0)).not.toHaveProperty("inheritingAccounts");

    // Pay per use on flat-rate router -> agent confirm facts do not claim any accounts inherit router billing.
    const confirmRes = await run(
      { profileId: "cliproxy:default", billing: "pay_per_use" },
      deps({
        version: 1,
        profiles: baseProfiles,
        ownerBilling: { "cliproxy:default": { default: { mode: "flat_rate", by: "operator", at: AT } } },
      }),
    );
    expect(confirmRes.error).toBe("confirm_required");
    expect(String(confirmRes.message)).not.toContain("sign-in accounts behind it");
  });

  it("formats :via: profiles with human display name + via label and never raw via:cliproxy:a1", () => {
    expect(
      formatSetBillingAccountName("anthropic:via:cliproxy:a1", "anthropic", {
        accountName: "Claude 1",
        viaLabel: "CLIProxyAPI",
      }),
    ).toBe("Claude 1 · via CLIProxyAPI");
    expect(formatSetBillingAccountName("anthropic:via:cliproxy:a1", "anthropic")).toBe("Claude (a1) · via CLIProxyAPI");
    expect(formatSetBillingAccountName("google-antigravity:via:cliproxy:a8", "google-antigravity")).toBe(
      "Google Antigravity (a8) · via CLIProxyAPI",
    );
    expect(formatSetBillingAccountName("anthropic:via:cliproxy:a1", "anthropic")).not.toContain("via:cliproxy:a1");
    expect(formatSetBillingAccountName("cliproxy:default", "cliproxy")).toBe("Cliproxy");
  });
});
