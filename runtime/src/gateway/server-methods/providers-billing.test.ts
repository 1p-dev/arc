/**
 * Defensive tests for providers.setBilling and providers.setModelBilling
 * (A-1129-01, D-1130): strictly operator-only, admin-scoped, refuses loopback
 * agent tools, internal runtime capabilities, non-operator apps, null clients,
 * invalid params, and non-configurable curated providers; preserves #622
 * router-panel RPC scope boundaries.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { billingPhraseOfStoredProfile } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { isAdminOnlyMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import type { GatewayClient } from "./types.js";

const store = vi.hoisted(() => ({
  setAccountOwnerBilling: vi.fn(async (params: { profileId: string; mode: string | null }) => ({
    ok: true as const,
    ownerBilling: {
      configurable: true as const,
      ...(params.mode
        ? { default: { mode: params.mode, by: "operator" as const, at: "2026-11-30T08:00:00.000Z" } }
        : {}),
      models: {},
    },
  })),
  setModelOwnerBilling: vi.fn(async (params: { profileId: string; modelId: string; mode: string | null }) => ({
    ok: true as const,
    ownerBilling: {
      configurable: true as const,
      models: params.mode
        ? { [params.modelId]: { mode: params.mode, by: "operator" as const, at: "2026-11-30T08:00:00.000Z" } }
        : {},
    },
  })),
  clearModelOwnerBillingOverrides: vi.fn(async () => ({
    ok: true as const,
    ownerBilling: { configurable: true as const, models: {} },
  })),
}));

const events = vi.hoisted(() => ({ emitCatalogChanged: vi.fn() }));
const picks = vi.hoisted(() => ({ clearModelPicksPlanCache: vi.fn() }));
const positions = vi.hoisted(() => ({ forgetProviderOrders: vi.fn() }));

vi.mock("../../agents/auth-profiles/owner-billing.js", () => store);
vi.mock("../../agents/providers/events.js", () => events);
vi.mock("../../agents/model-picks.js", () => picks);
vi.mock("./kind-positions.js", () => positions);

const { providerBillingHandlers } = await import("./providers-billing.js");

function client(id: string, displayName?: string, internal?: GatewayClient["internal"]): GatewayClient {
  return {
    connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } },
    internal,
  } as GatewayClient;
}

async function callMethod(
  method: "providers.setBilling" | "providers.setModelBilling" | "providers.setRouterBilling",
  who: GatewayClient | null,
  params: Record<string, unknown>,
) {
  const respond = vi.fn();
  await providerBillingHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code: string; message: string }?];
}

describe("providers.setBilling & providers.setModelBilling (owner-only)", () => {
  beforeEach(() => {
    store.setAccountOwnerBilling.mockClear();
    store.setModelOwnerBilling.mockClear();
    store.clearModelOwnerBillingOverrides.mockClear();
    events.emitCatalogChanged.mockClear();
    picks.clearModelPicksPlanCache.mockClear();
    positions.forgetProviderOrders.mockClear();
  });

  it("requires operator.admin scope and preserves #622 router-panel RPC scopes", () => {
    for (const method of [
      "providers.setBilling",
      "providers.setModelBilling",
      "providers.setRouterBilling",
      "routers.panel.status",
      "routers.panel.setManagementKey",
      "routers.panel.clearManagementKey",
      "routers.panel.signin",
      "routers.panel.nameAccounts",
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe("operator.admin");
      expect(isAdminOnlyMethod(method), method).toBe(true);
    }
  });

  it("allows the operator UI to set/clear connection and per-model billing and invalidates caches", async () => {
    const operator = client("player-one-control-ui", "Player One");
    const [okConn, resConn] = await callMethod("providers.setBilling", operator, {
      profileId: "1p-provider:default",
      mode: "flat_rate",
    });
    expect(okConn).toBe(true);
    expect(resConn).toMatchObject({ ok: true, profileId: "1p-provider:default" });
    expect(store.setAccountOwnerBilling).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "1p-provider:default", mode: "flat_rate", setBy: { by: "operator" } }),
    );
    expect(events.emitCatalogChanged).toHaveBeenCalledWith("providers.setBilling");
    expect(picks.clearModelPicksPlanCache).toHaveBeenCalledTimes(1);
    expect(positions.forgetProviderOrders).toHaveBeenCalledTimes(1);

    const [okModel, resModel] = await callMethod("providers.setModelBilling", operator, {
      profileId: "1p-provider:default",
      modelId: "claude-opus-4-6",
      mode: "pay_per_use",
    });
    expect(okModel).toBe(true);
    expect(resModel).toMatchObject({ ok: true, profileId: "1p-provider:default", modelId: "claude-opus-4-6" });
    expect(store.setModelOwnerBilling).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "1p-provider:default",
        modelId: "claude-opus-4-6",
        mode: "pay_per_use",
        setBy: { by: "operator" },
      }),
    );
    expect(events.emitCatalogChanged).toHaveBeenCalledWith("providers.setModelBilling");
  });

  it("refuses agent tools over loopback, localRuntimeCapability, internal clients, and null clients", async () => {
    const hostileCallers: Array<GatewayClient | null> = [
      client("gateway-client", "agent"),
      client("gateway-client", "Player One Internal Network"),
      client("player-one-control-ui", "Player One", { localRuntimeCapability: {} as never }),
      null,
    ];
    for (const who of hostileCallers) {
      const [okConn] = await callMethod("providers.setBilling", who, {
        profileId: "1p-provider:default",
        mode: "flat_rate",
      });
      expect(okConn).toBe(false);

      const [okModel] = await callMethod("providers.setModelBilling", who, {
        profileId: "1p-provider:default",
        modelId: "claude-opus-4-6",
        mode: "free",
      });
      expect(okModel).toBe(false);

      const [okRouter, , routerError] = await callMethod("providers.setRouterBilling", who, {
        connectionProfileId: "cliproxy:default",
        shown: [{ profileId: "cliproxy:a1", digest: "d" }],
        set: ["cliproxy:a1"],
      });
      expect(okRouter).toBe(false);
      // Refused as not the operator, before the batch reads anything (review P3-8).
      expect(routerError?.message).toContain("this is the operator's own setting");
    }
    expect(store.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(store.setModelOwnerBilling).not.toHaveBeenCalled();
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });

  it("refuses malformed params, empty writes, and unsupported billing modes", async () => {
    const operator = client("player-one-control-ui", "Player One");
    for (const bad of [
      { profileId: "1p-provider:default" },
      { profileId: "1p-provider:default", mode: "included" },
      { profileId: "1p-provider:default", mode: "flat_rate", extra: true },
      { profileId: "", mode: "flat_rate" },
    ]) {
      const [ok] = await callMethod("providers.setBilling", operator, bad);
      expect(ok).toBe(false);
    }
    for (const bad of [
      { profileId: "1p-provider:default", modelId: "", mode: "free" },
      { profileId: "1p-provider:default", modelId: "m1", mode: "subscription" },
      { profileId: "1p-provider:default", mode: "free" },
    ]) {
      const [ok] = await callMethod("providers.setModelBilling", operator, bad);
      expect(ok).toBe(false);
    }
    expect(store.setAccountOwnerBilling).not.toHaveBeenCalled();
    expect(store.setModelOwnerBilling).not.toHaveBeenCalled();
  });

  it("surfaces service-layer not_configurable refusals without emitting catalog changes", async () => {
    store.setAccountOwnerBilling.mockResolvedValueOnce({ ok: false, error: "not_configurable" } as never);
    const operator = client("player-one-control-ui", "Player One");
    const [ok, , err] = await callMethod("providers.setBilling", operator, {
      profileId: "anthropic:api-key",
      mode: "flat_rate",
    });
    expect(ok).toBe(false);
    expect(err?.message).toContain("not a router or custom connection");
    expect(events.emitCatalogChanged).not.toHaveBeenCalled();
  });

  it("ignores any billing spoofing attempted in credential metadata (only store.ownerBilling counts)", () => {
    const spoofedStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "1p-provider:default": {
          type: "api_key",
          provider: "1p-provider",
          key: "sk-custom",
          metadata: { billing: "flat_rate", ownerBilling: "free", accountPlan: "on" },
        },
      },
    };
    expect(billingPhraseOfStoredProfile(spoofedStore, "1p-provider:default", "claude-sonnet-4-6")).toBe("pay_per_use");
  });
});
