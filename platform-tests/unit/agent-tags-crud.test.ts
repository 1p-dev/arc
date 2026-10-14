/**
 * Agent tags: the tab layout of the agents page, and the System marker the
 * project policy is derived from.
 *
 * `agent-tags-system.test.ts` pins the System half (reserved marker, required
 * agents, project sync). This file pins the rest of the store: what `listTags`
 * counts and hides, how tag_order positions are assigned, and the
 * canonicalisation that decides whether two tags typed differently are the
 * same tab.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { getAgentTags, getAllAgentTags, getSystemTaggedAgentIds, listTags, reorderTags, repairRequiredSystemAgentTags, setAgentTags } from "../../runtime/src/agents/tags/store.js";
import { setSystemAgentIds } from "player-one/plugin-sdk/projects";

let directory = "";

const TIMESTAMP = "2026-08-29T10:00:00.000Z";

/** listTags only counts an agent that owns a workspace row, so give it one. */
function giveWorkspace(agentId: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, localPath, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`ws-${agentId}`, agentId, agentId, `/srv/${agentId}`, agentId, TIMESTAMP, TIMESTAMP);
}

/**
 * A fresh store seeds the default tab layout (Management 0, Workers 1,
 * System 2), so every position assertion here names the tags it cares about
 * and reads them out of that baseline rather than expecting an empty table.
 */
const SEEDED_POSITIONS = { Management: 0, Workers: 1, System: 2 };

function positions(): Record<string, number> {
  const rows = getDb().prepare("SELECT tag, position FROM tag_order").all() as Array<{
    tag: string;
    position: number;
  }>;
  return Object.fromEntries(rows.map((row) => [row.tag, row.position]));
}

function positionsOf(...tags: string[]): Record<string, number> {
  const all = positions();
  return Object.fromEntries(tags.filter((tag) => tag in all).map((tag) => [tag, all[tag]!]));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-agent-tags-"));
  setDbPathForTests(join(directory, "orchestration.db"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("setAgentTags", () => {
  it("replaces the whole set rather than adding to it", () => {
    giveWorkspace("scout");
    setAgentTags("scout", ["Workers", "Research"]);
    setAgentTags("scout", ["Research"]);

    expect(getAgentTags("scout")).toEqual(["Research"]);
  });

  it("returns the canonical tags it stored", () => {
    expect(setAgentTags("scout", ["  Workers  ", "Research"])).toEqual(["Workers", "Research"]);
    expect(getAgentTags("scout")).toEqual(["Research", "Workers"]);
  });

  it("folds tags that differ only by case onto one tab, keeping the last spelling", () => {
    // Last wins, because the canonical map is keyed on the lower-cased tag and
    // a later entry overwrites an earlier one. Pinned as it behaves: the tab a
    // second agent creates renames the tab rather than being renamed by it.
    expect(setAgentTags("scout", ["Research", "research", "RESEARCH"])).toEqual(["RESEARCH"]);
    expect(getAgentTags("scout")).toEqual(["RESEARCH"]);
  });

  it("drops blank tags", () => {
    expect(setAgentTags("scout", ["Research", "   ", ""])).toEqual(["Research"]);
  });

  it("clears every tag when handed an empty list", () => {
    setAgentTags("scout", ["Research"]);

    expect(setAgentTags("scout", [])).toEqual([]);
    expect(getAgentTags("scout")).toEqual([]);
  });

  it("assigns a position to each newly seen tag, after the existing highest", () => {
    expect(positions()).toEqual(SEEDED_POSITIONS);

    setAgentTags("scout", ["Alpha", "Beta"]);
    setAgentTags("ranger", ["Beta", "Gamma"]);

    // Gamma lands at 6, not 5: the counter advances for every tag in the call,
    // including the ones whose INSERT OR IGNORE is ignored because they already
    // have a position. Gaps in the sequence are therefore normal, and nothing
    // downstream reads the numbers as consecutive.
    expect(positionsOf("Alpha", "Beta", "Gamma")).toEqual({ Alpha: 3, Beta: 4, Gamma: 6 });
  });

  it("does not move a tag that already has a position", () => {
    setAgentTags("scout", ["Alpha", "Beta"]);
    reorderTags(["Beta", "Alpha"]);

    setAgentTags("ranger", ["Alpha", "Beta"]);

    expect(positionsOf("Alpha", "Beta")).toEqual({ Beta: 0, Alpha: 1 });
  });
});

describe("getAgentTags and getAllAgentTags", () => {
  it("returns one agent's tags in tag order", () => {
    setAgentTags("scout", ["Zulu", "Alpha"]);

    expect(getAgentTags("scout")).toEqual(["Alpha", "Zulu"]);
  });

  it("returns an empty list for an agent with no tags", () => {
    getDb();

    expect(getAgentTags("nobody")).toEqual([]);
  });

  it("bulk-fetches every tagged agent, grouped", () => {
    setAgentTags("scout", ["Workers", "Research"]);
    setAgentTags("ranger", ["Workers"]);

    const all = getAllAgentTags();
    expect(all.get("scout")).toEqual(["Research", "Workers"]);
    expect(all.get("ranger")).toEqual(["Workers"]);
    expect(all.has("nobody")).toBe(false);
  });

  it("includes the seeded System agents, which have no workspace of their own", () => {
    getDb();

    expect(getAllAgentTags().get("coordinator")).toContain("System");
  });
});

describe("listTags", () => {
  it("counts only agents that still have a workspace row", () => {
    giveWorkspace("scout");
    setAgentTags("scout", ["Research"]);
    // No workspace: a deleted agent's tag rows must not keep a tab alive.
    setAgentTags("ghost", ["Research", "Ghosts"]);

    expect(listTags()).toEqual([{ tag: "Research", position: 3, agentCount: 1 }]);
  });

  it("returns nothing when no tagged agent has a workspace", () => {
    getDb();

    expect(listTags()).toEqual([]);
  });

  it("counts every workspace-backed agent carrying the tag", () => {
    giveWorkspace("scout");
    giveWorkspace("ranger");
    setAgentTags("scout", ["Research"]);
    setAgentTags("ranger", ["Research"]);

    expect(listTags()).toEqual([{ tag: "Research", position: 3, agentCount: 2 }]);
  });

  it("orders by position, then by tag name", () => {
    giveWorkspace("scout");
    setAgentTags("scout", ["Beta", "Alpha", "Gamma"]);
    reorderTags(["Gamma", "Alpha", "Beta"]);

    expect(listTags().map((row) => row.tag)).toEqual(["Gamma", "Alpha", "Beta"]);
  });

  it("sends a tag with no recorded position to the end, sorted by name", () => {
    giveWorkspace("scout");
    setAgentTags("scout", ["Placed"]);
    getDb().prepare("DELETE FROM tag_order").run();
    getDb().prepare("INSERT INTO tag_order (tag, position) VALUES ('Placed', 0)").run();
    setAgentTags("scout", ["Placed", "Unplaced"]);
    getDb().prepare("DELETE FROM tag_order WHERE tag = 'Unplaced'").run();

    const rows = listTags();
    expect(rows.map((row) => row.tag)).toEqual(["Placed", "Unplaced"]);
    expect(rows[1]).toEqual({ tag: "Unplaced", position: 999999, agentCount: 1 });
  });
});

describe("reorderTags", () => {
  it("writes the given order as positions from zero", () => {
    setAgentTags("scout", ["Alpha", "Beta", "Gamma"]);

    reorderTags(["Gamma", "Beta", "Alpha"]);

    expect(positionsOf("Alpha", "Beta", "Gamma")).toEqual({ Gamma: 0, Beta: 1, Alpha: 2 });
  });

  it("creates a position for a tag that has none yet", () => {
    getDb();

    reorderTags(["Brand New"]);

    expect(positionsOf("Brand New")).toEqual({ "Brand New": 0 });
  });

  it("leaves the tags it was not given alone", () => {
    setAgentTags("scout", ["Alpha", "Beta"]);
    expect(positionsOf("Alpha", "Beta")).toEqual({ Alpha: 3, Beta: 4 });

    reorderTags(["Beta"]);

    expect(positionsOf("Alpha", "Beta")).toEqual({ Beta: 0, Alpha: 3 });
  });
});

describe("the System tag as project-policy input", () => {
  it("lists the System-tagged agents, sorted and deduplicated by agent", () => {
    getDb();

    expect(getSystemTaggedAgentIds()).toEqual([
      "coordinator",
      "engram",
      "flowdown-compiler",
      "passthrough",
    ]);
  });

  it("matches the tag case-insensitively", () => {
    giveWorkspace("scout");
    getDb().prepare("INSERT INTO agent_tags (agentId, tag) VALUES ('scout', 'system')").run();

    expect(getSystemTaggedAgentIds()).toContain("scout");
  });

  it("restores a System tag an operator removed by hand, and reports the result", () => {
    getDb().prepare("DELETE FROM agent_tags WHERE tag = 'System'").run();
    expect(getSystemTaggedAgentIds()).toEqual([]);

    expect(repairRequiredSystemAgentTags()).toEqual([
      "coordinator",
      "engram",
      "flowdown-compiler",
      "passthrough",
    ]);
  });
});
