import { describe, expect, it } from "vitest";
import { fallbackHeadline, rowHeadline } from "@/components/org-popup/org-headline";
import { fullMapPath } from "@/components/org-popup/org-links";
import { flattenOpen, initiallyOpen } from "@/components/org-popup/org-tree";
import { buildTree, needsOf, nameOf, recentFromTree, searchSnapshot, stateOf, totalsLine } from "@/components/org-popup/org-model";
import { ADA, ARCM, MAI, SESSIONS, UIM, session, snapshot, waiting } from "./org-popup-fixtures";

describe("the org pop-up's model", () => {
  it("never shows a machine key as a name", () => {
    expect(nameOf({ title: null, label: "agent:main:chat:x" })).toBe("Unnamed chat");
    expect(nameOf({ title: "Ada", label: "agent:x" })).toBe("Ada");
  });

  it("reads a session's state: running, failed, waiting on its latest entry, else idle", () => {
    expect(stateOf(session("a", { state: "running" }))).toBe("running");
    expect(stateOf(session("a", { state: "running", halted: true }))).toBe("idle");
    expect(stateOf(session("a", { state: "timeout" }))).toBe("failed");
    const entry = { id: 1, at: 1, kind: "status", status: "blocked", taskId: null, note: "x" };
    expect(stateOf(session("a", { state: "done", latestEntry: entry }))).toBe("waiting");
  });

  it("nests the tree by parent and rolls up the worst state below a row", () => {
    const [root] = buildTree(SESSIONS);
    expect(root.key).toBe(MAI);
    expect(root.children.map((child) => child.key)).toEqual([ARCM]);
    expect(root.below).toBe(3);
    expect(root.worstBelow).toBe("failed");
    expect(root.children[0].children[0].key).toBe(UIM);
  });

  it("draws a loop once and still gives every session a row", () => {
    const loop = [session("a", { parentKey: "b" }), session("b", { parentKey: "a" })];
    const keys = (nodes: ReturnType<typeof buildTree>): string[] => nodes.flatMap((n) => [n.key, ...keys(n.children)]);
    expect(keys(buildTree(loop)).sort()).toEqual(["a", "b"]);
  });

  it("a session whose parent is not in the read is a root", () => {
    expect(buildTree([session("x", { parentKey: "gone" })]).map((n) => n.key)).toEqual(["x"]);
  });

  it("keeps only options of 1 to 5 labels of at most 40 characters, and a recommendation or default that is one of them", () => {
    const [need] = needsOf(
      snapshot({
        waiting: [waiting({ options: ["A", "A", "x".repeat(41), "", "B", "C", "D", "E", "F"], recommendation: "Z", default: "B", defaultBy: "2026-11-24T00:00:00Z" })],
      }),
    );
    expect(need.options).toEqual(["A", "B", "C", "D", "E"]);
    expect(need.recommendation).toBeNull();
    expect(need.defaultOption).toBe("B");
    expect(need.defaultBy).toBe(Date.parse("2026-11-24T00:00:00Z"));
  });

  it("treats an entry with no options, or no headline, as the older shape", () => {
    const [need] = needsOf(snapshot({ waiting: [waiting({ options: undefined, headline: undefined, note: "Need a decision on the order. More detail." })] }));
    expect(need.options).toEqual([]);
    expect(need.headline).toBe("Need a decision on the order.");
  });

  it("marks major and emergency as hard to undo, and routine and notable as not", () => {
    const hard = (urgency: "routine" | "notable" | "major" | "emergency") => needsOf(snapshot({ waiting: [waiting({ urgency })] }))[0].hard;
    expect([hard("routine"), hard("notable"), hard("major"), hard("emergency")]).toEqual([false, false, true, true]);
  });

  it("lists what waits oldest first, with a stable id per task", () => {
    const needs = needsOf(snapshot({ waiting: [waiting({ id: 2, taskId: "T-2", since: 20 }), waiting({ id: 1, taskId: "T-1", since: 10 })] }));
    expect(needs.map((n) => n.id)).toEqual([`${ARCM}|T-1`, `${ARCM}|T-2`]);
  });

  it("makes the recent list from the tree, newest first, and counts states", () => {
    const sessions = [
      session("old", { lastActiveAt: "2026-11-23T10:00:00Z" }),
      session("new", { lastActiveAt: "2026-11-23T20:00:00Z", state: "running", role: "manager", divisionName: "Arc UI" }),
    ];
    const recent = recentFromTree(sessions, 4);
    expect(recent.map((r) => r.key)).toEqual(["new", "old"]);
    expect(recent[0].sub).toBe("Manager · Arc UI");
    expect(totalsLine(SESSIONS)).toBe("2 running · 1 failed");
  });

  it("searches names, roles, divisions and lines, every word, in any order", () => {
    // Mai's own line mentions the UI manager, so both match; the name alone is not the only place a word is found.
    expect(searchSnapshot(snapshot(), "ui manager").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "UI  MANAGER").agents.map((n) => n.key)).toEqual([MAI, UIM]);
    expect(searchSnapshot(snapshot(), "directing ada").agents.map((n) => n.key)).toEqual([UIM]);
    expect(searchSnapshot(snapshot(), "failed lint").agents.map((n) => n.key)).toEqual([ADA]);
    expect(searchSnapshot(snapshot(), "merge #178").needs).toHaveLength(1);
    expect(searchSnapshot(snapshot(), "zzzz")).toEqual({ agents: [], needs: [] });
  });

  it("falls back to the first sentence of a note, cut at 60 characters on a word", () => {
    expect(rowHeadline("  Own   headline ", "ignored")).toBe("Own headline");
    expect(fallbackHeadline("First line.\nSecond")).toBe("First line.");
    const long = fallbackHeadline("word ".repeat(30)) ?? "";
    expect(Array.from(long).length).toBeLessThanOrEqual(60);
    expect(long.endsWith("…")).toBe(true);
    expect(fallbackHeadline("   \n  ")).toBeNull();
  });

  it("opens the roots, the chain above the open chat and the open chat's own team, and no more", () => {
    const tree = buildTree([...SESSIONS, session("agent:coder:subagent:hawk", { parentKey: ARCM, depth: 2 })]);
    const open = initiallyOpen(tree, UIM);
    expect([...open].sort()).toEqual([ARCM, MAI, UIM].sort());
    expect(flattenOpen(tree, open).map((row) => row.node.key)).toEqual([MAI, ARCM, UIM, ADA, "agent:coder:subagent:hawk"]);
    expect(flattenOpen(tree, new Set()).map((row) => row.node.key)).toEqual([MAI]);
  });

  it("sends Full map to the arc-live page on this chat's arc, with the key encoded", () => {
    expect(fullMapPath("agent:main:chat:a b&c")).toBe("/apps/arc/arc-live?chat=agent%3Amain%3Achat%3Aa%20b%26c#org");
  });
});
