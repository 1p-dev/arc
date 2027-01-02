/**
 * The one removal of everything stored about an agent attempts every place
 * whatever the others did, and says by name which it could not clear. Before
 * it, a place was removed only when every step ahead of it worked, the
 * teardown looked for the preload list in a file that was not there, and
 * nothing removed the owner, the title or the usage count: what a delete left
 * is what the next agent of that id was given.
 *
 * `removeAgentRecord` is driven directly here, on a real 1p.db, a real
 * in-memory orchestration store and a real plugin-state.json. Each caller's
 * own test drives it through that caller: platform-tests/unit/agent-delete.test.ts
 * (the teardown), gateway/server-methods/agents.delete-workspace-row.test.ts
 * (the RPC) and commands/agents.delete.transaction.test.ts (the CLI).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workspaces = vi.hoisted(() => ({ forgetAgentWorkspaces: vi.fn() }));
const projects = vi.hoisted(() => ({ failLinks: false }));

// The agents here have no workspace row, and the real removal of one reaches
// for Fold and the sync state; what is under test is that it is called, and
// what the others do when it throws.
// The Vault's own forgetting is tested where it lives (`vault/service.harness-recipient.test.ts`); here, that the
// removal asks it for the agent, as a harness recipient (security review of arc/ha-int, L15).
const vault = vi.hoisted(() => ({ forgetHarnessRecipient: vi.fn(async (_id: string) => 0) }));
vi.mock("../../vault/runtime.js", () => ({ getVaultService: async () => vault }));

vi.mock("../../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  forgetAgentWorkspaces: workspaces.forgetAgentWorkspaces,
}));

vi.mock("../../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../projects/store.js")>();
  return {
    ...actual,
    deleteLinksForEntity: (...args: Parameters<typeof actual.deleteLinksForEntity>) => {
      if (projects.failLinks) {
        throw new Error("injected link removal failure");
      }
      return actual.deleteLinksForEntity(...args);
    },
  };
});

import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { getTeam } from "../../teams/read.js";
import { createTeam } from "../../teams/write.js";
import { readAgentProfileRow } from "../agent-profiles/store.js";
import { harnessAgentHomes } from "../harnesses/agent-homes.js";
import { loadAgentTitleCache } from "../registry/title.js";
import { readAgentPool } from "../routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "../routing/store.js";
import { loadAgentOwnershipCache } from "../sandbox/ownership.js";
import { loadToolConfigCache } from "../tools/registry/agent-tool-config.js";
import { PLUGIN_STATE_BASENAME } from "./plugin-state-file.js";
import { describeRemovalFailures, removeAgentRecord, type RemovalReport, STORED_PLACES } from "./remove.js";
import { pluginStateSectionsNaming, seedStoredRecord, storedRecordLeftovers } from "./stored-record.test-helpers.js";

const IN_THE_ORCHESTRATION_STORE = [
  "workspace_rows",
  "applied_updates",
  "tags",
  "contact_card",
  "legacy_context_defaults",
];
const ALL_FIVE_SECTIONS = ["toolConfig", "ownerAgent", "agentTitle", "preloadSkills", "agentUsage"];

let stateDir = "";
let savedStateDir: string | undefined;

function failed(report: RemovalReport): string[] {
  return report.steps.filter((step) => !step.ok).map((step) => step.place);
}

beforeEach(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-record-remove-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  vi.spyOn(console, "log").mockImplementation(() => {});
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  loadToolConfigCache();
  loadAgentOwnershipCache();
  loadAgentTitleCache();
  workspaces.forgetAgentWorkspaces.mockReset();
  projects.failLinks = false;
  await seedStoredRecord("scout");
  await seedStoredRecord("nova");
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one removal of everything stored about an agent", () => {
  it("leaves no place naming the agent, and every place of another agent as it was", async () => {
    // THE CONTROL: every place the seed writes really names both agents.
    const seeded = storedRecordLeftovers("scout");
    expect(seeded).toEqual(expect.arrayContaining(ALL_FIVE_SECTIONS.map((key) => `plugin_state.${key}`)));
    expect(seeded).toEqual(
      expect.arrayContaining([
        "profile_row",
        "harness_row",
        "own_mcp_servers",
        // A harness keeps a home per agent only when its behaviour names one. Since Gemini CLI's removal no built-in
        // harness does, so the seed has none to write and this place is checked only when one exists
        // (agent-homes.test.ts covers the removal itself with an explicit folder).
        ...(harnessAgentHomes("scout").length > 0 ? ["harness_homes"] : []),
        "tags",
        "applied_updates",
        "project_links",
      ]),
    );
    expect(seeded).toEqual(
      expect.arrayContaining(["contact_card", "exec_approvals", "team_memberships", "account_pool"]),
    );
    const novaBefore = storedRecordLeftovers("nova");

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(report.steps.map((step) => step.place)).toEqual([...STORED_PLACES]);
    expect(failed(report)).toEqual([]);
    expect(describeRemovalFailures(report)).toBeUndefined();
    expect(workspaces.forgetAgentWorkspaces.mock.calls).toEqual([["scout"]]);
    expect(vault.forgetHarnessRecipient).toHaveBeenCalledWith("scout");
    expect(storedRecordLeftovers("scout")).toEqual([]);
    expect(storedRecordLeftovers("nova")).toEqual(novaBefore);
  });

  it("takes the agent out of its teams, and leaves the other members as they were", async () => {
    const made = await createTeam(
      { name: "Legal", members: [{ agentId: "lead", role: "manager" }, { agentId: "kit" }] },
      {
        now: () => "2026-11-11T12:00:00.000Z",
        agents: () => ({ isRegistered: () => true, jailStatus: () => "not_jailed", profile: () => "worker" }),
        newId: () => "team-legal",
      },
    );
    expect(made.ok).toBe(true);
    const roster = () => {
      const answer = getTeam({ id: "team-legal" });
      return answer.ok ? answer.team.members.map(({ agentId, role }) => ({ agentId, role })) : [];
    };
    // THE CONTROL: the team holds both, a manager and a worker.
    expect(roster()).toEqual([
      { agentId: "lead", role: "manager" },
      { agentId: "kit", role: "worker" },
    ]);

    const report = await removeAgentRecord("lead", { store: getOrchestrationDb });

    expect(report.steps.find((step) => step.place === "team_memberships")).toEqual({
      place: "team_memberships",
      ok: true,
      note: "removed from 1 team",
    });
    expect(roster()).toEqual([{ agentId: "kit", role: "worker" }]);
    // Another agent's teams are as they were.
    expect(storedRecordLeftovers("nova")).toContain("team_memberships");
  });

  it("clears the account pool set for the agent, and no other agent's", async () => {
    expect(readAgentPool("scout")).toBe("studio");

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(report.steps.find((step) => step.place === "account_pool")).toEqual({
      place: "account_pool",
      ok: true,
      note: "removed",
    });
    expect(readAgentPool("scout")).toBeUndefined();
    expect(readAgentPool("nova")).toBe("studio");
  });

  it("says by name that the account pool could not be cleared, and still takes the rest", async () => {
    openRoutingStoreHandle()!.db.exec("DROP TABLE agent_pools");

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(failed(report)).toEqual(["account_pool"]);
    expect(describeRemovalFailures(report)).toMatch(/^account_pool \(.*no such table/);
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
  });

  it("takes the five plugin-state sections in one write of the file", async () => {
    const rename = vi.spyOn(fs, "renameSync");

    await removeAgentRecord("scout", { store: getOrchestrationDb });

    const writes = rename.mock.calls.filter(([, to]) => String(to).endsWith(PLUGIN_STATE_BASENAME));
    expect(writes).toHaveLength(1);
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
    expect(pluginStateSectionsNaming("nova")).toEqual(ALL_FIVE_SECTIONS);
  });

  it("takes an entry this build cannot parse, and writes the other agents' back as it found them", async () => {
    const file = path.join(stateDir, PLUGIN_STATE_BASENAME);
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.toolConfig.scout = { group: "a-group-a-later-build-knows", deny: ["exec"] };
    state.toolConfig.atlas = { group: "a-group-a-later-build-knows", deny: ["exec"], extra: true };
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);

    await removeAgentRecord("scout", { store: getOrchestrationDb });

    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(after.toolConfig.scout).toBeUndefined();
    expect(after.toolConfig.atlas).toEqual({ group: "a-group-a-later-build-knows", deny: ["exec"], extra: true });
  });

  it("still removes what is in 1p.db and in the files when the orchestration store is missing", async () => {
    const report = await removeAgentRecord("scout", { store: null });

    expect(failed(report)).toEqual(IN_THE_ORCHESTRATION_STORE);
    expect(describeRemovalFailures(report)).toMatch(/^workspace_rows \(the orchestration store is unavailable\); /);
    // Nothing was reached for in the store that is missing.
    expect(workspaces.forgetAgentWorkspaces).not.toHaveBeenCalled();
    expect(readAgentProfileRow("scout")).toBeUndefined();
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
    expect(storedRecordLeftovers("scout")).toEqual(["tags", "applied_updates", "contact_card"]);
    expect(readAgentProfileRow("nova")?.profile).toBe("worker");
  });

  it("catches an opener that throws: the caller passes the opener, not its result", async () => {
    // The agents.delete RPC, an import's removal and the CLI have no store of
    // their own. Opening it in the argument threw before the removal began.
    const open = vi.fn((): DatabaseSync => {
      throw new Error("injected open failure");
    });

    const report = await removeAgentRecord("scout", { store: open });

    expect(open).toHaveBeenCalledTimes(1);
    expect(failed(report)).toEqual(IN_THE_ORCHESTRATION_STORE);
    expect(describeRemovalFailures(report)).toMatch(/injected open failure/);
    expect(readAgentProfileRow("scout")).toBeUndefined();
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
  });

  it("goes on to every other place when the first one throws", async () => {
    workspaces.forgetAgentWorkspaces.mockImplementation(() => {
      throw new Error("injected workspace removal failure");
    });

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(report.steps.find((step) => step.place === "workspace_rows")).toEqual({
      place: "workspace_rows",
      ok: false,
      note: "injected workspace removal failure",
    });
    expect(failed(report)).toEqual(["workspace_rows"]);
    expect(storedRecordLeftovers("scout")).toEqual([]);
  });

  it("does not keep the plugin-state entries when the profile row cannot be removed", async () => {
    // Left behind, the override gives a new agent of the id its predecessor's
    // tool group and denied tools at the next boot.
    getPlayerOneDb().exec("DROP TABLE agent_profiles");

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(failed(report)).toEqual(["profile_row"]);
    expect(describeRemovalFailures(report)).toMatch(/no such table/);
    expect(pluginStateSectionsNaming("scout")).toEqual([]);
  });

  it("does not keep the profile row when plugin-state.json cannot be parsed, and does not write over that file", async () => {
    const broken = '{"toolConfig":{"scout":{"group":"worker"';
    fs.writeFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), broken);

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(failed(report)).toEqual(["plugin_state"]);
    expect(describeRemovalFailures(report)).toMatch(/cannot be parsed/);
    expect(readAgentProfileRow("scout")).toBeUndefined();
    expect(fs.readFileSync(path.join(stateDir, PLUGIN_STATE_BASENAME), "utf8")).toBe(broken);
  });

  it("holds the legacy context cleanup back when the project links were not removed, and nothing else", async () => {
    projects.failLinks = true;

    const report = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(failed(report)).toEqual(["project_links", "legacy_context_defaults"]);
    expect(report.steps.find((step) => step.place === "legacy_context_defaults")?.note).toMatch(/not attempted/);
    expect(storedRecordLeftovers("scout")).toEqual(["project_links"]);
  });

  it("is safe to repeat: a second removal finds nothing and fails nothing", async () => {
    await removeAgentRecord("scout", { store: getOrchestrationDb });
    const rename = vi.spyOn(fs, "renameSync");

    const again = await removeAgentRecord("scout", { store: getOrchestrationDb });

    expect(failed(again)).toEqual([]);
    expect(again.steps.find((step) => step.place === "plugin_state")?.note).toBe("no entry");
    expect(rename).not.toHaveBeenCalled();
  });
});
