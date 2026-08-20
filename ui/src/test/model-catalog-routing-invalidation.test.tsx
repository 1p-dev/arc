/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  routed: true,
  availability: undefined as Record<string, unknown> | undefined,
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

import {
  markModelCatalogChanged,
  routingEventInvalidatesModelCatalog,
} from "@/gateway/modelCatalogRevision";
import { useConnectedModels } from "@/monitors/hooks";

// Renders the two ROUTING-DERIVED fields of models.list, which is what the
// picker's "manual only" (#181) and availability (ruling 23) chips read.
function RoutingDerivedProbe() {
  const { models } = useConnectedModels();
  return (
    <div>
      {models.map((model) => (
        <span key={model.id}>
          {`${model.id}:routed=${String(model.routed)}:avail=${model.availability?.reason ?? "none"}`}
        </span>
      ))}
    </div>
  );
}

afterEach(() => {
  cleanup();
  state.gateway.request.mockReset();
  state.routed = true;
  state.availability = undefined;
  markModelCatalogChanged();
});

describe("routingEventInvalidatesModelCatalog", () => {
  it("counts table-shaped events and ignores per-message routing noise", () => {
    expect(routingEventInvalidatesModelCatalog({ type: "route.table_updated" })).toBe(true);
    expect(routingEventInvalidatesModelCatalog({ type: "route.model_unavailable" })).toBe(true);

    // The storm guard: route.resolved fires on EVERY message. Treating it as a
    // catalogue change would refetch the ~120 KB model list per turn.
    expect(routingEventInvalidatesModelCatalog({ type: "route.resolved" })).toBe(false);
    expect(routingEventInvalidatesModelCatalog({})).toBe(false);
    expect(routingEventInvalidatesModelCatalog(undefined)).toBe(false);
  });
});

describe("routing-derived model fields refresh without a reload", () => {
  it("re-delivers BOTH routed and availability after a routing-store change", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "models.list") {
        return {
          ok: true,
          payload: {
            models: [
              {
                id: "grok-4.6",
                provider: "xai",
                connected: true,
                routed: state.routed,
                ...(state.availability ? { availability: state.availability } : {}),
              },
            ],
          },
        };
      }
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: [{ provider: "xai", source: "profile" }] } };
      }
      return { ok: false, error: { message: `Unexpected method: ${method}` } };
    });

    const first = render(<RoutingDerivedProbe />);
    expect(await screen.findByText("grok-4.6:routed=true:avail=none")).toBeInTheDocument();
    first.unmount();

    // The operator ignores the model on the routing page. The gateway writes
    // routing.db and emits route.table_updated -- which now invalidates the
    // shared snapshot (store.ts), simulated here by the same call that
    // listener makes.
    state.routed = false;
    state.availability = { state: "unavailable", level: "model", reason: "model_ignored", source: "operator" };
    markModelCatalogChanged();

    render(<RoutingDerivedProbe />);

    // Ruling 23's chip has fresh data to render...
    await waitFor(() => {
      expect(screen.getByText("grok-4.6:routed=false:avail=model_ignored")).toBeInTheDocument();
    });
    // ...and #181's "manual only" chip does too, from the same refetch. The
    // prediction that one invalidation fix repairs both, pinned.
    expect(state.gateway.request).toHaveBeenCalledWith("models.list", {});
  });
});
