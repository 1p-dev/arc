/**
 * Wiring pin for #650: a project change clears the moved chat's loaded skills
 * on the REAL session store.
 *
 * The `session-project-change` suite beside this one doubles `SessionStore`,
 * so it can only ever prove that `changeSessionProjects` calls the clear -- it
 * cannot see what the store does with the write. That is exactly the gap the
 * clobber guard lived in. Here the projects store, the session index and the
 * session store all run real; only `appendSystemEntry` (the transcript write,
 * the outermost boundary) is doubled.
 *
 * The clear case fails against the unfixed code; the control cases pass with
 * the fix reverted and are here to prove the guard still does its own job.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "project-change-notice" })),
}));

vi.mock("../../runtime/src/gateway/system-entry.js", () => ({
  appendSystemEntry: mocks.appendSystemEntry,
  // The moved-chat notice goes through the warmed sibling; same spy.
  appendSystemEntryWarm: mocks.appendSystemEntry,
}));

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, getSessionProjectId } from "player-one/plugin-sdk/projects";
import { resolveStorePath, SessionStore } from "../../runtime/src/config/sessions.js";
import type { SessionEntry } from "../../runtime/src/config/sessions/types.js";
import { changeSessionProject } from "../../runtime/src/sessions/session-project-change.js";
import { getLoadedSkills } from "../../runtime/src/sessions/session-skill-state.js";

let directory: string;
let previousStateDir: string | undefined;

function storePath(agentId: string): string {
  return resolveStorePath(undefined, { agentId });
}

async function seed(agentId: string, sessionKey: string, extra: Record<string, unknown>) {
  await SessionStore.upsert(storePath(agentId), sessionKey, {
    sessionId: `sid-${sessionKey}`,
    updatedAt: Date.now(),
    ...extra,
  } as unknown as SessionEntry);
}

function read(agentId: string, sessionKey: string): Record<string, unknown> | undefined {
  return SessionStore.get(storePath(agentId), sessionKey) as Record<string, unknown> | undefined;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "session-project-change-wiring-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  mocks.appendSystemEntry.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  closeOrchestrationDb();
  setPlayerOneDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("changeSessionProject against the real session store (#650)", () => {
  it("leaves the moved chat with no loaded skills and no skills snapshot", async () => {
    const project = createProject({ name: "Destination" });
    const sessionKey = "agent:main:aa:wiring-clear";
    await seed("main", sessionKey, {
      loadedSkills: ["task-skill", "other-skill"],
      skillsSnapshot: { prompt: "old project" },
      loadedTools: ["oc_cron"],
    });
    // Control that the fixture is the one the code will read: the store the
    // canonical resolver names for this agent holds what we just wrote.
    expect(resolve(storePath("main"))).toBe(
      resolve(join(directory, "agents", "main", "sessions", "sessions.json")),
    );
    expect(getLoadedSkills("main", sessionKey)).toEqual(["task-skill", "other-skill"]);

    const change = await changeSessionProject(sessionKey, project.id);

    expect(getSessionProjectId(sessionKey)).toBe(project.id);
    expect(change?.clearedSkillState).toEqual({
      changed: true,
      loadedSkills: ["task-skill", "other-skill"],
      hadSkillsSnapshot: true,
    });
    // The model is told the skills were cleared; the store must agree.
    expect(mocks.appendSystemEntry).toHaveBeenCalledTimes(1);
    expect(getLoadedSkills("main", sessionKey)).toEqual([]);
    const entry = read("main", sessionKey);
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("loadedSkills");
    expect(entry).not.toHaveProperty("skillsSnapshot");
    // The clear is skills-only: loaded TOOLS and the rest of the row survive.
    expect(entry?.loadedTools).toEqual(["oc_cron"]);
    expect(entry?.sessionId).toBe(`sid-${sessionKey}`);
  });

  it("stays cleared when a run that started before the move persists its snapshot", async () => {
    const project = createProject({ name: "In-flight destination" });
    const sessionKey = "agent:main:aa:wiring-inflight";
    await seed("main", sessionKey, {
      loadedSkills: ["task-skill"],
      skillsSnapshot: { prompt: "old project" },
      loadedTools: ["oc_cron"],
    });
    // A lifecycle writer captures the row at run start, project moves under it,
    // then the run ends and persists the working copy it has been carrying.
    const runStartSnapshot = read("main", sessionKey) as unknown as SessionEntry;

    await changeSessionProject(sessionKey, project.id);
    expect(getLoadedSkills("main", sessionKey)).toEqual([]);

    await SessionStore.upsert(storePath("main"), sessionKey, {
      ...runStartSnapshot,
      updatedAt: Date.now(),
    });

    expect(getLoadedSkills("main", sessionKey)).toEqual([]);
    const entry = read("main", sessionKey);
    // Loaded TOOLS are untouched by a project change, so the snapshot's copy of
    // them is still the live truth and must survive this same write.
    expect(entry?.loadedTools).toEqual(["oc_cron"]);
    // Still pinned as it IS, and it is still right that it is. `skillsSnapshot`
    // is NOT a field the live row owns: the reply lifecycle legitimately
    // originates and refreshes it, so the guard cannot hold the live value (a
    // refresh would stop persisting) nor the live absence (a first build would
    // stop persisting) -- both directions were tried. The stale run-start copy
    // therefore comes back through the plain spread, exactly as below.
    //
    // What changed is the reader, not this write. #657 fixed the other half at
    // the PRODUCER: the snapshot is a cache over the workspace's skills version
    // AND the session's project, and a copy that names the project it was built
    // for cannot be mistaken for one built for the destination. So the row may
    // still carry this stale value and the next turn rebuilds anyway --
    // platform-tests/unit/session-skills-snapshot-project-key.test.ts drives that on the
    // real store and producer. This assertion stays because the store-level
    // behaviour it records has not changed and must not be "fixed" here.
    expect(entry?.skillsSnapshot).toEqual({ prompt: "old project" });
  });

  it("clears a worker chat's skills in that worker's own store, not main's", async () => {
    const project = createProject({ name: "Worker destination" });
    const sessionKey = "agent:worker-a:aa:wiring-clear";
    await seed("worker-a", sessionKey, { loadedSkills: ["worker-skill"] });

    await changeSessionProject(sessionKey, project.id);

    expect(getLoadedSkills("worker-a", sessionKey)).toEqual([]);
  });
});

describe("control: the clobber guard still preserves load state (#650)", () => {
  it("a model-switch style full-value write does not clear the loaded skills", async () => {
    const sessionKey = "agent:main:aa:model-switch";
    await seed("main", sessionKey, {
      loadedSkills: ["task-skill"],
      loadedTools: ["oc_cron"],
      model: "old-model",
      modelProvider: "old-provider",
    });
    // The run-start snapshot a lifecycle writer holds: captured BEFORE the
    // mid-run load, so it carries no load state at all.
    await SessionStore.upsert(storePath("main"), sessionKey, {
      sessionId: `sid-${sessionKey}`,
      updatedAt: Date.now(),
      model: "new-model",
      modelProvider: "new-provider",
    } as unknown as SessionEntry);

    const entry = read("main", sessionKey);
    expect(entry?.model).toBe("new-model");
    expect(entry?.loadedSkills).toEqual(["task-skill"]);
    expect(entry?.loadedTools).toEqual(["oc_cron"]);
    expect(getLoadedSkills("main", sessionKey)).toEqual(["task-skill"]);
  });

  it("a project change on a chat with nothing loaded reports no change and writes no clear", async () => {
    const project = createProject({ name: "Empty destination" });
    const sessionKey = "agent:main:aa:nothing-loaded";
    await seed("main", sessionKey, { loadedTools: ["oc_cron"] });

    const change = await changeSessionProject(sessionKey, project.id);

    expect(change?.clearedSkillState).toEqual({
      changed: false,
      loadedSkills: [],
      hadSkillsSnapshot: false,
    });
    expect(read("main", sessionKey)?.loadedTools).toEqual(["oc_cron"]);
  });
});
