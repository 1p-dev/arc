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
import { resolveStorePath, SessionStore } from "player-one/plugin-sdk/config-runtime";
import {
  clearSessionSkillStateForProjectChange,
  getLoadedSkills,
  loadSkill,
  unloadSkill,
} from "../../runtime/src/sessions/session-skill-state.js";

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
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  stateDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-skill-state-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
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

  it("clears the loaded names and the native snapshot in the store and returns what it removed", async () => {
    // Through the store's intentional-shrink path (#650): the clobber guard
    // that protects a run-end write from dropping a mid-run tools_load does
    // not merge the live load state back into this write.
    await seed(sessionKey, { loadedSkills: ["a", 7, "b"], skillsSnapshot: { hash: "x" } });
    expect(await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey)).toEqual({
      changed: true,
      loadedSkills: ["a", "b"],
      hadSkillsSnapshot: true,
    });
    const entry = SessionStore.get(storePath(), sessionKey) as Record<string, unknown> | undefined;
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("loadedSkills");
    expect(entry).not.toHaveProperty("skillsSnapshot");
    expect(entry?.sessionId).toBe(`sid-${sessionKey}`);
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual([]);
  });

  // Review of pins, should-fix 11: a skill loaded again after the move is not
  // shown as pinned by whoever pinned it before.
  it("drops who pinned each cleared skill, and keeps every other pin", async () => {
    const by = { sessionKey: "agent:bay:main" };
    await seed(sessionKey, {
      loadedSkills: ["a"],
      pins: [
        { id: "skill:a", kind: "skill", value: "a", by, at: 1 },
        { id: "text:1", kind: "text", value: "kept", by, at: 1 },
      ],
    });
    await clearSessionSkillStateForProjectChange(AGENT_ID, sessionKey);
    const entry = SessionStore.get(storePath(), sessionKey) as Record<string, unknown> | undefined;
    expect(entry?.pins).toEqual([{ id: "text:1", kind: "text", value: "kept", by, at: 1 }]);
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
