import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Counts the profile reads in flight at once, passing every call through.
const profileReads = vi.hoisted(() => ({ inFlight: 0, max: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const counted = typeof args[0] === "string" && args[0].endsWith("profile.json");
    if (counted) {
      profileReads.inFlight += 1;
      profileReads.max = Math.max(profileReads.max, profileReads.inFlight);
    }
    try {
      return await actual.readFile(...args);
    } finally {
      if (counted) {
        profileReads.inFlight -= 1;
      }
    }
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const { agentProfilePath, clearAgentProfileCache, listPersistedAgentProfiles, readAgentProfile, writeAgentProfile } =
  await import("./agent-registry.js");

/**
 * The profile writer beside its reader: what writeAgentProfile puts on disk is
 * what readAgentProfile and listPersistedAgentProfiles give back, from one
 * path derivation.
 */

let stateDir: string;
let env: NodeJS.ProcessEnv;

const scout = {
  agentId: "scout",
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
  env = { PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" } as NodeJS.ProcessEnv;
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
    expect(readAgentProfile("scout", env)?.strengths).toBe("fast");
    // Make the rewrite unambiguously newer than the cached stat.
    const filePath = agentProfilePath("scout", env);
    await writeAgentProfile({ ...scout, strengths: "faster" }, env);
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(filePath, future, future);
    expect(readAgentProfile("scout", env)?.strengths).toBe("faster");
  });

  it("carries no name, on write or on read: an agent's name is its contact card's", async () => {
    await writeAgentProfile({ ...scout, name: "Scout" } as typeof scout, env);
    const filePath = agentProfilePath("scout", env);
    expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).not.toHaveProperty("name");
    // A profile an older build wrote, name and all.
    fs.writeFileSync(filePath, JSON.stringify({ ...scout, name: "Old Copy" }));
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(filePath, future, future);
    expect(readAgentProfile("scout", env)).not.toHaveProperty("name");
  });

  it("writes profile.json atomically via a temp file and leaves no temp file behind", async () => {
    await writeAgentProfile(scout, env);
    const filePath = agentProfilePath("scout", env);
    const fsp = await import("node:fs/promises");
    const renameSpy = vi.spyOn(fsp, "rename").mockRejectedValueOnce(new Error("rename failed"));
    try {
      await expect(writeAgentProfile({ ...scout, strengths: "new" }, env)).rejects.toThrow("rename failed");
    } finally {
      renameSpy.mockRestore();
    }
    expect(JSON.parse(fs.readFileSync(filePath, "utf-8"))).toEqual(scout);
    expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("listPersistedAgentProfiles", () => {
  it("returns every parseable profile carrying an agentId and skips the rest", async () => {
    await writeAgentProfile(scout, env);
    await writeAgentProfile({ ...scout, agentId: "bay" }, env);
    fs.mkdirSync(path.join(stateDir, "agents", "empty"), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "agents", "broken"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", "broken", "profile.json"), "{not json");
    fs.mkdirSync(path.join(stateDir, "agents", "anon"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", "anon", "profile.json"), '{"name":"No Id"}');

    const profiles = await listPersistedAgentProfiles(env);
    expect(profiles.map((p) => p.agentId).toSorted()).toEqual(["bay", "scout"]);
  });

  it("reads several profiles at once and keeps directory order (agent-profile-hydration, #878's boot)", async () => {
    // One after another, each read waited its turn on a loop the rest of the
    // boot was holding: 19 to 27 s of wall on tenant-1a2b3c4e for ~22 agents.
    const ids = Array.from({ length: 12 }, (_, i) => `agent-${String(i).padStart(2, "0")}`);
    for (const agentId of ids) {
      await writeAgentProfile({ ...scout, agentId }, env);
    }
    profileReads.inFlight = 0;
    profileReads.max = 0;

    const profiles = await listPersistedAgentProfiles(env);

    expect(profileReads.max).toBe(8);
    const listed = fs.readdirSync(path.join(stateDir, "agents"));
    expect(profiles.map((p) => p.agentId)).toEqual(listed);
  });

  it("an absent agents dir lists nothing", async () => {
    expect(await listPersistedAgentProfiles(env)).toEqual([]);
  });
});
