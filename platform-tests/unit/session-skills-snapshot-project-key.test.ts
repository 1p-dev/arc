/**
 * Wiring pin for #657: the cached skills snapshot is keyed on the session's
 * project, so a chat that moved reads the destination project's skills.
 *
 * The store-level half of the same issue (#650) is pinned next door in
 * `session-project-change-store-wiring.test.ts`, and that suite records why the
 * session-store guard cannot fix this half in either direction: `skillsSnapshot`
 * is not a field the live row owns, so holding the live value stops a refresh
 * persisting and holding the live absence stops a first build persisting. The
 * residue it leaves is here: the project change clears the snapshot, a
 * lifecycle writer holding a run-start copy writes it straight back, and the
 * next turn reads a skills prompt built for the OLD project.
 *
 * So this pin drives the PRODUCER, not the store guard: the real session store,
 * the real projects store, the real project skill libraries on disk and the
 * real `ensureSkillSnapshot`, with only `appendSystemEntry` (the transcript
 * write, the outermost boundary) doubled.
 *
 * The first case fails against the unfixed code -- it reads the old project's
 * skill. Everything under "controls" passes with the fix reverted and is here
 * to prove the surrounding lifecycle still does its own job: a refresh still
 * persists, a first build still persists, and an unchanged project still costs
 * no filesystem read at all.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "project-change-notice" })),
}));

vi.mock("../../runtime/src/gateway/system-entry.js", () => ({
  appendSystemEntry: mocks.appendSystemEntry,
  // The moved-chat notice goes through the warmed sibling; same spy.
  appendSystemEntryWarm: mocks.appendSystemEntry,
}));

import {
  bumpProjectSkillsSnapshotVersion,
  bumpSkillsSnapshotVersion,
} from "../../runtime/src/agents/skills/refresh.js";
import { ensureSkillSnapshot } from "../../runtime/src/auto-reply/reply/session-updates.js";
import type { PlayerOneConfig } from "../../runtime/src/config/config.js";
import { resolveStorePath, SessionStore } from "../../runtime/src/config/sessions.js";
import type { SessionEntry } from "../../runtime/src/config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { setProjectParent } from "../../runtime/src/projects/store.js";
import { changeSessionProject } from "../../runtime/src/sessions/session-project-change.js";
import { createProject, resolveProjectSkillLibraryRoot } from "player-one/plugin-sdk/projects";

const AGENT_ID = "main";

let directory: string;
let workspaceDir: string;
let previousStateDir: string | undefined;
let previousFastTests: string | undefined;
let previousBundledSkillsDir: string | undefined;

// The watcher is a per-workspace fs.watch; these cases assert on reads, not on
// invalidation, so leaving watchers behind would only leak handles.
const cfg = { skills: { load: { watch: false } } } as unknown as PlayerOneConfig;

function writeSkill(skillsDir: string, name: string, marker: string): void {
  const dir = join(skillsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${marker}\n---\n\n# ${marker}\n`,
    "utf8",
  );
}

function makeProjectWithSkill(
  name: string,
  skillName: string,
  parentId?: string,
): { id: string; skillsDir: string } {
  const project = createProject({ name, ...(parentId ? { parentId } : {}) });
  const skillsDir = resolveProjectSkillLibraryRoot(project.id, "skills");
  writeSkill(skillsDir, skillName, `${skillName} description`);
  return { id: project.id, skillsDir };
}

function storePath(): string {
  return resolveStorePath(undefined, { agentId: AGENT_ID });
}

function read(sessionKey: string): SessionEntry | undefined {
  return SessionStore.get(storePath(), sessionKey) as SessionEntry | undefined;
}

async function turn(params: {
  sessionKey: string;
  sessionEntry?: SessionEntry;
  isFirstTurnInSession?: boolean;
}) {
  return await ensureSkillSnapshot({
    sessionEntry: params.sessionEntry,
    sessionStore: {},
    sessionKey: params.sessionKey,
    storePath: storePath(),
    sessionId: `sid-${params.sessionKey}`,
    isFirstTurnInSession: params.isFirstTurnInSession ?? false,
    workspaceDir,
    cfg,
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "skills-snapshot-project-key-"));
  workspaceDir = join(directory, "workspace");
  writeSkill(join(workspaceDir, "skills"), "workspace-skill", "WORKSPACE SKILL");
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousFastTests = process.env.PLAYER_ONE_TEST_FAST;
  previousBundledSkillsDir = process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  // Isolate from the repository's bundled skills so the default 30,000-char
  // prompt budget does not switch to compact format (omitting descriptions)
  // depending on checkout path length or host-eligible bundled skills.
  process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = join(directory, "no-bundled-skills");
  // `ensureSkillSnapshot` returns the stored snapshot untouched under the fast
  // flag, which is exactly the code this suite exists to drive.
  delete process.env.PLAYER_ONE_TEST_FAST;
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
  if (previousFastTests === undefined) delete process.env.PLAYER_ONE_TEST_FAST;
  else process.env.PLAYER_ONE_TEST_FAST = previousFastTests;
  if (previousBundledSkillsDir === undefined) delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;
  else process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = previousBundledSkillsDir;
  rmSync(directory, { recursive: true, force: true });
});

describe("the skills snapshot is keyed on the session's project (#657)", () => {
  it("reads the destination project after a run that spanned the move writes the old snapshot back", async () => {
    const source = makeProjectWithSkill("Source", "alpha-skill");
    const destination = makeProjectWithSkill("Destination", "beta-skill");
    const sessionKey = "agent:main:aa:snapshot-key";

    await changeSessionProject(sessionKey, source.id);
    const first = await turn({ sessionKey, isFirstTurnInSession: true });
    // The fixture is the one the producer will read. True at head as well: the
    // source project's skills DO reach the prompt on this path.
    expect(first.skillsSnapshot?.prompt).toContain("alpha-skill");

    // A lifecycle writer captures the row at run start; the chat moves under it;
    // the run ends and persists the copy it has been carrying (#650's residue,
    // pinned as-is in session-project-change-store-wiring.test.ts).
    const runStartSnapshot = read(sessionKey) as SessionEntry;
    await changeSessionProject(sessionKey, destination.id);
    expect(read(sessionKey)).not.toHaveProperty("skillsSnapshot");
    await SessionStore.upsert(storePath(), sessionKey, {
      ...runStartSnapshot,
      updatedAt: Date.now(),
    });
    // Control that the residue really is present: without it there would be
    // nothing stale for the key to reject.
    expect(read(sessionKey)?.skillsSnapshot?.prompt).toContain("alpha-skill");

    const next = await turn({ sessionKey, sessionEntry: read(sessionKey) });

    // The assertion that fails at head: the moved chat reads the destination
    // project's skills, not the ones the run-start copy was built from.
    expect(next.skillsSnapshot?.prompt).toContain("beta-skill");
    expect(next.skillsSnapshot?.prompt).not.toContain("alpha-skill");
    // The workspace's own skills are untouched by the move.
    expect(next.skillsSnapshot?.prompt).toContain("workspace-skill");
    // And the rebuild is persisted, so a later reader does not repeat it.
    expect(read(sessionKey)?.skillsSnapshot?.prompt).toContain("beta-skill");
    expect(next.skillsSnapshot?.projectId).toBe(destination.id);
  });

  it("rebuilds a snapshot that predates the key, then leaves it alone", async () => {
    // Every row written before this fix carries no projectId. It is stale by
    // definition -- there is no way to tell which project built it -- so it is
    // rebuilt exactly once and then matches like any other. Bounded: one build
    // per session, on the path that already builds when a snapshot is stale.
    const project = makeProjectWithSkill("Legacy", "gamma-skill");
    const sessionKey = "agent:main:aa:legacy-snapshot";
    await changeSessionProject(sessionKey, project.id);
    await SessionStore.upsert(storePath(), sessionKey, {
      sessionId: `sid-${sessionKey}`,
      updatedAt: Date.now(),
      skillsSnapshot: { prompt: "built before #657", skills: [] },
    } as unknown as SessionEntry);

    const first = await turn({ sessionKey, sessionEntry: read(sessionKey) });
    expect(first.skillsSnapshot?.prompt).toContain("gamma-skill");
    expect(first.skillsSnapshot?.projectId).toBe(project.id);

    const stored = read(sessionKey) as SessionEntry;
    const second = await turn({ sessionKey, sessionEntry: stored });
    // Rebuilt once, then cached like any other snapshot.
    expect(second.skillsSnapshot).toBe(stored.skillsSnapshot);
  });
});

describe("controls: the snapshot lifecycle is otherwise unchanged (#657)", () => {
  it("costs no filesystem read on a turn whose project and skills version have not moved", async () => {
    const project = makeProjectWithSkill("Steady", "delta-skill");
    const sessionKey = "agent:main:aa:steady";
    await changeSessionProject(sessionKey, project.id);
    const first = await turn({ sessionKey, isFirstTurnInSession: true });
    expect(first.skillsSnapshot?.prompt).toContain("delta-skill");

    // Delete every skill directory the builder reads. A turn that rebuilds now
    // could only produce an empty prompt, so a prompt that still names both
    // skills proves nothing was read from disk -- the per-turn path is a
    // comparison of two values the caller already holds.
    rmSync(join(workspaceDir, "skills"), { recursive: true, force: true });
    rmSync(project.skillsDir, { recursive: true, force: true });

    const sessionEntry = read(sessionKey) as SessionEntry;
    const second = await turn({ sessionKey, sessionEntry });

    expect(second.skillsSnapshot?.prompt).toContain("delta-skill");
    expect(second.skillsSnapshot?.prompt).toContain("workspace-skill");
    // Identity, not equality: the cached object came back, so no build ran.
    expect(second.skillsSnapshot).toBe(sessionEntry.skillsSnapshot);
  });

  it("still refreshes and persists when the workspace skills version moves", async () => {
    const project = makeProjectWithSkill("Bumped", "epsilon-skill");
    const sessionKey = "agent:main:aa:version-bump";
    await changeSessionProject(sessionKey, project.id);
    await turn({ sessionKey, isFirstTurnInSession: true });

    writeSkill(join(workspaceDir, "skills"), "late-skill", "LATE SKILL");
    bumpSkillsSnapshotVersion({ workspaceDir, reason: "manual" });

    const refreshed = await turn({ sessionKey, sessionEntry: read(sessionKey) });

    // No projectId assertion here on purpose: this case must pass with the fix
    // reverted, which is what makes it a control on the version dimension.
    expect(refreshed.skillsSnapshot?.prompt).toContain("late-skill");
    expect(refreshed.skillsSnapshot?.prompt).toContain("epsilon-skill");
    expect(read(sessionKey)?.skillsSnapshot?.prompt).toContain("late-skill");
  });

  it("still builds and persists the first snapshot of a new session", async () => {
    const project = makeProjectWithSkill("First turn", "zeta-skill");
    const sessionKey = "agent:main:aa:first-turn";
    await changeSessionProject(sessionKey, project.id);
    expect(read(sessionKey)?.skillsSnapshot).toBeUndefined();

    const first = await turn({ sessionKey, isFirstTurnInSession: true });

    expect(first.systemSent).toBe(true);
    expect(first.skillsSnapshot?.prompt).toContain("zeta-skill");
    expect(read(sessionKey)?.skillsSnapshot?.prompt).toContain("zeta-skill");
  });
});

/**
 * A sub-project's snapshot is built from every level of its project skill
 * scope (operator ruling 2026-11-03), so both halves of the key follow the
 * levels above it: the version is the highest over the scope's ids, and the
 * key joins them.
 */
describe("a sub-project's snapshot follows the levels above it", () => {
  /** Past the millisecond the last version bump used, so a bump reads as a larger number. */
  const nextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 5));

  function holding() {
    const g1 = makeProjectWithSkill("Northwind Holding", "g1-skill");
    const europe = makeProjectWithSkill("Europe", "europe-skill", g1.id);
    const acme = makeProjectWithSkill("Acme Ltd", "acme-skill", europe.id);
    return { g1, europe, acme };
  }

  it("reads every level's library and is keyed by all of them, nearest first", async () => {
    const { g1, europe, acme } = holding();
    writeSkill(europe.skillsDir, "same-name", "EUROPE COPY");
    writeSkill(g1.skillsDir, "same-name", "G1 COPY");
    const sessionKey = "agent:main:aa:sub-project-build";
    await changeSessionProject(sessionKey, acme.id);

    const first = await turn({ sessionKey, isFirstTurnInSession: true });

    for (const skill of ["acme-skill", "europe-skill", "g1-skill"]) {
      expect(first.skillsSnapshot?.prompt).toContain(skill);
    }
    expect(first.skillsSnapshot?.prompt).toContain("EUROPE COPY");
    expect(first.skillsSnapshot?.prompt).not.toContain("G1 COPY");
    expect(first.skillsSnapshot?.projectId).toBe(`${acme.id}>${europe.id}>${g1.id}`);
  });

  it("goes stale when a skill changes at a level above it", async () => {
    const { g1, acme } = holding();
    const sessionKey = "agent:main:aa:sub-project-ancestor-change";
    await changeSessionProject(sessionKey, acme.id);
    await turn({ sessionKey, isFirstTurnInSession: true });

    writeSkill(g1.skillsDir, "g1-late-skill", "G1 LATE SKILL");
    // Control: with no version moved, the stored snapshot is served untouched.
    const unchanged = read(sessionKey) as SessionEntry;
    expect((await turn({ sessionKey, sessionEntry: unchanged })).skillsSnapshot).toBe(unchanged.skillsSnapshot);

    // What the catalog sweep does for a change in G1's library
    // (wiring.project-invalidation-scope.test.ts).
    await nextMillisecond();
    bumpProjectSkillsSnapshotVersion(g1.id);
    const refreshed = await turn({ sessionKey, sessionEntry: read(sessionKey) });

    expect(refreshed.skillsSnapshot?.prompt).toContain("g1-late-skill");
    expect(read(sessionKey)?.skillsSnapshot?.prompt).toContain("g1-late-skill");
  });

  it("goes stale when it moves to another parent", async () => {
    const { g1, acme } = holding();
    const elsewhere = makeProjectWithSkill("Elsewhere", "elsewhere-skill");
    const sessionKey = "agent:main:aa:sub-project-reparented";
    await changeSessionProject(sessionKey, acme.id);
    const first = await turn({ sessionKey, isFirstTurnInSession: true });
    expect(first.skillsSnapshot?.prompt).toContain("g1-skill");

    setProjectParent(acme.id, elsewhere.id);
    const moved = await turn({ sessionKey, sessionEntry: read(sessionKey) });

    expect(moved.skillsSnapshot?.prompt).toContain("elsewhere-skill");
    expect(moved.skillsSnapshot?.prompt).toContain("acme-skill");
    expect(moved.skillsSnapshot?.prompt).not.toContain("g1-skill");
    expect(moved.skillsSnapshot?.prompt).not.toContain("europe-skill");
    expect(moved.skillsSnapshot?.projectId).toBe(`${acme.id}>${elsewhere.id}`);
    expect(moved.skillsSnapshot?.projectId).not.toContain(g1.id);
  });
});
