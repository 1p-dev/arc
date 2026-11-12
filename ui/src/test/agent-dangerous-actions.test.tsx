/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GatewayContext } from "@/gateway/store";
import { allowedDangerousActions } from "@/lib/agent-detail-policy";
import { AgentDangerousActions } from "@/pages/agents/AgentDangerousActions";

afterEach(cleanup);

/**
 * The agent page's Dangerous section (operator, 2026-11-12): a system agent is
 * never made the main agent or deleted, and a sandboxed agent is never made the
 * main one. The action is not drawn, rather than drawn and greyed, and a line
 * says why. The gateway refuses the same cases (`systemAgentRefusal`).
 */

const gateway = { status: "connected", request: vi.fn(async () => ({ ok: true, payload: {} })) };

function renderFor(agent: Parameters<typeof AgentDangerousActions>[0]["agent"]) {
  render(
    <GatewayContext.Provider value={gateway as never}>
      <AgentDangerousActions agent={agent} name="Ada" onDelete={() => {}} />
    </GatewayContext.Provider>,
  );
}

const makeMain = () => screen.queryByRole("button", { name: /make .* the main agent/i });
const deleteThis = () => screen.queryByRole("button", { name: "Delete this agent" });

describe("the Dangerous section's actions", () => {
  it("offers both to a normal agent, with no line about why", () => {
    renderFor({ id: "ada", tags: ["Content"], sandbox: false, isDefault: false });
    expect(makeMain()).toBeInTheDocument();
    expect(deleteThis()).toBeInTheDocument();
    expect(screen.queryByText(/system agent|sandboxed agent|This is the main agent/i)).not.toBeInTheDocument();
  });

  it.each([
    ["the passthrough agent, by its id", { id: "passthrough", tags: [] }],
    ["the coordinator, by its System tag", { id: "coordinator", tags: ["System", "Management"] }],
    ["the Flowdown compiler, by its System tag", { id: "flowdown-compiler", tags: ["System"] }],
    ["a system agent whose tag is cased differently", { id: "engram", tags: [" system "] }],
  ])("offers neither to %s, and says why", (_label, agent) => {
    renderFor({ ...agent, sandbox: false, isDefault: false });
    expect(makeMain()).not.toBeInTheDocument();
    expect(deleteThis()).not.toBeInTheDocument();
    expect(screen.getByText(/system agent.*cannot be made the main agent or deleted/i)).toBeInTheDocument();
  });

  it("offers a sandboxed agent Delete but not Make main, and says why", () => {
    renderFor({ id: "support", tags: [], sandbox: true, isDefault: false });
    expect(makeMain()).not.toBeInTheDocument();
    expect(deleteThis()).toBeInTheDocument();
    expect(screen.getByText(/sandboxed agent cannot be the main agent/i)).toBeInTheDocument();
  });

  it("offers the main agent neither, as it always has", () => {
    renderFor({ id: "main", tags: [], sandbox: false, isDefault: true });
    expect(makeMain()).not.toBeInTheDocument();
    expect(deleteThis()).not.toBeInTheDocument();
    expect(screen.getByText(/This is the main agent/)).toBeInTheDocument();
  });
});

describe("allowedDangerousActions", () => {
  it("reads a system agent before the main agent, so the stronger reason is the one said", () => {
    expect(allowedDangerousActions({ id: "coordinator", tags: ["System"], isDefault: true })).toMatchObject({
      makeMain: false,
      delete: false,
      note: expect.stringContaining("system agent"),
    });
  });

  it("does not take an agent for a system agent because of its name", () => {
    // An id that merely contains "system" is not a system agent: the tag decides.
    expect(allowedDangerousActions({ id: "system-notes", tags: ["Notes"] })).toEqual({
      makeMain: true,
      delete: true,
      note: null,
    });
  });
});
