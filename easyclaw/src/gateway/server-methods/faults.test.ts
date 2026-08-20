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
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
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
});

describe("scope classification", () => {
  it("gates all three methods ADMIN, so the family cannot drift to WRITE", () => {
    for (const method of ["faults.set", "faults.clear", "faults.list"]) {
      expect(resolveRequiredOperatorScopeForMethod(method)).toBe("operator.admin");
    }
  });
});

describe("faults.set", () => {
  it("reports the mask check as unknown for entity kinds with no durable disable", async () => {
    const res = await call("faults.set", {
      entity: { kind: "provider", provider: "acme" },
      state: "overloaded",
      reason: "drill S-C",
    });
    expect(res.ok).toBe(true);
    const fault = (res.payload as { fault: Record<string, unknown> }).fault;
    expect(fault.state).toBe("overloaded");
    expect(fault.maskCheck).toEqual({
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
