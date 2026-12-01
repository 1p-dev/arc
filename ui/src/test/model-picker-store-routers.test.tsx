/** @vitest-environment jsdom */

// The full-screen picker's router groups come through the shared connected-models store (router plan v2, B-3): its
// real callers (the routing editor, the cron form, the harness model section) pass no `routers`, so the store must
// keep models.list's `routers` block and the picker must read it. Real store, gateway stubbed with the live answer.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveRouterModelsList } from "@/test/helpers/router-models";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway, useGatewayStatus: () => ({ status: "connected" }) }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { useConnectedModels } from "@/monitors/hooks";

/** A caller as the routing editor, the cron form and the harness section are: models and providers from the store,
 *  no `routers` of its own. */
function StoreFedPicker() {
  const { models, providers } = useConnectedModels();
  if (models.length === 0) return null;
  return <ModelPickerModal models={models} connectedProviders={providers} onSelect={vi.fn()} onClose={vi.fn()} />;
}

afterEach(() => {
  cleanup();
  state.gateway.request.mockReset();
  markModelCatalogChanged();
});

describe("the store-fed full-screen picker", () => {
  it("groups a router's rows by the service behind them from the store's routers block", async () => {
    const live = liveRouterModelsList();
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "models.list") return { ok: true, payload: { models: live.models, routers: live.routers } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [{ provider: "cliproxy", source: "profile" }] } };
      return { ok: true, payload: {} };
    });
    render(<StoreFedPicker />);
    await waitFor(() => expect(document.querySelector('[data-model-group="cliproxy/antigravity"]')).not.toBeNull());
    const groups = [...document.querySelectorAll("[data-model-group]")].map((el) => el.getAttribute("data-model-group"));
    expect(groups).toEqual(["cliproxy/antigravity", "cliproxy/anthropic", "cliproxy/google", "cliproxy/openai", "cliproxy/xai"]);
    expect(screen.getByRole("heading", { level: 3, name: "Antigravity via CLIProxyAPI" })).toBeInTheDocument();
  });
});
