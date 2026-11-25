import { describe, expect, it } from "vitest";

import { idsOf, mergeLeaving, shapeOf } from "./live-tree";
import type { OrgChartNode } from "./types";

const node = (id: string, children?: OrgChartNode[]): OrgChartNode => ({ id, label: id, children });
const ids = (nodes: readonly OrgChartNode[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children ?? [])]);

describe("the tree a chart draws while a change leaves", () => {
  it("is the new tree when nothing has gone", () => {
    const before = [node("a", [node("b"), node("c")])];
    const after = [node("a", [node("c"), node("b"), node("d")])];
    const { tree, leaving } = mergeLeaving(before, after);
    expect(ids(tree)).toEqual(["a", "c", "b", "d"]);
    expect(leaving.size).toBe(0);
  });

  it("keeps a node that is gone where it stood, so it can fade out", () => {
    const before = [node("a", [node("b"), node("c"), node("d")])];
    const after = [node("a", [node("b"), node("d")])];
    const { tree, leaving } = mergeLeaving(before, after);
    expect(ids(tree)).toEqual(["a", "b", "c", "d"]);
    expect([...leaving]).toEqual(["c"]);
  });

  it("keeps a whole branch that is gone, and says every node of it is leaving", () => {
    const before = [node("a", [node("b", [node("b1"), node("b2")]), node("c")])];
    const after = [node("a", [node("c")])];
    const { tree, leaving } = mergeLeaving(before, after);
    expect(ids(tree)).toEqual(["a", "b", "b1", "b2", "c"]);
    expect([...leaving].sort()).toEqual(["b", "b1", "b2"]);
  });

  it("puts a gone node at the end of a row that is now shorter than its place", () => {
    const { tree } = mergeLeaving([node("a", [node("x"), node("y"), node("z")])], [node("a", [node("x")])]);
    expect(ids(tree)).toEqual(["a", "x", "y", "z"]);
  });

  it("draws a node that only moved to another parent once, where the new tree has it, and does not call it leaving", () => {
    const before = [node("a", [node("m"), node("n")]), node("b")];
    const after = [node("a", [node("n")]), node("b", [node("m")])];
    const { tree, leaving } = mergeLeaving(before, after);
    expect(ids(tree).filter((id) => id === "m")).toHaveLength(1);
    expect(ids(tree)).toEqual(["a", "n", "b", "m"]);
    expect(leaving.size).toBe(0);
  });

  it("brings a top-row node that is gone, and gives a branch with new children their place", () => {
    const { tree, leaving } = mergeLeaving([node("old"), node("kept")], [node("kept", [node("new")])]);
    expect(ids(tree)).toEqual(["old", "kept", "new"]);
    expect([...leaving]).toEqual(["old"]);
  });
});

describe("the shape of a tree", () => {
  it("is its ids, in order, and where each sits: a rename is the same shape, a reorder or a move is not", () => {
    const base = [node("a", [node("b"), node("c")])];
    expect(shapeOf([{ ...base[0], label: "renamed", children: [node("b"), node("c")] }])).toBe(shapeOf(base));
    expect(shapeOf([node("a", [node("c"), node("b")])])).not.toBe(shapeOf(base));
    expect(shapeOf([node("a", [node("b", [node("c")])])])).not.toBe(shapeOf(base));
    expect(shapeOf([])).toBe("");
  });

  it("holds every id once, at any depth", () => {
    expect([...idsOf([node("a", [node("b", [node("c")])]), node("d")])]).toEqual(["a", "b", "c", "d"]);
  });
});
