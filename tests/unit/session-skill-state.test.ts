/**
 * Characterisation of the per-session loaded-skill state against the real
 * session store (plugin-migration chunk 09). The store path the module
 * derives must be the one the canonical resolver answers for the agent,
 * otherwise loads and clears land in a store nothing reads.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { resolveStorePath, SessionStore } from "easy/plugin-sdk/config-runtime";
import {
  clearSessionSkillStateForProjectChange,
  getLoadedSkills,
  loadSkill,
  unloadSkill,
} from "../../easyclaw/src/sessions/session-skill-state.js";

const AGENT_ID = "bay";
let stateDir: string;
let previousStateDir: string | undefined;
let sequence = 0;

function storePath(): string {
  return resolveStorePath(undefined, { agentId: AGENT_ID });
}

async function seed(sessionKey: string, extra: Record<string, unknown> = {}) {
  await SessionStore.upsert(storePath(), sessionKey, {
    sessionId: `sid-${sessionKey}`,
    updatedAt: Date.now(),
    ...extra,
  } as never);
}

beforeAll(() => {
  previousStateDir = process.env.EASY_STATE_DIR;
  stateDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-skill-state-"));
  process.env.EASY_STATE_DIR = stateDir;
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.EASY_STATE_DIR;
  else process.env.EASY_STATE_DIR = previousStateDir;
  nodeFs.rmSync(stateDir, { recursive: true, force: true });
});

let sessionKey: string;
beforeEach(() => {
  sequence += 1;
  sessionKey = `agent:${AGENT_ID}:aa:skills-${sequence}`;
});

describe("getLoadedSkills", () => {
  it("answers an empty list for a missing entry, a blank key or a blank agent", async () => {
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual([]);
    expect(getLoadedSkills("", sessionKey)).toEqual([]);
    expect(getLoadedSkills(AGENT_ID, "")).toEqual([]);
  });

  it("reads the store the canonical resolver names for the agent", async () => {
    await seed(sessionKey, { loadedSkills: ["alpha", "beta"] });
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual(["alpha", "beta"]);
    expect(nodePath.resolve(storePath())).toBe(
      nodePath.resolve(nodePath.join(stateDir, "agents", AGENT_ID, "sessions", "sessions.json")),
    );
  });
});

describe("loadSkill and unloadSkill", () => {
  it("adds once, reports a repeat as present and an unknown session as no-entry", async () => {
    expect(await loadSkill(AGENT_ID, sessionKey, "gamma")).toBe("no-entry");
    await seed(sessionKey);
    expect(await loadSkill(AGENT_ID, sessionKey, "gamma")).toBe("added");
    expect(await loadSkill(AGENT_ID, sessionKey, "gamma")).toBe("present");
    expect(await loadSkill(AGENT_ID, sessionKey, "delta")).toBe("added");
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual(["gamma", "delta"]);
    expect(await loadSkill(AGENT_ID, sessionKey, "")).toBe("no-entry");
  });

  it("removes only what is loaded and says whether anything changed", async () => {
    await seed(sessionKey, { loadedSkills: ["one", "two"] });
    expect(await unloadSkill(AGENT_ID, sessionKey, "two")).toBe(true);
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual(["one"]);
    expect(await unloadSkill(AGENT_ID, sessionKey, "two")).toBe(false);
    expect(await unloadSkill(AGENT_ID, sessionKey, "")).toBe(false);
    expect(await unloadSkill(AGENT_ID, `${sessionKey}-missing`, "one")).toBe(false);
  });
});

describe("clearSessionSkillStateForProjectChange", () => {
  it("reports unchanged for a missing entry, blank inputs, or an entry with nothing to clear", async () => {
    const nothing = { changed: false, loadedSkills: [], hadSkillsSnapshot: false };
    expect(await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey)).toEqual(nothing);
    expect(await clearSessionSkillStateForProjectChange("", sessionKey)).toEqual(nothing);
    await seed(sessionKey);
    expect(await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey)).toEqual(nothing);
  });

  it("reports the cleared names, but the store's load-state guard puts the skills and the snapshot back", async () => {
    // Pinned as it IS, not as intended: the clear goes through
    // SessionStore.mutate, which persists WITHOUT allowLoadStateShrink, so the
    // store's clobber guard sees loadedSkills shrinking, merges the live load
    // state (names and snapshot) back into the write and warns. The persisted
    // entry keeps both; the caller is told changed:true regardless. Recorded
    // as a defect in the chunk LOG; the fix is a behaviour change that lands
    // in its own commit and flips this case.
    await seed(sessionKey, { loadedSkills: ["a", 7, "b"], skillsSnapshot: { hash: "x" } });
    expect(await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey)).toEqual({
      changed: true,
      loadedSkills: ["a", "b"],
      hadSkillsSnapshot: true,
    });
    const entry = SessionStore.get(storePath(), sessionKey) as Record<string, unknown> | undefined;
    expect(entry).toBeDefined();
    expect(entry?.loadedSkills).toEqual(["a", 7, "b"]);
    expect(entry?.skillsSnapshot).toEqual({ hash: "x" });
    expect(entry?.sessionId).toBe(`sid-${sessionKey}`);
  });

  it("treats a snapshot without loaded skills as a change too", async () => {
    await seed(sessionKey, { skillsSnapshot: { hash: "y" } });
    expect(await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey)).toEqual({
      changed: true,
      loadedSkills: [],
      hadSkillsSnapshot: true,
    });
  });
});
