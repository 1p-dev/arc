import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { createProject, DEFAULT_PROJECT_ID, linkEntity, setProjectLink } from "../../projects/store.js";
import { joinEveryProject } from "../agent-harness/projects.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agent-harness/store.js";
import { harnessProjectChangeRefusal } from "./index.js";

/**
 * Security review of lane H, H1: a harness agent's membership of a project,
 * which the seeded two get in every project with `use`, is not the right to
 * change it. Read from the stored harness row and project links, as the
 * context-connections and Fold sources services ask it.
 */

let stateDir = "";
let saved: string | undefined;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-project-change-"));
  saved = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  closePlayerOneDb();
});

afterEach(() => {
  closePlayerOneDb();
  if (saved === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = saved;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("what being in a project lets a harness agent change", () => {
  it("is nothing through the use link the seeded agents join every project with", async () => {
    const testing = createProject({ name: "Testing" });
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    joinEveryProject("claude");
    for (const projectId of [DEFAULT_PROJECT_ID, testing.id]) {
      expect(harnessProjectChangeRefusal("claude", projectId)).toMatch(/manage link/);
    }
  });

  it("is a project it holds a manage link to, and only that one", async () => {
    const testing = createProject({ name: "Testing" });
    await setAgentHarness(defaultAgentHarnessRow("claude", "claude"));
    joinEveryProject("claude");
    setProjectLink({ projectId: testing.id, entityType: "agent", entityId: "claude", access: "manage" });
    expect(harnessProjectChangeRefusal("claude", testing.id)).toBeUndefined();
    expect(harnessProjectChangeRefusal("claude", DEFAULT_PROJECT_ID)).toMatch(/manage link/);
  });

  it("asks nothing more of an ordinary agent, whose service's membership rule applies as before", () => {
    const testing = createProject({ name: "Testing" });
    linkEntity("agent", "general", testing.id);
    expect(harnessProjectChangeRefusal("general", testing.id)).toBeUndefined();
  });

  it("refuses when whether the agent runs on a harness cannot be read", () => {
    const refusal = harnessProjectChangeRefusal("claude", DEFAULT_PROJECT_ID, {
      isHarnessAgent: () => {
        throw new Error("1p.db is locked");
      },
      linkAccess: () => "manage",
    });
    expect(refusal).toMatch(/could not be read/);
  });
});
