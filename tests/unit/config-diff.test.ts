import { afterEach, describe, expect, it } from "vitest";

import { diffConfig, summariseConfigDiff } from "../../plugin/src/tools/config-diff.js";
import { stripAgentsListForDisk } from "../../plugin/src/config-write.js";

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

// #146: on files-only hosts the persisted openclaw.json carries no agents.list
// (entries live in per-agent files), but the writer holds a composed config with
// the roster materialised. Diffing the composed config against the on-disk file
// reported a phantom `+agents.list` (~30KB) on every write and computed the
// size-drop alert on non-persisted bytes. The writer now diffs the disk
// projection (stripAgentsListForDisk) on both sides.
describe("#146 files-only agents.list is not a phantom diff", () => {
  const prev = process.env.OPENCLAW_AGENT_FILES;
  afterEach(() => {
    if (prev === undefined) delete process.env.OPENCLAW_AGENT_FILES;
    else process.env.OPENCLAW_AGENT_FILES = prev;
  });

  it("does not report agents.list as added when files-only strips it from disk", () => {
    process.env.OPENCLAW_AGENT_FILES = "only";
    // `before` = the persisted disk file: a prior files-only write already
    // stripped agents.list, so its `agents` object carries only non-list keys.
    // `after` = the composed in-memory config the writer holds, WITH the roster
    // materialised back into agents.list.
    const before = { channels: { whatsapp: { enabled: false } }, agents: { defaultAgentId: "main" } };
    const after = {
      channels: { whatsapp: { enabled: true } },
      agents: { defaultAgentId: "main", list: [{ id: "main", agentDir: "main", prompt: "x".repeat(40000) }] },
    };
    const d = diffConfig(stripAgentsListForDisk(before), stripAgentsListForDisk(after));
    const paths = d.changes.map((c) => c.path);
    expect(paths).toContain("channels.whatsapp.enabled");
    expect(paths.some((p) => p.startsWith("agents"))).toBe(false);
    // byte accounting reflects the persisted (stripped) doc, not the 40KB roster
    expect(d.bytesAfter).toBeLessThan(2000);
    expect(d.bytesDelta).toBeLessThan(2000);
    expect(d.suspiciousShrink).toBe(false);
  });

  it("still reports a real agents.list change when NOT files-only (strip is a no-op)", () => {
    process.env.OPENCLAW_AGENT_FILES = "0"; // legacy array mode: list IS persisted
    const before = { agents: { list: [] as unknown[] } };
    const after = { agents: { list: [{ id: "main" }] } };
    const d = diffConfig(stripAgentsListForDisk(before), stripAgentsListForDisk(after));
    expect(d.changes.some((c) => c.path.startsWith("agents"))).toBe(true);
  });
});
