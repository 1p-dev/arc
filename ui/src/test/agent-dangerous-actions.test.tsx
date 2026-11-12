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
 * says why. The gateway refuses the same cases (`systemAgentRefusal`), by the
 * four fixed ids and never by the System tag: on a real instance `main` and the
 * dev-fake agents carry the tag, and the gateway deletes the dev-fake ones.
 */

const gateway = { status: "connected", request: vi.fn(async () => ({ ok: true, payload: {} })) };

/** A roster row, tags and all: the page is handed the whole row and must not read the tag. */
type RosterRow = Parameters<typeof AgentDangerousActions>[0]["agent"] & { tags?: string[] };

function renderFor(agent: RosterRow) {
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
    ["the passthrough agent", { id: "passthrough", tags: [] }],
    ["the coordinator", { id: "coordinator", tags: ["System", "Management"] }],
    ["the Flowdown compiler", { id: "flowdown-compiler", tags: ["System"] }],
    ["Engram, whose row carries no tags at all", { id: "engram" }],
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

  it("gives a System-tagged main agent the main agent's own line, not the system agent's", () => {
    renderFor({ id: "main", tags: ["System"], sandbox: false, isDefault: true });
    expect(makeMain()).not.toBeInTheDocument();
    expect(deleteThis()).not.toBeInTheDocument();
    expect(screen.getByText(/This is the main agent/)).toBeInTheDocument();
    expect(screen.queryByText(/system agent/i)).not.toBeInTheDocument();
  });

  it("offers both to a System-tagged agent that is not one of the system agents", () => {
    renderFor({ id: "dev-fake-1", tags: ["System"], sandbox: false, isDefault: false });
    expect(makeMain()).toBeInTheDocument();
    expect(deleteThis()).toBeInTheDocument();
    expect(screen.queryByText(/system agent/i)).not.toBeInTheDocument();
  });
});

describe("allowedDangerousActions", () => {
  it("says the main agent's line first, even for a system agent that is the main one", () => {
    expect(allowedDangerousActions({ id: "coordinator", isDefault: true })).toMatchObject({
      makeMain: false,
      delete: false,
      note: expect.stringContaining("This is the main agent"),
    });
  });

  it("does not take an agent for a system agent because of its name", () => {
    // An id that merely contains "system" is not a system agent: the fixed ids decide.
    expect(allowedDangerousActions({ id: "system-notes" })).toEqual({
      makeMain: true,
      delete: true,
      note: null,
    });
  });
});
