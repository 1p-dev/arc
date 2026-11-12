/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { allowedDangerousActions } from "@/lib/agent-detail-policy";
import { AgentDangerousActions } from "@/pages/agents/AgentDangerousActions";

afterEach(cleanup);

/**
 * The agent page's Dangerous section. It offers Delete this agent, and nothing
 * else: the gateway has no method to make another agent the main one, so the page
 * has no Make main agent button (operator, 2026-11-12: "Lets remove that option").
 * The main agent and a system agent are never deleted, and a line says why. The
 * action is not drawn, rather than drawn and greyed. The gateway refuses the same
 * cases (`systemAgentRefusal`), by the four fixed ids and never by the System tag:
 * on a real instance `main` and the dev-fake agents carry the tag, and the gateway
 * deletes the dev-fake ones.
 */

/** A roster row, tags and all: the page is handed the whole row and must not read the tag. */
type RosterRow = Parameters<typeof AgentDangerousActions>[0]["agent"] & { tags?: string[]; sandbox?: boolean };

function renderFor(agent: RosterRow) {
  render(<AgentDangerousActions agent={agent} onDelete={() => {}} />);
}

const makeMain = () => screen.queryByRole("button", { name: /make .* the main agent/i });
const deleteThis = () => screen.queryByRole("button", { name: "Delete this agent" });

describe("the Dangerous section's actions", () => {
  it("offers Delete to a normal agent, with no line about why not, and no Make main", () => {
    renderFor({ id: "ada", tags: ["Content"], sandbox: false, isDefault: false });
    expect(deleteThis()).toBeInTheDocument();
    expect(makeMain()).not.toBeInTheDocument();
    expect(screen.queryByText(/make main agent/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/system agent|sandboxed agent|This is the main agent/i)).not.toBeInTheDocument();
  });

  it.each([
    ["the passthrough agent", { id: "passthrough", tags: [] }],
    ["the coordinator", { id: "coordinator", tags: ["System", "Management"] }],
    ["the Flowdown compiler", { id: "flowdown-compiler", tags: ["System"] }],
    ["Engram, whose row carries no tags at all", { id: "engram" }],
  ])("does not offer Delete to %s, and says why", (_label, agent) => {
    renderFor({ ...agent, sandbox: false, isDefault: false });
    expect(deleteThis()).not.toBeInTheDocument();
    expect(makeMain()).not.toBeInTheDocument();
    expect(screen.getByText(/system agent.*cannot be deleted/i)).toBeInTheDocument();
  });

  it("offers a sandboxed agent Delete, with no line: it was only ever kept from being the main agent", () => {
    renderFor({ id: "support", tags: [], sandbox: true, isDefault: false });
    expect(deleteThis()).toBeInTheDocument();
    expect(makeMain()).not.toBeInTheDocument();
    expect(screen.queryByText(/sandboxed agent|main agent/i)).not.toBeInTheDocument();
  });

  it("does not offer Delete to the main agent, and says it is the main agent", () => {
    renderFor({ id: "main", tags: [], sandbox: false, isDefault: true });
    expect(deleteThis()).not.toBeInTheDocument();
    expect(makeMain()).not.toBeInTheDocument();
    expect(screen.getByText(/This is the main agent/)).toBeInTheDocument();
    // The line used to send the reader to another agent's Make main button.
    expect(screen.queryByText(/open that agent|Advanced, Dangerous/i)).not.toBeInTheDocument();
  });

  it("gives a System-tagged main agent the main agent's own line, not the system agent's", () => {
    renderFor({ id: "main", tags: ["System"], sandbox: false, isDefault: true });
    expect(deleteThis()).not.toBeInTheDocument();
    expect(screen.getByText(/This is the main agent/)).toBeInTheDocument();
    expect(screen.queryByText(/system agent/i)).not.toBeInTheDocument();
  });

  it("offers Delete to a System-tagged agent that is not one of the system agents", () => {
    renderFor({ id: "dev-fake-1", tags: ["System"], sandbox: false, isDefault: false });
    expect(deleteThis()).toBeInTheDocument();
    expect(screen.queryByText(/system agent/i)).not.toBeInTheDocument();
  });
});

describe("allowedDangerousActions", () => {
  it("says the main agent's line first, even for a system agent that is the main one", () => {
    expect(allowedDangerousActions({ id: "coordinator", isDefault: true })).toEqual({
      delete: false,
      note: expect.stringContaining("This is the main agent"),
    });
  });

  it("has no Make main answer at all", () => {
    expect(Object.keys(allowedDangerousActions({ id: "ada" })).sort()).toEqual(["delete", "note"]);
  });

  it("does not take an agent for a system agent because of its name", () => {
    // An id that merely contains "system" is not a system agent: the fixed ids decide.
    expect(allowedDangerousActions({ id: "system-notes" })).toEqual({ delete: true, note: null });
  });
});
