/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  provider: "alpha",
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

import { invalidateServerConfig } from "@/gateway/serverConfigCache";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { useConnectedModels } from "@/monitors/hooks";

function ConnectedModelsProbe() {
  const { models } = useConnectedModels();
  return <div>{models.map((model) => model.id).join(",")}</div>;
}

afterEach(() => {
  cleanup();
  state.gateway.request.mockReset();
  state.provider = "alpha";
  invalidateServerConfig();
  markModelCatalogChanged();
});

describe("useConnectedModels", () => {
  it("refetches a stale shared snapshot after every picker was unmounted", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "models.list") {
        return {
          ok: true,
          payload: {
            models: [{ id: `${state.provider}-model`, provider: state.provider }],
          },
        };
      }
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [{ provider: state.provider, source: "profile" }],
          },
        };
      }
      if (method === "config.get") {
        return { ok: true, payload: { config: {} } };
      }
      return { ok: false, error: { message: `Unexpected method: ${method}` } };
    });

    const first = render(<ConnectedModelsProbe />);
    expect(await screen.findByText("alpha-model")).toBeInTheDocument();
    first.unmount();

    state.provider = "beta";
    invalidateServerConfig();
    markModelCatalogChanged();

    render(<ConnectedModelsProbe />);

    await waitFor(() => {
      expect(screen.getByText("beta-model")).toBeInTheDocument();
    });
    expect(state.gateway.request).toHaveBeenCalledWith("models.list", {});
  });

  it("shows a gateway-connected runtime provider without an onboard status row", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "models.list") {
        return {
          ok: true,
          payload: {
            models: [
              {
                id: "responses-128k",
                provider: "easy-test-harness",
                connected: true,
              },
            ],
          },
        };
      }
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: [] } };
      }
      if (method === "config.get") {
        return { ok: true, payload: { config: {} } };
      }
      return { ok: false, error: { message: `Unexpected method: ${method}` } };
    });

    render(<ConnectedModelsProbe />);

    expect(await screen.findByText("responses-128k")).toBeInTheDocument();
  });
});
