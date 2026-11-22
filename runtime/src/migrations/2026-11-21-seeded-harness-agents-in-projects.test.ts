import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  createProject,
  deleteProjectLink,
  DEFAULT_PROJECT_ID,
  getProjectLink,
  linkEntity,
  projectMembershipSet,
} from "../projects/store.js";
import { SEEDED_HARNESS_AGENTS_IN_PROJECTS_ID, migration } from "./2026-11-21-seeded-harness-agents-in-projects.js";
import { PLAYER_ONE_MIGRATIONS, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

/**
 * The one-time step that puts the seeded harness agents an instance already
 * has in every project it already has (Frank, 21 Nov 2026: they join every
 * project the way General does), driven through the common runner as boot
 * drives it: as ordinary members with `use` access, only the seeded two, and
 * once, so a project that removes one keeps it out. That the membership is
 * plain is pinned where it is used: the Vault (`mcp-server/harness-session/vault-tool.membership.test.ts`)
 * and a project's connections and Fold sources (`agents/harness-permissions/projects.test.ts`).
 */

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
let stateDir = "";
let savedStateDir: string | undefined;
let lines: string[] = [];
const log: PlayerOneMigrationLogger = { info: (line) => lines.push(line), warn: (line) => lines.push(`warn: ${line}`) };
const context = { db: undefined as never, log };

function boot() {
  return runPlayerOneMigrations({ migrations: [migration], log }).results;
}

/** The seeded agents as an instance on the build before this one had them: in the Default Project alone. */
async function seededBeforeThisBuild(): Promise<void> {
  for (const agentId of ["claude", "codex"] as const) {
    await setAgentHarness(defaultAgentHarnessRow(agentId, agentId));
    linkEntity("agent", agentId, DEFAULT_PROJECT_ID);
  }
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "seeded-harness-projects-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the seeded harness agents join every project, once", () => {
  it("is registered with the common runner, which every install runs at boot", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(SEEDED_HARNESS_AGENTS_IN_PROJECTS_ID);
  });

  it("puts claude and codex in every project as ordinary members with use access, and no other agent", async () => {
    // Made before this build, when a new project did not start with them.
    const testing = createProject({ name: "Testing" });
    const other = createProject({ name: "Other" });
    await seededBeforeThisBuild();
    // A harness agent somebody made stays where they put it.
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    linkEntity("agent", "robin", DEFAULT_PROJECT_ID);
    expect(migration.verify(context)).toBe(false);

    expect(boot()).toEqual([expect.objectContaining({ outcome: "ran", verified: true })]);

    for (const projectId of [DEFAULT_PROJECT_ID, testing.id, other.id]) {
      for (const agentId of ["claude", "codex"]) {
        expect(getProjectLink(projectId, "agent", agentId)?.access, `${agentId} in ${projectId}`).toBe("use");
      }
      if (projectId !== DEFAULT_PROJECT_ID) {
        expect(projectMembershipSet(projectId, "agent").has("robin")).toBe(false);
      }
    }
    expect(lines).toContainEqual(expect.stringContaining("evt=seeded_harness_agents_in_projects claude=2 codex=2"));
  });

  it("leaves an ordinary agent that holds a seeded id where it is", () => {
    const testing = createProject({ name: "Testing" });
    // Somebody's own codex, made before harness agents: no harness row.
    linkEntity("agent", "codex", DEFAULT_PROJECT_ID);

    expect(boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
    expect(projectMembershipSet(testing.id, "agent").has("codex")).toBe(false);
  });

  it("runs once: a project that removes one afterwards keeps it out", async () => {
    const testing = createProject({ name: "Testing" });
    await seededBeforeThisBuild();
    boot();
    expect(deleteProjectLink(testing.id, "agent", "claude")).toBe(true);

    expect(boot()).toEqual([expect.objectContaining({ outcome: "already-marked" })]);
    expect(projectMembershipSet(testing.id, "agent").has("claude")).toBe(false);
  });

  it("is marked at once where they are not seeded yet: they join every project as they are first seeded", () => {
    createProject({ name: "Testing" });
    expect(boot()).toEqual([expect.objectContaining({ outcome: "adopted" })]);
  });
});
