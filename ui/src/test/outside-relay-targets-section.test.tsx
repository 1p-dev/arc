/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { OutsideRelayTargetsSection } from "@/components/permissions/OutsideRelayTargetsSection";

const LEAD_A = "agent:local-lead:subagent:a2a-platform-lead";
const LEAD_B = "agent:ops:subagent:a2a-ops-lead";

function fakeGateway(initial: { targets: string[] | null; defaults: string[] }) {
  const state = {
    targets: initial.targets ? [...initial.targets] : null,
    defaults: [...initial.defaults],
  };
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "agent.outsideRelayTargets.get") {
      return {
        type: "res",
        id: "1",
        ok: true,
        payload: { agentId: params.agentId, targets: state.targets, defaults: state.defaults },
      };
    }
    if (method === "agent.outsideRelayTargets.set") {
      state.targets = params.targets === null ? null : [...(params.targets as string[])];
      return {
        type: "res",
        id: "2",
        ok: true,
        payload: { agentId: params.agentId, targets: state.targets, defaults: state.defaults, changed: true },
      };
    }
    return { type: "res", id: "3", ok: false, error: { code: "UNKNOWN", message: `unexpected ${method}` } };
  });
  const client = { status: "connected", request, onStatus: () => () => {}, on: () => () => {} };
  return { client: client as unknown as GatewayClient, request, state };
}

afterEach(() => {
  cleanup();
});

describe("OutsideRelayTargetsSection on the Agents page", () => {
  it("validates canonical :subagent: keys, saves additions and removals through agent.outsideRelayTargets.set", async () => {
    const gw = fakeGateway({ targets: null, defaults: [] });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="local-lead" agentName="Local Lead" />
      </GatewayContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/None set\. Outside turns on Local Lead/)).toBeTruthy();
    });

    const input = screen.getByLabelText("Outside relay target session key");
    fireEvent.change(input, { target: { value: "agent:main:main" } });
    fireEvent.click(screen.getByRole("button", { name: "Add target" }));

    expect(screen.getByRole("alert").textContent).toContain("canonical agent:<id>:subagent:<id>");
    expect(gw.request).not.toHaveBeenCalledWith("agent.outsideRelayTargets.set", expect.anything());

    fireEvent.change(input, { target: { value: LEAD_A.toUpperCase() } });
    fireEvent.click(screen.getByRole("button", { name: "Add target" }));

    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "local-lead",
        targets: [LEAD_A],
      });
    });
    expect(await screen.findByText(LEAD_A)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: `Remove ${LEAD_A}` }));
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "local-lead",
        targets: null,
      });
    });
  });

  it("shows inherited site defaults and lets the operator block them with an explicit empty list", async () => {
    const gw = fakeGateway({ targets: null, defaults: [LEAD_B] });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="local-lead" agentName="Local Lead" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText(LEAD_B)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Block site defaults" }));

    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "local-lead",
        targets: [],
      });
    });
    expect(await screen.findByText(/Empty list for Local Lead/)).toBeTruthy();
  });
});
