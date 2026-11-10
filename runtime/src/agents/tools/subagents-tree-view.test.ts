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
