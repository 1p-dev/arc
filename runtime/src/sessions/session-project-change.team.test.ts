import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A chat moves to a project with its whole team: the lead and every helper chat
// under the same root, whichever of them was named (operator, 2026-09-23).
//
// The project store and the session index run for real on a temporary 1p.db;
// only the transcript notice, the session-store skill clear and the change
// event are doubled, because they are the boundaries this change does not own.

const mocks = vi.hoisted(() => ({
  appendSystemEntryWarm: vi.fn(async () => ({ ok: true, messageId: "project-change-notice" })),
  clearSkillState: vi.fn(async () => ({ changed: false, loadedSkills: [], hadSkillsSnapshot: false })),
  emitSessionIndexUpdated: vi.fn(),
}));

vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntryWarm: mocks.appendSystemEntryWarm,
}));

vi.mock("./session-skill-state.js", () => ({
  clearSessionSkillStateForProjectChange: mocks.clearSkillState,
}));

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/domain-events/publishers.js")>()),
  emitSessionIndexUpdated: mocks.emitSessionIndexUpdated,
}));

const { getChatCatalogDb } = await import("../chat-catalog/store.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { createProject, getSessionProjectId, setSessionProjectIds } = await import("../projects/store.js");
const { changeSessionProject, changeSessionProjects } = await import("./session-project-change.js");
const { createProjectSessionsTool } = await import("../agents/tools/project-sessions.js");

const LEAD = "agent:main:chat:lead";
const HELPER_A = "agent:main:subagent:a";
const HELPER_B = "agent:main:subagent:b";
const DEEP = "agent:main:subagent:a-deep";
const DEEPER = "agent:main:subagent:a-deeper";
const UNRELATED = "agent:main:chat:unrelated";
const UNRELATED_HELPER = "agent:main:subagent:unrelated-helper";
const TEAM = [LEAD, HELPER_A, HELPER_B, DEEP, DEEPER];

let directory = "";
let previousStateDir: string | undefined;
let origin = "";
let destination = "";

function seed(key: string, lineage: { leadKey?: string; rootKey?: string | null; depth?: number } = {}): void {
  const stamp = new Date().toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      key,
      `sid-${key}`,
      key.split(":")[1] ?? "main",
      `title ${key}`,
      lineage.leadKey ?? null,
      lineage.rootKey === undefined ? key : lineage.rootKey,
      lineage.depth ?? 0,
      stamp,
      stamp,
    );
}

function mirrorProjectId(key: string): string | undefined {
  const row = getChatCatalogDb().prepare("SELECT projectId FROM session_index WHERE sessionKey = ?").get(key) as
    | { projectId: string }
    | undefined;
  return row?.projectId;
}

function expectIn(keys: readonly string[], projectId: string): void {
  for (const key of keys) {
    expect({ key, stored: getSessionProjectId(key) }).toEqual({ key, stored: projectId });
    expect({ key, mirror: mirrorProjectId(key) }).toEqual({ key, mirror: projectId });
  }
}

function movedEventKeys(): string[] {
  return mocks.emitSessionIndexUpdated.mock.calls
    .filter(([, payload]) => (payload as { action?: string }).action === "project")
    .map(([key]) => key as string)
    .toSorted();
}

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(join(tmpdir(), "session-project-change-team-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));

  origin = createProject({ name: "Origin" }).id;
  destination = createProject({ name: "Destination" }).id;

  // lead -> helper A -> deep -> deeper, and lead -> helper B. The rootKey on
  // every row is the lead, as the lineage stamp writes it.
  seed(LEAD);
  seed(HELPER_A, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
  seed(HELPER_B, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
  seed(DEEP, { leadKey: HELPER_A, rootKey: LEAD, depth: 2 });
  seed(DEEPER, { leadKey: DEEP, rootKey: LEAD, depth: 3 });
  seed(UNRELATED);
  seed(UNRELATED_HELPER, { leadKey: UNRELATED, rootKey: UNRELATED, depth: 1 });
  setSessionProjectIds([...TEAM, UNRELATED, UNRELATED_HELPER], origin);
  mocks.emitSessionIndexUpdated.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  closeOrchestrationDb();
  setPlayerOneDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("moving a chat moves its team", () => {
  it("moving the lead moves every helper, at every depth", async () => {
    await changeSessionProject(LEAD, destination);

    expectIn(TEAM, destination);
    expectIn([UNRELATED, UNRELATED_HELPER], origin);
  });

  it("moving a helper moves its lead and its siblings, and answers that helper's own change", async () => {
    const change = await changeSessionProject(HELPER_B, destination);

    expect(change?.sessionKey).toBe(HELPER_B);
    expect(change?.previousProjectId).toBe(origin);
    expectIn(TEAM, destination);
    expectIn([UNRELATED, UNRELATED_HELPER], origin);
  });

  it("moving the deepest helper moves the whole team", async () => {
    await changeSessionProjects([DEEPER], destination);

    expectIn(TEAM, destination);
    expectIn([UNRELATED, UNRELATED_HELPER], origin);
  });

  it("emits the change event and appends the notice for every moved chat, once each", async () => {
    const changes = await changeSessionProjects([HELPER_A], destination);

    expect(changes.map((change) => change.sessionKey).toSorted()).toEqual([...TEAM].toSorted());
    expect(movedEventKeys()).toEqual([...TEAM].toSorted());
    for (const key of TEAM) {
      expect(mocks.emitSessionIndexUpdated).toHaveBeenCalledWith(key, { action: "project", projectId: destination });
    }
    expect(mocks.appendSystemEntryWarm).toHaveBeenCalledTimes(TEAM.length);
    expect(mocks.clearSkillState).toHaveBeenCalledTimes(TEAM.length);
  });

  it("brings a helper already filed in another project back with its team", async () => {
    const elsewhere = createProject({ name: "Elsewhere" }).id;
    setSessionProjectIds([DEEP], elsewhere);

    const changes = await changeSessionProject(LEAD, destination);

    expect(changes?.sessionKey).toBe(LEAD);
    expectIn(TEAM, destination);
  });

  it("leaves a chat with no team as a move of one", async () => {
    seed("agent:main:chat:alone");
    setSessionProjectIds(["agent:main:chat:alone"], origin);
    mocks.emitSessionIndexUpdated.mockClear();

    const changes = await changeSessionProjects(["agent:main:chat:alone"], destination);

    expect(changes.map((change) => change.sessionKey)).toEqual(["agent:main:chat:alone"]);
    expect(movedEventKeys()).toEqual(["agent:main:chat:alone"]);
    expectIn(["agent:main:chat:alone"], destination);
    expectIn([...TEAM, UNRELATED, UNRELATED_HELPER], origin);
  });

  it("finds the helpers of a root stamped before lineage existed", async () => {
    seed("agent:main:chat:old-root", { rootKey: null });
    seed("agent:main:subagent:old-helper", {
      leadKey: "agent:main:chat:old-root",
      rootKey: "agent:main:chat:old-root",
      depth: 1,
    });
    setSessionProjectIds(["agent:main:chat:old-root", "agent:main:subagent:old-helper"], origin);

    await changeSessionProject("agent:main:subagent:old-helper", destination);

    expectIn(["agent:main:chat:old-root", "agent:main:subagent:old-helper"], destination);
    expectIn(TEAM, origin);
  });

  it("leaves a trashed helper where it is, and an engram helper on the default project", async () => {
    seed("agent:main:subagent:trashed", { leadKey: LEAD, rootKey: LEAD, depth: 1 });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?")
      .run(new Date().toISOString(), "agent:main:subagent:trashed");
    setSessionProjectIds(["agent:main:subagent:trashed"], origin);
    seed("agent:engram:subagent:memory", { leadKey: LEAD, rootKey: LEAD, depth: 1 });

    await changeSessionProject(LEAD, destination);

    expectIn(TEAM, destination);
    expect(getSessionProjectId("agent:main:subagent:trashed")).toBe(origin);
    expect(getSessionProjectId("agent:engram:subagent:memory")).not.toBe(destination);
  });

  it("previews the team in a project_sessions dry run without moving anything", async () => {
    const result = await createProjectSessionsTool().execute("call", {
      action: "set",
      session_keys: [HELPER_B],
      project: destination,
      dry_run: true,
    });
    const body = JSON.parse(result.content[0].text) as {
      changedCount: number;
      sessions: Array<{ sessionKey: string; withTeam?: boolean }>;
    };

    expect(body.changedCount).toBe(TEAM.length);
    expect(body.sessions.map((item) => item.sessionKey).toSorted()).toEqual([...TEAM].toSorted());
    expect(
      body.sessions
        .filter((item) => item.withTeam)
        .map((item) => item.sessionKey)
        .toSorted(),
    ).toEqual(TEAM.filter((key) => key !== HELPER_B).toSorted());
    expectIn(TEAM, origin);
  });

  it("moves none of the team when one chat's write fails", async () => {
    // A write that refuses the deepest helper only, after the rest of the team
    // has been written in the same assignment.
    getChatCatalogDb().exec(`
      CREATE TRIGGER test_refuse_deeper BEFORE UPDATE OF projectId ON session_index
      WHEN NEW.sessionKey = '${DEEPER}'
      BEGIN
        SELECT RAISE(ABORT, 'test_refused');
      END;
    `);

    await expect(changeSessionProject(LEAD, destination)).rejects.toThrow("test_refused");

    expectIn(TEAM, origin);
    expect(movedEventKeys()).toEqual([]);
    expect(mocks.appendSystemEntryWarm).not.toHaveBeenCalled();
  });
});
