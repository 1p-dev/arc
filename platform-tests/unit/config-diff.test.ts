import { afterEach, describe, expect, it } from "vitest";

import {
  diffConfig,
  diffPersistedConfig,
  summariseConfigDiff,
  unpersistedAgentIds,
  withoutGeneratedConfigMeta,
} from "../../runtime/src/agents/tools/config-diff.js";
import { stripAgentsListForDisk } from "../../runtime/src/config/agent-files.js";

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

// #146: on files-only hosts the persisted 1p.json carries no agents.list
// (entries live in per-agent files), but the writer holds a composed config with
// the roster materialised. Diffing the composed config against the on-disk file
// reported a phantom `+agents.list` (~30KB) on every write and computed the
// size-drop alert on non-persisted bytes. The writer now diffs the disk
// projection (stripAgentsListForDisk) on both sides.
describe("#146 files-only agents.list is not a phantom diff", () => {
  const prev = process.env.PLAYER_ONE_AGENT_FILES;
  afterEach(() => {
    if (prev === undefined) delete process.env.PLAYER_ONE_AGENT_FILES;
    else process.env.PLAYER_ONE_AGENT_FILES = prev;
  });

  it("does not report agents.list as added when files-only strips it from disk", () => {
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    // `before` = the persisted disk file: a prior files-only write already
    // stripped agents.list, so its `agents` object carries only non-list keys.
    // `after` = the composed in-memory config the writer holds, WITH the roster
    // materialised back into agents.list.
    // `agents.defaults` stands for the non-list keys: it is a real key of
    // AgentsConfig, which `defaultAgentId` (a derived value, never persisted
    // under agents) is not, so the fixture is now a config the writer produces.
    const agentDefaults = { model: "anthropic/claude-sonnet-4" };
    const before = { channels: { whatsapp: { enabled: false } }, agents: { defaults: agentDefaults } };
    const after = {
      channels: { whatsapp: { enabled: true } },
      agents: {
        defaults: agentDefaults,
        list: [{ id: "main", agentDir: "main", prompt: "x".repeat(40000) }],
      },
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
    process.env.PLAYER_ONE_AGENT_FILES = "0"; // legacy array mode: list IS persisted
    const before = { agents: { list: [] } };
    const after = { agents: { list: [{ id: "main" }] } };
    const d = diffConfig(stripAgentsListForDisk(before), stripAgentsListForDisk(after));
    expect(d.changes.some((c) => c.path.startsWith("agents"))).toBe(true);
  });
});

describe("file-backed agent result diffs", () => {
  const root = { agents: { defaultAgentId: "main" }, gateway: { port: 18789 } };
  const composed = (name: string, emoji = "🧭") => ({
    ...root,
    agents: {
      ...root.agents,
      list: [{ id: "main", name, identity: { emoji } }],
    },
  });

  it("reports an agent-only write with an exact id-keyed path", () => {
    const result = diffPersistedConfig({
      beforeRoot: root,
      beforeComposed: composed("Main"),
      afterRoot: root,
      afterComposed: composed("Updated Main"),
    });

    expect(result.configDiff.changeCount).toBe(0);
    expect(result.agentDiff.changes).toContainEqual({
      path: "agents.list.main.name",
      kind: "changed",
      before: "Main",
      after: "Updated Main",
    });
    expect(result.diff.changes).toContainEqual({
      path: "agents.list.main.name",
      kind: "changed",
      before: "Main",
      after: "Updated Main",
    });
    expect(summariseConfigDiff(result.diff)).not.toBe("no changes");
  });

  it("combines root and agent changes without reporting the whole roster", () => {
    const result = diffPersistedConfig({
      beforeRoot: root,
      beforeComposed: composed("Main"),
      afterRoot: { ...root, gateway: { port: 18790 } },
      afterComposed: {
        ...composed("Updated Main"),
        gateway: { port: 18790 },
      },
    });
    const paths = result.diff.changes.map((change) => change.path);

    expect(paths).toEqual(["agents.list.main.name", "gateway.port"]);
    expect(paths).not.toContain("agents.list");
  });

  it("ignores roster order while retaining per-agent changes", () => {
    const main = { id: "main", name: "Main" };
    const worker = { id: "worker", name: "Worker" };
    const result = diffPersistedConfig({
      beforeRoot: root,
      beforeComposed: { ...root, agents: { ...root.agents, list: [main, worker] } },
      afterRoot: root,
      afterComposed: { ...root, agents: { ...root.agents, list: [worker, main] } },
    });

    expect(result.diff.changeCount).toBe(0);
    expect(result.agentDiff.changeCount).toBe(0);
  });

  it("keeps exact id paths when the first agent is added or last agent removed", () => {
    const empty = { agents: { defaultAgentId: "main", list: [] as unknown[] } };
    const populated = {
      agents: { defaultAgentId: "main", list: [{ id: "worker", name: "Worker" }] },
    };
    const added = diffPersistedConfig({
      beforeRoot: { agents: { defaultAgentId: "main" } },
      beforeComposed: empty,
      afterRoot: { agents: { defaultAgentId: "main" } },
      afterComposed: populated,
    });
    const removed = diffPersistedConfig({
      beforeRoot: { agents: { defaultAgentId: "main" } },
      beforeComposed: populated,
      afterRoot: { agents: { defaultAgentId: "main" } },
      afterComposed: empty,
    });

    expect(added.diff.changes[0]?.path).toBe("agents.list.worker");
    expect(removed.diff.changes[0]?.path).toBe("agents.list.worker");
  });

  it("detects a best-effort agent mirror that did not persist", () => {
    expect(unpersistedAgentIds({
      beforeComposed: composed("Main"),
      expectedComposed: composed("Updated Main"),
      actualComposed: composed("Main"),
    })).toEqual(["main"]);
  });

  it("accepts a verified agent read-back", () => {
    expect(unpersistedAgentIds({
      beforeComposed: composed("Main"),
      expectedComposed: composed("Updated Main"),
      actualComposed: composed("Updated Main"),
    })).toEqual([]);
  });

  it("ignores only gateway-generated write metadata during persistence checks", () => {
    const expected = { gateway: { port: 18790 }, meta: { custom: "keep" } };
    const actual = {
      gateway: { port: 18790 },
      meta: {
        custom: "keep",
        lastTouchedAt: "2026-08-13T08:00:00.000Z",
        lastTouchedVersion: "0.3.143",
      },
    };

    expect(diffConfig(
      withoutGeneratedConfigMeta(expected),
      withoutGeneratedConfigMeta(actual),
    ).changeCount).toBe(0);
  });

  it("keeps the physical root shrink signal separate from large agent files", () => {
    const largeRoot = { note: "x".repeat(2000) };
    const tinyRoot = { note: "x" };
    const roster = {
      agents: { list: [{ id: "main", prompt: "y".repeat(6000) }] },
    };
    const result = diffPersistedConfig({
      beforeRoot: largeRoot,
      beforeComposed: { ...largeRoot, ...roster },
      afterRoot: tinyRoot,
      afterComposed: { ...tinyRoot, ...roster },
    });

    expect(result.configDiff.suspiciousShrink).toBe(true);
    expect(result.diff.suspiciousShrink).toBe(false);
  });
});
