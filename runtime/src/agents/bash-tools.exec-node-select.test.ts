// Which computer an unqualified `exec host=node` runs on. The rule this covers
// replaced a silent first-in-list pick: a command that runs on the wrong
// person's machine cannot be undone by a later message, so an ambiguous choice
// has to be an error that names the candidates.

import { describe, expect, it } from "vitest";
import { sidekickComputerName } from "../infra/sidekick-node-prompt.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { isSidekickShellNode, selectExecNode } from "./bash-tools.exec-node-select.js";

function node(overrides: Partial<NodeListNode> & { nodeId: string }): NodeListNode {
  return { connected: true, ...overrides };
}

const firstSidekick = node({
  nodeId: "sidekick-1",
  displayName: "Frank's PC",
  platform: "windows",
  commands: ["shell.run", "shell.close"],
  caps: ["vault.substitute"],
});
const secondSidekick = node({
  nodeId: "sidekick-2",
  displayName: "Frank's Mac",
  platform: "macos",
  commands: ["shell.run", "shell.close"],
});
const headless = node({ nodeId: "mac-host", displayName: "Studio", commands: ["system.run", "system.which"] });
const phone = node({ nodeId: "ios-1", displayName: "Phone", commands: ["camera.list"] });

describe("selectExecNode", () => {
  it("picks the only Sidekick computer when no node is named", () => {
    const selection = selectExecNode({ nodes: [firstSidekick, phone] });
    expect(selection).toEqual({ ok: true, node: firstSidekick });
  });

  it("prefers a Sidekick computer over a headless node host", () => {
    const selection = selectExecNode({ nodes: [headless, firstSidekick] });
    expect(selection.ok && selection.node.nodeId).toBe("sidekick-1");
  });

  it("refuses rather than choosing between two attached computers", () => {
    const selection = selectExecNode({ nodes: [firstSidekick, secondSidekick] });
    expect(selection.ok).toBe(false);
    if (selection.ok) {
      return;
    }
    expect(selection.message).toContain("Frank's PC (sidekick-1)");
    expect(selection.message).toContain("Frank's Mac (sidekick-2)");
    expect(selection.message).toContain("nothing was run");
  });

  it("refuses rather than choosing between two node hosts", () => {
    const other = node({ nodeId: "linux-host", commands: ["system.run"] });
    const selection = selectExecNode({ nodes: [headless, other] });
    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain("linux-host");
  });

  it("falls back to the only node host when no computer is attached", () => {
    expect(selectExecNode({ nodes: [headless, phone] })).toEqual({ ok: true, node: headless });
  });

  it("says so when no paired node can run commands at all", () => {
    const selection = selectExecNode({ nodes: [phone] });
    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain("no attached node can run commands");
  });

  it("keeps the desktop sentence word for word when no paired node is Linux", () => {
    const selection = selectExecNode({ nodes: [phone] });
    expect(!selection.ok && selection.message).toContain(
      "A computer must be connected and running Sidekick with Run commands ticked or in Full access, or be a node host that supports system.run.",
    );
  });

  it("names the sudo command, not a tick, when the only paired node is Linux", () => {
    const selection = selectExecNode({ nodes: [{ ...headless, commands: [], platform: "linux" }] });
    const message = !selection.ok ? selection.message : "";
    expect(message).toContain('"sudo sidekick access change"');
    expect(message).not.toContain("ticked");
  });

  it("names both ways when a Linux node is paired beside a desktop, and the tick alone for a desktop", () => {
    const linux = { ...headless, nodeId: "web-1", commands: [], platform: "linux" };
    const desktop = { ...phone, nodeId: "pc-1", platform: "win32" };
    const mixed = selectExecNode({ nodes: [linux, desktop] });
    expect(!mixed.ok && mixed.message).toContain("Run commands ticked or in Full access");
    expect(!mixed.ok && mixed.message).toContain("sudo sidekick access change");
    const alone = selectExecNode({ nodes: [desktop] });
    expect(!alone.ok && alone.message).toContain("Run commands ticked or in Full access");
    expect(!alone.ok && alone.message).not.toContain("sudo");
  });

  it("resolves a named node by id or display name", () => {
    expect(selectExecNode({ nodes: [firstSidekick, secondSidekick], query: "sidekick-2" }).ok).toBe(true);
    expect(selectExecNode({ nodes: [firstSidekick, secondSidekick], query: "frank's mac" }).ok).toBe(true);
  });

  it("names the known nodes when the query matches none", () => {
    const selection = selectExecNode({ nodes: [firstSidekick], query: "laptop" });
    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain("Frank's PC (sidekick-1)");
  });

  it("matches the numbered label shown by the Sidekick standing line, not the raw displayName behind it", () => {
    const first = node({
      nodeId: "sidekick-111111",
      displayName: "devbox",
      commands: ["shell.run", "shell.close"],
      caps: ["sidekick.mode:full-access"],
    });
    const second = node({
      nodeId: "sidekick-222222",
      displayName: "devbox",
      label: "devbox (2)",
      commands: ["shell.run", "shell.close"],
      caps: ["sidekick.mode:full-access"],
    });

    const shownSecond = sidekickComputerName(second);
    expect(shownSecond).toBe("devbox (2)");

    const byLabel = selectExecNode({ nodes: [first, second], query: shownSecond });
    expect(byLabel).toEqual({ ok: true, node: second });

    const byCaseFoldedLabel = selectExecNode({ nodes: [first, second], query: "DEVBOX (2)" });
    expect(byCaseFoldedLabel).toEqual({ ok: true, node: second });

    const byPlain = selectExecNode({ nodes: [first, second], query: "devbox" });
    expect(byPlain).toEqual({ ok: true, node: first });

    // A computer with a label must not be reachable under its raw displayName alone.
    const rawOnly = selectExecNode({ nodes: [second], query: "devbox" });
    expect(rawOnly.ok).toBe(false);
    expect(!rawOnly.ok && rawOnly.message).toContain("devbox (2) (sidekick-222222)");
  });

  it("matches a custom operator label and lists labels in Known nodes and ambiguity errors", () => {
    const renamed = node({
      nodeId: "sidekick-333333",
      displayName: "devbox",
      label: "Build Box",
      commands: ["shell.run", "shell.close"],
      caps: ["sidekick.mode:full-access"],
    });

    expect(selectExecNode({ nodes: [renamed], query: "Build Box" })).toEqual({ ok: true, node: renamed });
    expect(selectExecNode({ nodes: [renamed], query: "devbox" }).ok).toBe(false);

    const miss = selectExecNode({ nodes: [renamed], query: "missing" });
    expect(miss.ok).toBe(false);
    expect(!miss.ok && miss.message).toContain("Build Box (sidekick-333333) in Full access");
  });

  it("matches a sidekick record's name from the machines list, including normalized names with brackets", () => {
    const pc = node({
      nodeId: "sidekick-111111",
      displayName: "workstation1",
      commands: ["shell.run", "shell.close"],
      caps: ["sidekick.mode:full-access"],
    });
    const machines = [
      { name: "local", kind: "local" as const },
      { name: "workstation1-2", kind: "sidekick" as const, nodeId: "sidekick-111111" },
      { name: "runner-host", kind: "ssh" as const },
    ];

    expect(selectExecNode({ nodes: [pc], query: "workstation1-2", machines })).toEqual({ ok: true, node: pc });
    expect(selectExecNode({ nodes: [pc], query: "workstation1 (2)", machines })).toEqual({ ok: true, node: pc });
    expect(selectExecNode({ nodes: [pc], query: "workstation1", machines })).toEqual({ ok: true, node: pc });

    // Unknown query lists both the node name and its machines alias.
    const miss = selectExecNode({ nodes: [pc], query: "unknown-box", machines });
    expect(miss.ok).toBe(false);
    expect(!miss.ok && miss.message).toContain("workstation1 (sidekick-111111) [machine: workstation1-2]");

    // Naming an ssh or local machine explains plainly why host=node cannot reach it.
    const sshMiss = selectExecNode({ nodes: [pc], query: "runner-host", machines });
    expect(sshMiss.ok).toBe(false);
    expect(!sshMiss.ok && sshMiss.message).toContain("ssh machine");

    const localMiss = selectExecNode({ nodes: [pc], query: "local", machines });
    expect(localMiss.ok).toBe(false);
    expect(!localMiss.ok && localMiss.message).toContain("host=gateway");
  });

  it("explains how to re-point when a machines record points to an unpaired node after reinstall", () => {
    const reinstalled = node({
      nodeId: "sidekick-new-2",
      displayName: "workstation1",
      commands: ["shell.run", "shell.close"],
    });
    const machines = [{ name: "frank-pc", kind: "sidekick" as const, nodeId: "sidekick-old-1" }];
    const stale = selectExecNode({ nodes: [reinstalled], query: "frank-pc", machines });
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.message).toContain('machine "frank-pc" points to node sidekick-old-1');
    expect(!stale.ok && stale.message).toContain("machines update");
    expect(!stale.ok && stale.message).toContain("workstation1 (sidekick-new-2)");
  });

  it("refuses as ambiguous when a query matches a node directly and a same-named sidekick machine points to a different node", () => {
    const first = node({
      nodeId: "sidekick-111111",
      displayName: "frank-pc",
      commands: ["shell.run", "shell.close"],
    });
    const second = node({
      nodeId: "sidekick-222222",
      displayName: "workstation",
      commands: ["shell.run", "shell.close"],
    });

    // Different paired node: ambiguous, naming both nodes.
    const conflict = selectExecNode({
      nodes: [first, second],
      query: "frank-pc",
      machines: [{ name: "frank-pc", kind: "sidekick", nodeId: "sidekick-222222" }],
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.message).toContain("nothing was run");
      expect(conflict.message).toContain("frank-pc (sidekick-111111)");
      expect(conflict.message).toContain("workstation (sidekick-222222) [machine: frank-pc]");
    }

    // Different unpaired node: still refused as ambiguous, naming both.
    const unpairedConflict = selectExecNode({
      nodes: [first],
      query: "frank-pc",
      machines: [{ name: "frank-pc", kind: "sidekick", nodeId: "sidekick-gone-9" }],
    });
    expect(unpairedConflict.ok).toBe(false);
    if (!unpairedConflict.ok) {
      expect(unpairedConflict.message).toContain("nothing was run");
      expect(unpairedConflict.message).toContain("frank-pc (sidekick-111111)");
      expect(unpairedConflict.message).toContain('machine "frank-pc" (sidekick-gone-9, not paired)');
    }

    // Same node: both lists agree, so it resolves unambiguously.
    expect(
      selectExecNode({
        nodes: [first, second],
        query: "frank-pc",
        machines: [{ name: "frank-pc", kind: "sidekick", nodeId: "sidekick-111111" }],
      }),
    ).toEqual({ ok: true, node: first });
  });

  it("passes over a computer that has said it will not run a shell", () => {
    const observing = { ...secondSidekick, caps: ["sidekick.mode:observe"] };
    const working = { ...firstSidekick, caps: ["vault.substitute", "sidekick.mode:full-access"] };
    const selection = selectExecNode({ nodes: [observing, working] });
    expect(selection.ok && selection.node.nodeId).toBe("sidekick-1");
  });

  it("takes a Change things computer with Run commands ticked", () => {
    // A shell no longer means Full access: Change things admits it when the
    // person has ticked the box (operator ruling 2026-09-07).
    const ticked = { ...firstSidekick, caps: ["sidekick.mode:control", "sidekick.tool:shell"] };
    const unticked = { ...secondSidekick, caps: ["sidekick.mode:control", "sidekick.tool:screen"] };
    const selection = selectExecNode({ nodes: [unticked, ticked] });
    expect(selection.ok && selection.node.nodeId).toBe("sidekick-1");
  });

  it("names the modes when every attached computer is unusable", () => {
    const observing = { ...firstSidekick, caps: ["sidekick.mode:observe"] };
    const controlling = { ...secondSidekick, caps: ["sidekick.mode:control", "sidekick.tool:act"] };
    const selection = selectExecNode({ nodes: [observing, controlling] });
    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain("in Observe only");
    expect(!selection.ok && selection.message).toContain("in Change things");
  });

  it("still treats a computer that reports no mode as a candidate", () => {
    const selection = selectExecNode({ nodes: [firstSidekick, { ...secondSidekick, caps: ["sidekick.mode:off"] }] });
    expect(selection.ok && selection.node.nodeId).toBe("sidekick-1");
  });

  it("recognises a Sidekick node only by the command it declares", () => {
    expect(isSidekickShellNode(firstSidekick)).toBe(true);
    expect(isSidekickShellNode(headless)).toBe(false);
    expect(isSidekickShellNode(node({ nodeId: "x" }))).toBe(false);
    expect(isSidekickShellNode(undefined)).toBe(false);
  });
});

describe("the refusal when the computer has just gone", () => {
  // The standing prompt line is rebuilt per turn, so a chat that is mid-turn
  // still reads a computer as attached for a moment after its socket closes.
  // The refusal is the first place the truth can reach that turn, so it names
  // the computer and when it went instead of leaving the agent to go and ask.

  it("names the disconnected computer and when it went", () => {
    const gone = node({
      nodeId: "workstation1",
      displayName: "WORKSTATION1",
      connected: false,
      commands: [],
      disconnectedAtMs: Date.UTC(2026, 8, 7, 0, 31, 12),
    });
    const selection = selectExecNode({ nodes: [gone] });

    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain(
      "WORKSTATION1 is paired but disconnected since 2026-09-07T00:31Z",
    );
    expect(!selection.ok && selection.message).toContain("Ask the user to open Sidekick on it rather than retrying");
  });

  it("says a named computer is disconnected, by its own name or its machines name, not that it lacks a command", () => {
    const gone = node({
      nodeId: "workstation1",
      displayName: "WORKSTATION1",
      connected: false,
      commands: [],
      disconnectedAtMs: Date.UTC(2026, 8, 7, 0, 31, 12),
    });
    const machines = [{ name: "build-pc", kind: "sidekick" as const, nodeId: "workstation1" }];
    for (const query of ["WORKSTATION1", "build-pc"]) {
      const selection = selectExecNode({ nodes: [gone, firstSidekick], query, machines });
      expect(selection.ok, query).toBe(false);
      const message = !selection.ok ? selection.message : "";
      expect(message).toContain("WORKSTATION1 is paired but disconnected since 2026-09-07T00:31Z, so nothing was run");
      expect(message).toContain("try once more in a minute");
      expect(message).not.toContain("system.run");
    }
  });

  it("still returns a named computer that is connected, or that is away and lists a command to run", () => {
    expect(selectExecNode({ nodes: [phone], query: "Phone" })).toEqual({ ok: true, node: phone });
    const away = { ...headless, connected: false };
    expect(selectExecNode({ nodes: [away], query: "Studio" })).toEqual({ ok: true, node: away });
  });

  it("adds nothing when every paired computer is connected", () => {
    const selection = selectExecNode({ nodes: [phone] });
    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).not.toContain("paired but disconnected");
  });

  it("uses the shown label for a disconnected numbered computer", () => {
    const gone = node({
      nodeId: "sidekick-222222",
      displayName: "devbox",
      label: "devbox (2)",
      connected: false,
      commands: [],
      disconnectedAtMs: Date.UTC(2026, 8, 7, 0, 31, 12),
    });
    const selection = selectExecNode({ nodes: [gone] });

    expect(selection.ok).toBe(false);
    expect(!selection.ok && selection.message).toContain("devbox (2) (sidekick-222222)");
    expect(!selection.ok && selection.message).toContain(
      "devbox (2) is paired but disconnected since 2026-09-07T00:31Z",
    );
  });

  it("still says a pairing is needed when there is no paired computer at all", () => {
    const selection = selectExecNode({ nodes: [] });
    expect(!selection.ok && selection.message).toBe(
      "exec host=node requires a paired node (none available). This requires a companion app or node host.",
    );
  });
});
