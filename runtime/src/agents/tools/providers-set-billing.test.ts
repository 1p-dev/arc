// `providers` action=set_billing (T-d2857f130598): an agent sets owner billing only through the confirm step, and
// then through the page's own server path (`gateway/owner-billing/apply.ts`): the same writer, args, refusals, cache
// flush and log line as `providers.setBilling` / `providers.setModelBilling`, with the confirming session recorded.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";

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

const { executeSetBilling } = await import("./providers-set-billing.js");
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

function deps(store: StoreShape = storeWith()) {
  return { read: () => store as never, agentDir: () => "/tmp/agent", now: () => Date.parse(AT) };
}

async function confirmThenSet(params: Record<string, unknown>, d = deps()) {
  const first = (await executeSetBilling(params, CTX, d)) as Record<string, unknown>;
  expect(first.error).toBe("confirm_required");
  const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
  expect(token).toBeTruthy();
  return (await executeSetBilling({ ...params, confirm: token, reason: "it runs on subscriptions" }, CTX, d)) as Record<
    string,
    unknown
  >;
}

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
  ]) {
    fn.mockClear();
  }
});

describe("providers action=set_billing", () => {
  it("asks to confirm first, naming the change, and writes nothing before the yes", async () => {
    const answer = (await executeSetBilling(
      { action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" },
      CTX,
      deps(),
    )) as Record<string, unknown>;
    expect(answer.error).toBe("confirm_required");
    expect(String(answer.message)).toContain("from Not set to Flat rate");
    expect(String(answer.message)).toContain("never switches a use on or off");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });

  it("sets it after the confirm, recording the confirming session and its why, and records the confirm", async () => {
    const done = await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" });
    expect(done.status).toBe("ok");
    expect(writers.setAccountOwnerBilling).toHaveBeenCalledTimes(1);
    expect(writers.setAccountOwnerBilling).toHaveBeenCalledWith({
      profileId: "cliproxy:default",
      mode: "flat_rate",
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

  it("asks for a reason with the token, and spends nothing without one", async () => {
    const params = { action: "set_billing", profileId: "cliproxy:default", billing: "free" };
    const first = (await executeSetBilling(params, CTX, deps())) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
    const noReason = (await executeSetBilling({ ...params, confirm: token }, CTX, deps())) as Record<string, unknown>;
    expect(noReason.error).toBe("confirm_reason_required");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("asks again when the setting changed between the ask and the yes", async () => {
    const params = { action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" };
    const first = (await executeSetBilling(params, CTX, deps())) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
    // The operator set Free on the page in between.
    const changed = storeWith({ "cliproxy:default": { default: { mode: "free", by: "operator", at: AT } } });
    const again = (await executeSetBilling(
      { ...params, confirm: token, reason: "subscriptions" },
      CTX,
      deps(changed),
    )) as Record<string, unknown>;
    expect(again.error).toBe("confirm_required");
    expect(String(again.message)).toContain("billing setting changed");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("a token for one connection or mode does not set another", async () => {
    const first = (await executeSetBilling(
      { action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" },
      CTX,
      deps(),
    )) as Record<string, unknown>;
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
    const other = (await executeSetBilling(
      { action: "set_billing", profileId: "cliproxy:default", billing: "free", confirm: token, reason: "x" },
      CTX,
      deps(),
    )) as Record<string, unknown>;
    expect(other.error).toBe("confirm_required");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("sets one model's billing, and clears it with not_set", async () => {
    await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "free", modelId: "gpt-x" });
    expect(writers.setModelOwnerBilling).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "cliproxy:default",
        modelId: "gpt-x",
        mode: "free",
        setBy: expect.objectContaining({ by: "agent" }),
      }),
    );
    clearConfirmTokensForTest();
    const set = storeWith({ "cliproxy:default": { models: { "gpt-x": { mode: "free", by: "operator", at: AT } } } });
    await confirmThenSet(
      { action: "set_billing", profileId: "cliproxy:default", billing: "not_set", modelId: "gpt-x" },
      deps(set),
    );
    expect(writers.setModelOwnerBilling).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelId: "gpt-x", mode: null }),
    );
  });

  it("refuses a sandboxed session, and a curated or unknown account, before any confirm", async () => {
    const sandboxed = (await executeSetBilling(
      { action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" },
      { ...CTX, sandboxed: true },
      deps(),
    )) as Record<string, unknown>;
    expect(sandboxed.error).toBe("sandboxed");
    const curated = (await executeSetBilling(
      { action: "set_billing", profileId: "anthropic:default", billing: "flat_rate" },
      CTX,
      deps(),
    )) as Record<string, unknown>;
    expect(curated.error).toBe("not_configurable");
    const unknown = (await executeSetBilling(
      { action: "set_billing", profileId: "nope:default", billing: "flat_rate" },
      CTX,
      deps(),
    )) as Record<string, unknown>;
    expect(unknown.error).toBe("unknown_account");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("changes nothing and asks nothing when it already bills that way", async () => {
    const set = storeWith({ "cliproxy:default": { default: { mode: "flat_rate", by: "operator", at: AT } } });
    const same = (await executeSetBilling(
      { action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" },
      CTX,
      deps(set),
    )) as Record<string, unknown>;
    expect(same.status).toBe("ok");
    expect(String(same.note)).toContain("Nothing to change");
    expect(writers.setAccountOwnerBilling).not.toHaveBeenCalled();
  });

  it("writes exactly what the page's RPC writes for the same choice, apart from who set it", async () => {
    await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" });
    const fromTool = writers.setAccountOwnerBilling.mock.calls[0]?.[0] as Record<string, unknown>;
    const respond = vi.fn();
    await providerBillingHandlers["providers.setBilling"]({
      params: { profileId: "cliproxy:default", mode: "flat_rate" },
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
    const done = await confirmThenSet({ action: "set_billing", profileId: "cliproxy:default", billing: "flat_rate" });
    expect(done.error).toBe("not_set");
    expect(String(done.message)).toContain("could not be written");
    expect(record.recordConfirmedCall).not.toHaveBeenCalled();
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });
});
