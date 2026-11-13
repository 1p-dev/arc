/** @vitest-environment jsdom */

/**
 * A route with no model: no provider is connected, so the runtime answers
 * routing.test with no `primary` (runtime NoRoute, source "none"). The routing
 * page and its simulator say so and name no model, instead of reading
 * `.provider` of nothing (the "something went wrong" page on a 4.0.25 tenant).
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SimulateBox, describeDefaultRoute } from "@/components/settings/RoutingSection";
import type { ResolvedRoute } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";

const NO_ROUTE: ResolvedRoute = { fallbacks: [], source: "none" };

describe("the routing page with no model to route to", () => {
  it("describes the default route as having no model, with no provider connected", () => {
    expect(describeDefaultRoute(NO_ROUTE)).toEqual({
      implicitDefault: null,
      noProviderConnected: true,
      effectiveDefaultChainLength: null,
    });
    expect(describeDefaultRoute(null)).toEqual({
      implicitDefault: null,
      noProviderConnected: false,
      effectiveDefaultChainLength: null,
    });
    expect(
      describeDefaultRoute({
        primary: { provider: "fixture-provider", model: "fixture-model" },
        fallbacks: ["fixture-provider/other"],
        source: "platform",
      }),
    ).toEqual({
      implicitDefault: "fixture-provider/fixture-model",
      noProviderConnected: false,
      effectiveDefaultChainLength: 2,
    });
  });

  it("renders the simulator's answer for a route with no model", async () => {
    const gw = {
      status: "connected",
      on: () => () => {},
      request: async () => ({ ok: true, payload: { route: NO_ROUTE } }),
    };
    render(
      <GatewayContext.Provider value={gw as never}>
        <SimulateBox agents={[]} accountKindOf={() => undefined} />
      </GatewayContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    await waitFor(() => expect(screen.getByText(/no provider is connected/i)).toBeTruthy());
  });
});
