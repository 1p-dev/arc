import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentProfilePath,
  clearAgentProfileCache,
  listPersistedAgentProfiles,
  readAgentProfile,
  writeAgentProfile,
} from "./agent-registry.js";

/**
 * The profile writer beside its reader: what writeAgentProfile puts on disk is
 * what readAgentProfile and listPersistedAgentProfiles give back, from one
 * path derivation.
 */

let stateDir: string;
let env: NodeJS.ProcessEnv;

const scout = {
  agentId: "scout",
  name: "Scout",
  domain: "research",
  role: "worker",
  capabilities: ["search"],
  strengths: "fast",
  antiPatterns: ["guessing"],
  searchKeywords: ["find"],
  preloadSkills: ["fold-api"],
};

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-registry-persist-"));
  env = { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_TEST_FAST: "1" } as NodeJS.ProcessEnv;
  clearAgentProfileCache();
});

afterEach(() => {
  clearAgentProfileCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("writeAgentProfile", () => {
  it("writes <agents>/<id>/profile.json, creating the directory, exactly where the reader looks", async () => {
    await writeAgentProfile(scout, env);
    const filePath = agentProfilePath("scout", env);
    expect(filePath).toBe(path.join(stateDir, "agents", "scout", "profile.json"));
    expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).toEqual(scout);
    expect(fs.readFileSync(filePath, "utf-8").endsWith("}\n")).toBe(true);
    expect(readAgentProfile("scout", env)).toEqual(scout);
  });

  it("a rewrite is visible to the reader without any cache clearing", async () => {
    await writeAgentProfile(scout, env);
    expect(readAgentProfile("scout", env)?.name).toBe("Scout");
    // Make the rewrite unambiguously newer than the cached stat.
    const filePath = agentProfilePath("scout", env);
    await writeAgentProfile({ ...scout, name: "Scout II" }, env);
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(filePath, future, future);
    expect(readAgentProfile("scout", env)?.name).toBe("Scout II");
  });
});

describe("listPersistedAgentProfiles", () => {
  it("returns every parseable profile carrying an agentId and skips the rest", async () => {
    await writeAgentProfile(scout, env);
    await writeAgentProfile({ ...scout, agentId: "bay", name: "Bay" }, env);
    fs.mkdirSync(path.join(stateDir, "agents", "empty"), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "agents", "broken"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", "broken", "profile.json"), "{not json");
    fs.mkdirSync(path.join(stateDir, "agents", "anon"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", "anon", "profile.json"), '{"name":"No Id"}');

    const profiles = await listPersistedAgentProfiles(env);
    expect(profiles.map((p) => p.agentId).sort()).toEqual(["bay", "scout"]);
  });

  it("an absent agents dir lists nothing", async () => {
    expect(await listPersistedAgentProfiles(env)).toEqual([]);
  });
});
