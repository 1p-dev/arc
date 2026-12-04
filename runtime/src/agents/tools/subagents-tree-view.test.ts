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
      self: { sessionKey: "agent:main:main", divisionsLed: [] },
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

describe("the tree with divisions", () => {
  it("shows each session's role and division in its line, and the label to message it beside its title", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:main:subagent:lead",
      self: {
        sessionKey: "agent:main:subagent:lead",
        label: "arc1-ui-lead",
        role: "manager",
        division: "team-arc",
        divisionsLed: ["team-ui"],
      },
      below: {
        levels: 1,
        truncated: false,
        sessions: [
          { ...node("agent:main:subagent:w1", "running"), label: "arc1-ui-w1", role: "worker", division: "team-ui" },
          {
            ...node("agent:main:subagent:forms", "idle"),
            label: "arc1-forms-lead",
            title: "Forms",
            role: "manager",
            division: "team-ui",
            divisionsLed: ["team-forms"],
          },
        ],
      },
    });
    // A manager that founded a division is in its own and leads one below: the line names both.
    expect(text.split("\n")).toEqual([
      "you: arc1-ui-lead, manager in team-arc, leads team-ui",
      "",
      "below (1 level):",
      "- arc1-ui-w1 [subagent, running, worker in team-ui] agent:main:subagent:w1",
      "- Forms (arc1-forms-lead) [subagent, idle, manager in team-ui, leads team-forms] agent:main:subagent:forms",
    ]);
  });

  it("names the division a worker's division sits in, and the main chat by the division it leads alone", () => {
    const view = (self: Parameters<typeof renderSubagentTreeView>[0]["self"]) =>
      renderSubagentTreeView({ status: "ok", action: "list", sessionKey: self.sessionKey, self });
    expect(
      view({
        sessionKey: "w",
        label: "arc1-ui-w1",
        role: "worker",
        division: "team-ui",
        parentDivision: "team-arc",
        divisionsLed: [],
      }),
    ).toBe("you: arc1-ui-w1, worker in team-ui; parent division team-arc");
    expect(view({ sessionKey: "agent:main:main", divisionsLed: ["team-arc"] })).toBe(
      "you: agent:main:main, leads team-arc",
    );
  });

  it("says nothing about a caller in no division, so a session outside an arc reads what it did before", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:main:main",
      self: { sessionKey: "agent:main:main", divisionsLed: [] },
      beside: { managerKey: null, sessions: [], truncated: false },
    });
    expect(text).toBe("beside: (none: nothing created this session, so it has no manager)");
  });

  it("renders paused: disk on a held session row (T-1202)", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:ops-manager:subagent:a2a-lead",
      self: { sessionKey: "agent:ops-manager:subagent:a2a-lead", divisionsLed: [] },
      below: {
        levels: 1,
        truncated: false,
        sessions: [
          {
            ...node("agent:daedalus:subagent:a2a-roller", "paused"),
            title: "Roll 42 roller",
            pauseReason: "disk",
          },
        ],
      },
    });
    expect(text).toContain("Roll 42 roller [subagent, paused: disk] agent:daedalus:subagent:a2a-roller");
  });

  it("shows waiting queue count, oldest age, and origins on a below session only when non-empty", () => {
    const text = renderSubagentTreeView({
      status: "ok",
      action: "list",
      sessionKey: "agent:ops-manager:subagent:lead",
      self: { sessionKey: "agent:ops-manager:subagent:lead", divisionsLed: ["ops"] },
      below: {
        levels: 1,
        truncated: false,
        sessions: [
          {
            ...node("agent:daedalus:subagent:roller", "running"),
            label: "ops-roller",
            queue: {
              count: 2,
              waitingCount: 2,
              oldestAgeMs: 9_000_000,
              oldestAge: "2 h 30 min",
              oldestSentAt: "2026-12-02T10:34:11.520Z",
              origins: { none: 2 },
            },
          },
          { ...node("agent:daedalus:subagent:idle", "idle"), label: "ops-idle" },
        ],
      },
    });
    expect(text).toContain(
      "- ops-roller [subagent, running] agent:daedalus:subagent:roller · 2 queued (oldest 2 h 30 min, origins: none=2)",
    );
    expect(text).toContain("- ops-idle [subagent, idle] agent:daedalus:subagent:idle");
    expect(text).not.toContain("ops-idle [subagent, idle] agent:daedalus:subagent:idle ·");
  });
});
