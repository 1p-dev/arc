import { describe, expect, it } from "vitest";

import { diffConfig, summariseConfigDiff } from "../../plugin/src/tools/config-diff.js";

// #73: the config writer reports back what changed (the diff alert) on every
// write, including a size-drop signal that flags likely data loss.

describe("diffConfig", () => {
  it("reports added / removed / changed leaf paths", () => {
    const before = { a: { x: 1, y: 2 }, gone: true };
    const after = { a: { x: 1, y: 3 }, added: "new" };
    const d = diffConfig(before, after);
    const byPath = Object.fromEntries(d.changes.map((c) => [c.path, c.kind]));
    expect(byPath["a.y"]).toBe("changed");
    expect(byPath["added"]).toBe("added");
    expect(byPath["gone"]).toBe("removed");
    expect(d.changeCount).toBe(3);
  });

  it("treats arrays as whole-value leaves", () => {
    const d = diffConfig({ list: [1, 2] }, { list: [1, 2, 3] });
    expect(d.changes).toHaveLength(1);
    expect(d.changes[0]).toMatchObject({ path: "list", kind: "changed" });
  });

  it("flags a suspicious shrink (>50% size drop on a non-trivial file)", () => {
    const big = { agents: { list: Array.from({ length: 50 }, (_, i) => ({ id: `a${i}`, name: `Agent ${i}` })) } };
    const tiny = { agents: { list: [] } };
    const d = diffConfig(big, tiny);
    expect(d.suspiciousShrink).toBe(true);
    expect(d.bytesDelta).toBeLessThan(0);
    expect(summariseConfigDiff(d)).toMatch(/possible data loss/);
  });

  it("does not flag a normal small edit as a shrink", () => {
    const before = { gateway: { port: 18789, bind: "lan" }, note: "x".repeat(600) };
    const after = { gateway: { port: 18790, bind: "lan" }, note: "x".repeat(600) };
    const d = diffConfig(before, after);
    expect(d.suspiciousShrink).toBe(false);
    expect(d.changeCount).toBe(1);
  });

  it("caps the change list but keeps a true total count", () => {
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (let i = 0; i < 150; i++) after[`k${i}`] = i;
    const d = diffConfig(before, after);
    expect(d.changeCount).toBe(150);
    expect(d.changes.length).toBeLessThanOrEqual(100);
    expect(d.truncated).toBe(true);
  });

  it("summarises no-op writes", () => {
    const d = diffConfig({ a: 1 }, { a: 1 });
    expect(d.changeCount).toBe(0);
    expect(summariseConfigDiff(d)).toBe("no changes");
  });
});
