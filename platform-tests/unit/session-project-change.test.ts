import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  entries: new Map<string, Record<string, unknown>>(),
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "project-change-notice" })),
  // The store's partial-update path as the real one behaves: absent entry
  // answers null without calling back, a null patch leaves the entry alone,
  // and a field patched to undefined is dropped on write.
  update: vi.fn(async (_path: string, sessionKey: string, callback: (entry: Record<string, unknown>) => Promise<Record<string, unknown> | null>) => {
    const existing = mocks.entries.get(sessionKey);
    if (!existing) return null;
    const patch = await callback(existing);
    if (!patch) return existing;
    const next: Record<string, unknown> = { ...existing, ...patch };
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    mocks.entries.set(sessionKey, next);
    return next;
  }),
}));

vi.mock("../../runtime/src/gateway/system-entry.js", () => ({
  appendSystemEntry: mocks.appendSystemEntry,
  // `changeSessionProjects` writes its moved-chat notice through the warmed
  // sibling, which pays the transcript's cold read asynchronously before the
  // synchronous writer opens it. Same spy: the double must name the export the
  // code under test actually imports, or the module fails to link.
  appendSystemEntryWarm: mocks.appendSystemEntry,
}));

vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  SessionStore: {
    update: mocks.update,
  },
}));

import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { systemForwardingPolicy } from "../../runtime/src/sessions/system-entry.js";
import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, getSessionProjectId } from "player-one/plugin-sdk/projects";
import {
  assignInitialSessionProject,
  changeSessionProject,
  changeSessionProjects,
} from "../../runtime/src/sessions/session-project-change.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "session-project-change-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  mocks.entries.clear();
  mocks.appendSystemEntry.mockClear();
  mocks.update.mockClear();
});

afterEach(() => {
  closePlayerOneDb();
  closeDb();
  setPlayerOneDbPathForTests(null);
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("session project changes", () => {
  it("assigns a new chat before its first turn without writing a moved-chat notice", async () => {
    const project = createProject({ name: "Initial destination" });
    const other = createProject({ name: "Other destination" });
    const sessionKey = "agent:main:aa:initial-project";

    expect(await assignInitialSessionProject(sessionKey, project.id)).toMatchObject({
      sessionKey,
      projectId: project.id,
      changed: true,
    });
    expect(getSessionProjectId(sessionKey)).toBe(project.id);
    expect(mocks.appendSystemEntry).not.toHaveBeenCalled();

    // session_index lives in 1p.db. The plugin database carries a table of
    // the same name that nothing reads, so the started-guard never sees a row
    // stamped through getDb().
    getPlayerOneDb().prepare(
      "UPDATE session_index SET messageCount = 1, firstText = 'started' WHERE sessionKey = ?",
    ).run(sessionKey);
    expect((await assignInitialSessionProject(sessionKey, project.id)).changed).toBe(false);
    await expect(assignInitialSessionProject(sessionKey, other.id)).rejects.toThrow(
      "session_already_started_use_set_project",
    );
    expect(mocks.appendSystemEntry).not.toHaveBeenCalled();
  });

  it("clears project-sensitive skill state and appends one model-visible notice", async () => {
    const project = createProject({ name: "Destination" });
    const sessionKey = "agent:main:aa:project-change";
    mocks.entries.set(sessionKey, {
      sessionId: "session-id",
      loadedSkills: ["task-skill", "other-skill"],
      skillsSnapshot: { prompt: "old project" },
    });

    const change = await changeSessionProject(sessionKey, project.id);

    expect(getSessionProjectId(sessionKey)).toBe(project.id);
    expect(change).toMatchObject({
      sessionKey,
      changed: true,
      projectId: project.id,
      projectName: "Destination",
      clearedSkillState: {
        changed: true,
        loadedSkills: ["task-skill", "other-skill"],
        hadSkillsSnapshot: true,
      },
    });
    expect(mocks.entries.get(sessionKey)).not.toHaveProperty("loadedSkills");
    expect(mocks.entries.get(sessionKey)).not.toHaveProperty("skillsSnapshot");
    expect(systemForwardingPolicy("system-notice").forwardToModel).toBe(true);
    expect(mocks.appendSystemEntry).toHaveBeenCalledTimes(1);
    expect(mocks.appendSystemEntry).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey,
      type: "system-notice",
      severity: "info",
      rollupKey: "project-assignment",
      text: expect.stringContaining("reload any task-specific skills"),
    }));
  });

  it("does nothing for unchanged assignments and emits one notice per changed chat in a batch", async () => {
    const project = createProject({ name: "Batch destination" });
    const first = "agent:main:aa:first-project-change";
    const second = "agent:worker:aa:second-project-change";

    expect(await changeSessionProject(first, project.id)).not.toBeNull();
    mocks.appendSystemEntry.mockClear();
    expect(await changeSessionProject(first, project.id)).toBeNull();
    expect(mocks.appendSystemEntry).not.toHaveBeenCalled();

    const changes = await changeSessionProjects([first, second], project.id);
    expect(changes.map((change) => change.sessionKey)).toEqual([second]);
    expect(mocks.appendSystemEntry).toHaveBeenCalledTimes(1);
    expect(mocks.appendSystemEntry).toHaveBeenCalledWith(expect.objectContaining({
      sessionKey: second,
      type: "system-notice",
    }));
  });
});
