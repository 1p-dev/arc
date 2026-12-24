/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { OutsideRelayTargetsSection } from "@/components/permissions/OutsideRelayTargetsSection";

const LEAD_A = "agent:research:subagent:a2a-platform-lead";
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
        <OutsideRelayTargetsSection agentId="research" agentName="Research" />
      </GatewayContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText("None added.")).toBeTruthy();
    });
    const description = screen.getByText(
      /To let it message another chat, add that chat here\. Ask your agent for the chat's key\./,
    ).textContent ?? "";
    for (const starter of [
      "a webhook",
      "an email",
      "a contact",
      "another person's phone call",
      "another Arc instance",
      "a scheduled job that one of them set or whose maker isn't recorded",
    ]) {
      expect(description).toContain(starter);
    }

    const input = screen.getByLabelText("Helper chat key");
    expect(input.getAttribute("placeholder")).toBe("agent:research:subagent:1a2b3c");
    fireEvent.change(input, { target: { value: "agent:main:main" } });
    fireEvent.click(screen.getByRole("button", { name: "Add chat" }));

    expect(screen.getByRole("alert").textContent).toBe(
      "Paste a helper chat's full key, like agent:research:subagent:1a2b3c. Your own chats can't be added.",
    );
    expect(gw.request).not.toHaveBeenCalledWith("agent.outsideRelayTargets.set", expect.anything());

    fireEvent.change(input, { target: { value: LEAD_A.toUpperCase() } });
    fireEvent.click(screen.getByRole("button", { name: "Add chat" }));

    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "research",
        targets: [LEAD_A],
      });
    });
    expect(await screen.findByText(LEAD_A)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: `Remove ${LEAD_A}` }));
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "research",
        targets: null,
      });
    });
  });

  it("shows inherited site defaults and lets the operator block them with an explicit empty list", async () => {
    const gw = fakeGateway({ targets: null, defaults: [LEAD_B] });
    render(
      <GatewayContext.Provider value={gw.client}>
        <OutsideRelayTargetsSection agentId="research" agentName="Research" />
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText(LEAD_B)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Block site defaults" }));

    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("agent.outsideRelayTargets.set", {
        agentId: "research",
        targets: [],
      });
    });
    expect(await screen.findByText(/None allowed for Research/)).toBeTruthy();
  });
});
