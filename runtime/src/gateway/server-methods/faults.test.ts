import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { __testing as storeTesting } from "../../faults/injection-store.js";
import { resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import { __testing as faultsTesting, faultsHandlers } from "./faults.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(() => ({
    version: 1,
    profiles: {},
  })),
  readOperatorDisabledProviderIds: vi.fn<() => ReadonlySet<string>>(() => new Set<string>()),
  readUnavailableModels: vi.fn<() => Array<{ modelKey: string; reason: string }>>(() => []),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));

vi.mock("../../agents/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-selection.js")>()),
  readOperatorDisabledProviderIds: mocks.readOperatorDisabledProviderIds,
}));

vi.mock("../../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/store.js")>()),
  readUnavailableModels: mocks.readUnavailableModels,
}));

type Response = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function call(
  method: string,
  params: Record<string, unknown>,
  client?: unknown,
): Promise<Response> {
  let response: Response | null = null;
  const opts = {
    params,
    client: client ?? null,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      response = { ok, payload, error };
    },
  } as unknown as GatewayRequestHandlerOptions;
  await faultsHandlers[method](opts);
  if (!response) {
    throw new Error(`${method} never responded`);
  }
  return response;
}

afterEach(() => {
  storeTesting.resetForTest();
  faultsTesting.resetWiringForTest();
  mocks.readOperatorDisabledProviderIds.mockReturnValue(new Set<string>());
  mocks.readUnavailableModels.mockReturnValue([]);
});

async function maskOf(entity: Record<string, unknown>, state = "auth"): Promise<unknown> {
  const res = await call("faults.set", { entity, state, reason: "drill" });
  expect(res.ok, JSON.stringify(res.error)).toBe(true);
  return (res.payload as { fault: { maskCheck: unknown } }).fault.maskCheck;
}

describe("scope classification", () => {
  it("gates all three methods ADMIN, so the family cannot drift to WRITE", () => {
    for (const method of ["faults.set", "faults.clear", "faults.list"]) {
      expect(resolveRequiredOperatorScopeForMethod(method)).toBe("operator.admin");
    }
  });
});

describe("faults.set", () => {
  /**
   * #519. These four replace one test that asserted the defect ("unknown for
   * entity kinds with no durable disable"): provider and model faults answered
   * `unknown` unconditionally, so the guard against arranging a drill that
   * cannot be reached never fired for two of the three kinds. It is rewritten,
   * not deleted -- the case it covered (a provider fault with nothing standing)
   * is the first one below, now asserting the answer instead of the silence.
   */
  it("reports CLEAR for a provider that is not switched off", async () => {
    expect(await maskOf({ kind: "provider", provider: "acme" }, "overloaded")).toEqual({
      status: "clear",
    });
  });

  it("reports MASKED for a provider the operator switched off", async () => {
    mocks.readOperatorDisabledProviderIds.mockReturnValue(new Set(["acme"]));
    expect(await maskOf({ kind: "provider", provider: "acme" }, "overloaded")).toEqual({
      status: "masked",
      by: "provider_disabled",
      detail: "providers.db enabled=false",
    });
  });

  /**
   * The live incident this arm exists for: an earlier drill flagged
   * gpt-5.6-luna `model_not_found` in routing.db, and every model-level fault
   * armed on luna afterwards was vacuous -- the model was dropped at compile
   * before any fault could apply. The check that should have said so answered
   * "unknown" for an entire round.
   */
  it("reports MASKED, with the reason, for a model carrying a routing_unavailable row", async () => {
    mocks.readUnavailableModels.mockReturnValue([
      { modelKey: "openai-codex/gpt-5.6-luna", reason: "model_not_found" },
    ]);
    expect(
      await maskOf(
        { kind: "model", modelId: "gpt-5.6-luna", provider: "openai-codex" },
        "overloaded",
      ),
    ).toEqual({ status: "masked", by: "model_unavailable", detail: "model_not_found" });
  });

  it("matches a bare model id against any provider's flagged row", async () => {
    mocks.readUnavailableModels.mockReturnValue([
      { modelKey: "openai-codex/gpt-5.6-luna", reason: "operator_ignored" },
    ]);
    expect(await maskOf({ kind: "model", modelId: "gpt-5.6-luna" }, "overloaded")).toEqual({
      status: "masked",
      by: "model_unavailable",
      detail: "operator_ignored",
    });
  });

  it("reports CLEAR for a model with no flag, and does not match a different model", async () => {
    mocks.readUnavailableModels.mockReturnValue([
      { modelKey: "openai-codex/gpt-5.6-terra", reason: "operator_ignored" },
    ]);
    expect(
      await maskOf(
        { kind: "model", modelId: "gpt-5.6-luna", provider: "openai-codex" },
        "overloaded",
      ),
    ).toEqual({ status: "clear" });
  });

  /**
   * The three-state check earns its third state HERE and only here: a read
   * that threw established nothing, so "unknown" is the honest answer. A store
   * that merely fails open answers "clear", because the enforcement path reads
   * the same empty answer and nothing is masking the drill.
   */
  it("reports UNKNOWN when the probe cannot establish an answer at all", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockImplementationOnce(() => {
      throw new Error("auth store unreadable");
    });
    expect(await maskOf({ kind: "account", profileId: "acme:work" })).toEqual({
      status: "unknown",
      why: "availability probe returned no verdict",
    });
  });

  it("reports MASKED when the target account carries a standing operator disable", async () => {
    mocks.loadAuthProfileStoreForRuntime.mockReturnValueOnce({
      version: 1,
      profiles: { "acme:work": { type: "api_key", provider: "acme", key: "test" } },
      operatorDisabled: { "acme:work": { setAt: Date.now() } },
    } as unknown as AuthProfileStore);
    const res = await call("faults.set", {
      entity: { kind: "account", profileId: "acme:work" },
      state: "auth",
      reason: "drill",
    });
    const fault = (res.payload as { fault: Record<string, unknown> }).fault;
    expect(fault.maskCheck).toEqual({
      status: "masked",
      by: "operator_disable",
      detail: "permanent",
    });
  });

  it("reports CLEAR for an account with no disable standing", async () => {
    const res = await call("faults.set", {
      entity: { kind: "account", profileId: "acme:work" },
      state: "auth",
      reason: "drill",
    });
    const fault = (res.payload as { fault: Record<string, unknown> }).fault;
    expect(fault.maskCheck).toEqual({ status: "clear" });
  });

  it("records the requester from the connected device identity", async () => {
    const res = await call(
      "faults.set",
      { entity: { kind: "provider", provider: "acme" }, state: "overloaded", reason: "drill" },
      { connect: { device: { id: "device-abc" } }, connId: "conn-1" },
    );
    const fault = (res.payload as { fault: Record<string, unknown> }).fault;
    expect(fault.requestedBy).toBe("device-abc");
  });

  it("refuses a malformed entity with the accepted shapes in the message", async () => {
    const res = await call("faults.set", { entity: { kind: "provider" }, state: "overloaded" });
    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain("faults.set needs an entity");
  });

  it("surfaces the store's vocabulary error verbatim", async () => {
    const res = await call("faults.set", {
      entity: { kind: "provider", provider: "acme" },
      state: "sleepy",
      reason: "drill",
    });
    expect(res.ok).toBe(false);
    expect(res.error?.message).toContain('unknown fault state "sleepy"');
  });
});

describe("faults.clear and faults.list", () => {
  it("clears by id and reports the cleared record", async () => {
    const setRes = await call("faults.set", {
      entity: { kind: "account", profileId: "acme:work" },
      state: "auth",
      reason: "drill",
    });
    const id = (setRes.payload as { fault: { id: string } }).fault.id;
    const clearRes = await call("faults.clear", { id });
    expect(clearRes.ok).toBe(true);
    expect((clearRes.payload as { cleared: unknown[] }).cleared).toHaveLength(1);
  });

  it("refuses a clear with no selector", async () => {
    const res = await call("faults.clear", {});
    expect(res.ok).toBe(false);
  });

  it("lists active and recently ended faults separately", async () => {
    await call("faults.set", {
      entity: { kind: "provider", provider: "acme" },
      state: "overloaded",
      reason: "drill",
    });
    await call("faults.set", {
      entity: { kind: "provider", provider: "other" },
      state: "rate_limit",
      reason: "drill",
    });
    await call("faults.clear", { entity: { kind: "provider", provider: "other" } });
    const res = await call("faults.list", {});
    const payload = res.payload as { faults: unknown[]; recent: { ended: string }[] };
    expect(payload.faults).toHaveLength(1);
    expect(payload.recent).toHaveLength(1);
    expect(payload.recent[0].ended).toBe("cleared");
  });
});
