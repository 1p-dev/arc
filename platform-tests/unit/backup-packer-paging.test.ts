// Every backup packer pages and counts what it lists.
//
// `listPage` and `count` are what the paged pickers and `backup.export.counts`
// read; `list("all")` is what an export of "all" packs. If the three drift, a
// picker shows items an export leaves out, or a "select all" count that is not
// what gets exported. So, on one fixture seeded through the same stores the
// round-trip tests use, each registered packer must: have both methods, serve
// every id of its full list exactly once across the pages, and report the
// same number as total and as count, with and without an eligible set.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
  sqlParams,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  clearBackupSkillRootOverridesForTests,
  configureSkillRoots,
  configureSystemSkillRoots,
  getPacker,
  hasPacker,
} from "../../runtime/src/backup/pack.js";
import { SELECTION_KEY_BY_TYPE, type EntityType } from "../../runtime/src/backup/manifest.js";
import { configureScheduledTaskAdapter } from "../../runtime/src/backup/scheduled-task-adapter.js";
import { importChats } from "../../runtime/src/chat-catalog/store.js";
import { createContactList } from "../../runtime/src/flowdown/runtime/contacts.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";

let directory = "";
const savedEnv = {
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  WORKSPACE_BASE_PATH: process.env.WORKSPACE_BASE_PATH,
};

/** The fewest ids each seeded type must list, so no agreement below holds over an empty list by accident. */
const SEEDED_AT_LEAST: Partial<Record<EntityType, number>> = {
  agent: 3,
  skill: 3,
  systemNote: 2,
  workspace: 3,
  job: 3,
  flow: 2,
  scheduledTask: 3,
  contactList: 2,
  chat: 3,
};

const FLOW_MD = (title: string) => `# Flow: ${title}\n\n> Seeded for paging.\n\n## Trigger\nWhen asked.\n\n## Steps\n\n### Do it\nDo the thing.\n`;

beforeEach(() => {
  directory = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "backup-packer-paging-"));
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = nodePath.join(directory, "1p.json");
  process.env.WORKSPACE_BASE_PATH = nodePath.join(directory, "workspaces");
  setOrchestrationDbPathForTests(nodePath.join(directory, "data", "orchestration.db"));
  setPlayerOneDbPathForTests(nodePath.join(directory, "1p.db"));

  // Agents: mixed case and a shared name, so the order needs its id tie-break.
  nodeFs.writeFileSync(
    process.env.PLAYER_ONE_CONFIG_PATH,
    JSON.stringify({
      agents: {
        list: [
          { id: "main", name: "Main" },
          { id: "research", name: "research" },
          { id: "research-2", name: "Research" },
        ],
      },
    }),
  );

  // Shared skills and system notes on disk.
  const customSkills = nodePath.join(directory, "custom-skills");
  for (const name of ["zeta-skill", "Alpha-skill", "beta-skill"]) {
    nodeFs.mkdirSync(nodePath.join(customSkills, name), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(customSkills, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  }
  configureSkillRoots([customSkills]);
  const systemSkills = nodePath.join(directory, "system-skills");
  for (const name of ["web-search", "calendar"]) {
    nodeFs.mkdirSync(nodePath.join(systemSkills, name), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(systemSkills, name, "NOTES.md"), "A refinement.\n");
  }
  configureSystemSkillRoots([systemSkills]);

  // Workspaces and jobs: rows in the orchestration database. One Workspace
  // holds two flows on disk.
  const db = getOrchestrationDb();
  const now = new Date().toISOString();
  const flowWorkspace = nodePath.join(directory, "ws-flows");
  for (const [id, name, localPath] of [
    ["ws-b", "Beta desk", nodePath.join(directory, "ws-b")],
    ["ws-a", "alpha desk", flowWorkspace],
    ["ws-c", "Alpha Desk", nodePath.join(directory, "ws-c")],
  ]) {
    nodeFs.mkdirSync(localPath, { recursive: true });
    db.prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(...sqlParams(id, id, name, null, localPath, now, now));
  }
  for (const flow of ["morning-brief", "urgent-triage"]) {
    nodeFs.mkdirSync(nodePath.join(flowWorkspace, "flows", flow), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowWorkspace, "flows", flow, "FLOW.md"), FLOW_MD(flow));
  }
  for (const [id, title] of [
    ["job-1", "Weekly report"],
    ["job-2", "weekly report"],
    ["job-3", "Проект"],
  ]) {
    db.prepare(
      `INSERT INTO jobs (id, title, description, createdAt, updatedAt, workspaces)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(...sqlParams(id, title, "desc", now, now, "[]"));
  }

  // Scheduled tasks come from the host's adapter.
  configureScheduledTaskAdapter({
    list: async () => [
      { id: "task-1", name: "nightly" },
      { id: "task-2", name: "Hourly" },
      { id: "task-3" },
    ],
    getJob: () => undefined,
    restorePortable: async (job) => job,
    remove: async () => ({ removed: false }),
  });

  createContactList({ name: "Customers" });
  createContactList({ name: "suppliers" });

  // Chats: three portable ones and one belonging to a system agent, which the
  // chat packer never lists, so it must not be counted or paged either.
  const stamps = { createdAt: now, updatedAt: now };
  importChats([
    { sessionKey: "agent:main:web:one", sessionId: "s-1", agentId: "main", title: "Planning", ...stamps },
    { sessionKey: "agent:main:web:two", sessionId: "s-2", agentId: "main", title: "planning", ...stamps },
    { sessionKey: "agent:research:web:three", sessionId: "s-3", agentId: "research", firstText: "Hello there", ...stamps },
    { sessionKey: "agent:passthrough:web:four", sessionId: "s-4", agentId: "passthrough", title: "System", ...stamps },
  ]);
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  clearBackupSkillRootOverridesForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  nodeFs.rmSync(directory, { recursive: true, force: true });
});

const PACKED_TYPES = (Object.keys(SELECTION_KEY_BY_TYPE) as EntityType[]).filter((type) => hasPacker(type));

describe("every registered packer pages and counts its own list", () => {
  it("covers the thirteen packers, the instance singleton's included; the legacy Projects type has none", () => {
    expect(PACKED_TYPES).toHaveLength(13);
    expect(hasPacker("projects")).toBe(false);
  });

  it.each(PACKED_TYPES)("%s: listPage and count agree with list(\"all\")", async (type) => {
    const packer = getPacker(type);
    expect(typeof packer.listPage).toBe("function");
    expect(typeof packer.count).toBe("function");
    const context = { projectIds: [DEFAULT_PROJECT_ID] };

    const listed = await packer.list("all", context);
    const listedIds = new Set(listed.map((item) => item.id));
    expect(listedIds.size).toBeGreaterThanOrEqual(SEEDED_AT_LEAST[type] ?? 0);

    // Walk every page two at a time.
    const served: string[] = [];
    const totals: number[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const page = await packer.listPage({ limit: 2, cursor }, context);
      served.push(...page.items.map((item) => item.id));
      totals.push(page.total);
      if (!page.nextCursor) {
        break;
      }
      cursor = page.nextCursor;
    }
    expect(served.toSorted()).toEqual([...listedIds].toSorted());
    expect(new Set(served).size).toBe(served.length);
    expect(new Set(totals)).toEqual(new Set([listedIds.size]));
    expect(await packer.count(context)).toBe(listedIds.size);

    // Within an eligible set: one listed id and one that does not exist.
    const [first] = [...listedIds].toSorted();
    const eligible = new Set(first ? [first, "not-a-real-id"] : ["not-a-real-id"]);
    const scoped = await packer.listPage({ eligible }, context);
    expect(scoped.items.map((item) => item.id)).toEqual(first ? [first] : []);
    expect(scoped.total).toBe(first ? 1 : 0);
    expect(await packer.count({ ...context, eligible })).toBe(scoped.total);
  });

  it("orders the SQL-backed Workspaces by lowercased name, then id", async () => {
    const page = await getPacker("workspace").listPage({});
    expect(page.items.map((item) => item.id)).toEqual(["ws-a", "ws-c", "ws-b"]);
  });

  it("searches job titles case-insensitively beyond ASCII", async () => {
    const page = await getPacker("job").listPage({ query: "проект" });
    expect(page.items.map((item) => item.id)).toEqual(["job-3"]);
  });
});
