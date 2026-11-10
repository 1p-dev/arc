import { describe, expect, it } from "vitest";
import type { SessionTreeNode } from "../../sessions/session-subtree.js";
import { renderSubagentTreeView } from "./subagents-tree-view.js";

const node = (key: string, state: SessionTreeNode["state"], halted?: true): SessionTreeNode =>
  ({
    key,
    kind: "subagent",
    depth: 1,
    parentKey: "agent:main:main",
    state,
    ...(halted ? { halted } : {}),
  }) as SessionTreeNode;

describe("the tree as a manager reads it", () => {
  // Arc run 5 on mai: a worker the operator stopped read "timeout", and its
  // manager took it for one that had timed out. A stopped session reads as
  // stopped, the dashboard's word, beside "halted" when a manager's halt did it.
  it("shows a stopped session as stopped, whoever stopped it", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:main:main",
      self: { sessionKey: "agent:main:main", teamsLed: [] },
      below: {
        levels: 1,
        truncated: false,
        sessions: [
          node("agent:main:subagent:stopped-by-the-operator", "killed"),
          node("agent:main:subagent:halted-by-its-manager", "killed", true),
          node("agent:main:subagent:timed-out", "timeout"),
        ],
      },
    });
    expect(text).toContain("[subagent, stopped] agent:main:subagent:stopped-by-the-operator");
    expect(text).toContain("[subagent, stopped, halted] agent:main:subagent:halted-by-its-manager");
    expect(text).toContain("[subagent, timeout] agent:main:subagent:timed-out");
    expect(text).not.toContain("killed");
  });
});

describe("the tree with teams", () => {
  it("shows each session's role and team in its line, and the label to message it beside its title", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:main:subagent:lead",
      self: {
        sessionKey: "agent:main:subagent:lead",
        label: "arc1-ui-lead",
        role: "manager",
        team: "team-ui",
        parentTeam: "team-arc1",
        teamsLed: ["team-ui-api"],
      },
      below: {
        levels: 1,
        truncated: false,
        sessions: [
          { ...node("agent:main:subagent:w1", "running"), label: "arc1-ui-w1", role: "worker", team: "team-ui" },
          {
            ...node("agent:main:subagent:api", "idle"),
            label: "arc1-ui-api",
            title: "API work",
            role: "manager",
            team: "team-ui-api",
          },
        ],
      },
    });
    expect(text.split("\n")).toEqual([
      "you: arc1-ui-lead, manager of team-ui; parent team team-arc1; leads team-ui-api",
      "",
      "below (1 level):",
      "- arc1-ui-w1 [subagent, running, worker in team-ui] agent:main:subagent:w1",
      "- API work (arc1-ui-api) [subagent, idle, manager of team-ui-api] agent:main:subagent:api",
    ]);
  });

  it("says nothing about the caller when it is in no team, so a session outside arc reads what it did before", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:main:main",
      self: { sessionKey: "agent:main:main", teamsLed: [] },
      beside: { managerKey: null, sessions: [], truncated: false },
    });
    expect(text).toBe("beside: (none: nothing created this session, so it has no manager)");
  });
});
