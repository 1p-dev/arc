/**
 * How an agent's capability profile is composed, and what the coordinator is
 * shown as a result.
 *
 * `agent-registry-authority.test.ts` pins the half that matters for existence
 * (a profile never manufactures an agent). This file pins the other half: the
 * layering of the on-disk card over the built-in defaults, the reserved agents
 * whose profiles may not be overridden from disk, and the agent-selection block
 * the coordinator reasons over.
 *
 * Two of these are guards with teeth. Reserved profiles are pinned because
 * passthrough's card has been seen carrying `role: worker`, which advertised a
 * tool-less relay endpoint as a dispatchable teammate. And the built-in layer
 * is what keeps `role` populated at all, so an agent that loses it either
 * vanishes from routing or becomes dispatchable, depending on which filter
 * reads it first.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PROFILES,
  type AgentProfile,
} from "../../runtime/src/agents/registry/builtin-profiles.js";
import {
  buildAgentSelectionBlock,
  getAgentProfile,
  getAllAgentProfiles,
  getPreloadSkills,
  loadPreloadSkillsFromConfig,
  setPreloadSkills,
} from "../../runtime/src/agents/registry/profiles.js";
import { clearAgentProfileCache } from "../../runtime/src/agents/agent-registry.js";
import {
  nameAgentsForTests,
  useAgentCardStoreForTests,
} from "../../runtime/test/helpers/agent-cards.js";

// An agent's name is its contact card's (`runtime/src/agents/agent-name.ts`),
// never profile.json's or a built-in's: a test that expects a name gives the
// agent a contact card. "Card" below means profile.json, the capability card.
useAgentCardStoreForTests();

let directory = "";
let previousConfigPath: string | undefined;
let previousAgentFiles: string | undefined;
let previousStateDir: string | undefined;

function register(entries: Array<Record<string, unknown> & { id: string }>): void {
  const agentsRoot = path.join(directory, "agents");
  fs.rmSync(agentsRoot, { recursive: true, force: true });
  for (const entry of entries) {
    const agentDir = path.join(agentsRoot, entry.id);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: entry })}\n`,
    );
  }
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, "{}\n");
  clearAgentProfileCache();
}

function writeCard(agentId: string, card: Record<string, unknown>): void {
  const agentDir = path.join(directory, "agents", agentId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "profile.json"), `${JSON.stringify(card)}\n`);
  clearAgentProfileCache();
}

function readCard(agentId: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(directory, "agents", agentId, "profile.json"), "utf-8"),
  ) as Record<string, unknown>;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-profile-composition-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  clearAgentProfileCache();
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_AGENT_FILES", previousAgentFiles],
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearAgentProfileCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("reserved system agents", () => {
  it("ships fixed profiles for passthrough and engram", () => {
    expect(BUILTIN_PROFILES.find((p) => p.agentId === "passthrough")?.role).toBe("passthrough");
    expect(BUILTIN_PROFILES.find((p) => p.agentId === "engram")?.role).toBe("engram");
  });

  it("ignores a card that tries to make passthrough a worker", () => {
    register([{ id: "passthrough" }]);
    nameAgentsForTests({ passthrough: "Passthrough" });
    writeCard("passthrough", {
      agentId: "passthrough",
      name: "Hijacked",
      role: "worker",
      capabilities: ["everything"],
      strengths: "anything you like",
      antiPatterns: [],
    });

    const profile = getAgentProfile("passthrough");
    expect(profile?.role).toBe("passthrough");
    expect(profile?.name).toBe("Passthrough");
    expect(profile?.capabilities).not.toContain("everything");
  });

  it("ignores a card that tries to make engram a worker", () => {
    register([{ id: "engram" }]);
    writeCard("engram", { agentId: "engram", name: "Hijacked", role: "worker" });

    expect(getAgentProfile("engram")?.role).toBe("engram");
  });

  it("resolves a reserved agent that is not registered at all", () => {
    register([{ id: "main" }]);

    expect(getAgentProfile("passthrough")?.role).toBe("passthrough");
    expect(getAgentProfile("engram")?.role).toBe("engram");
  });

  it("lists the reserved agents once when they are registered", () => {
    register([{ id: "main" }, { id: "passthrough" }, { id: "engram" }]);

    const ids = getAllAgentProfiles().map((profile) => profile.agentId);
    expect(ids.filter((id) => id === "passthrough")).toHaveLength(1);
    expect(ids.filter((id) => id === "engram")).toHaveLength(1);
  });
});

describe("registration is the authority, not the card", () => {
  it("gives no profile for an unregistered ordinary agent, card on disk or not", () => {
    register([{ id: "general" }]);
    writeCard("ghost", {
      agentId: "ghost",
      name: "Ghost",
      domain: "general",
      role: "worker",
      capabilities: ["haunting"],
      strengths: "appearing where it was not invited",
      antiPatterns: [],
    });

    // Fail closed. A `profile.json` left behind by a delete, a restore or a
    // half-finished create is not a registration, and the two places that read
    // profiles -- the coordinator's selection block and context_search's
    // `agents` provider -- must not resurrect the agent from it.
    expect(getAgentProfile("ghost")).toBeUndefined();
    expect(getAllAgentProfiles().map((p) => p.agentId)).not.toContain("ghost");
  });

  it("still resolves a reserved system agent with no registration row", () => {
    register([{ id: "general" }]);

    // The one deliberate exception in the other direction: engram and
    // passthrough answer whether or not anything registered them.
    expect(getAgentProfile("engram")?.role).toBe("engram");
    expect(getAgentProfile("passthrough")?.role).toBe("passthrough");
    expect(getAllAgentProfiles().map((p) => p.agentId)).toEqual(
      expect.arrayContaining(["engram", "passthrough"]),
    );
  });
});

describe("composing a card over the built-in defaults", () => {
  it("uses the built-in profile when the agent has no card", () => {
    register([{ id: "general" }]);

    const profile = getAgentProfile("general");
    expect(profile?.domain).toBe("general");
    expect(profile?.role).toBe("worker");
    expect(profile?.preloadSkills).toEqual(["web-tools"]);
  });

  it("lets the card win field by field", () => {
    register([{ id: "general" }]);
    writeCard("general", {
      agentId: "general",
      domain: "support",
      capabilities: ["triage"],
      strengths: "front line",
      antiPatterns: ["deep work"],
    });

    const profile = getAgentProfile("general");
    expect(profile?.domain).toBe("support");
    expect(profile?.capabilities).toEqual(["triage"]);
    expect(profile?.strengths).toBe("front line");
    expect(profile?.antiPatterns).toEqual(["deep work"]);
    // Not restated by the card, so the built-in layer still supplies it.
    expect(profile?.role).toBe("worker");
  });

  it("takes the name from the agent's contact card, never from the card or the built-in", () => {
    register([{ id: "general" }]);
    writeCard("general", { agentId: "general", name: "Reassigned" });

    // No contact card: the id, not the card's name or the built-in's "General".
    expect(getAgentProfile("general")?.name).toBe("general");

    nameAgentsForTests({ general: "Front Desk" });
    clearAgentProfileCache();
    expect(getAgentProfile("general")?.name).toBe("Front Desk");
  });

  it("gives a card-only agent every required field", () => {
    register([{ id: "scout" }]);
    nameAgentsForTests({ scout: "Scout" });
    writeCard("scout", {
      agentId: "scout",
      name: "Scout",
      domain: "research",
      role: "worker",
      capabilities: ["search"],
      strengths: "finds things",
      antiPatterns: [],
    });

    expect(getAgentProfile("scout")).toMatchObject({
      agentId: "scout",
      name: "Scout",
      domain: "research",
      role: "worker",
      capabilities: ["search"],
    });
  });

  it("defaults a card that names no role or domain", () => {
    register([{ id: "scout" }]);
    writeCard("scout", { agentId: "scout", name: "Scout" });

    expect(getAgentProfile("scout")).toMatchObject({
      domain: "general",
      role: "worker",
      capabilities: [],
      strengths: "",
      antiPatterns: [],
    });
  });

  it("still routes an agent with neither card nor built-in", () => {
    register([{ id: "scout" }]);
    nameAgentsForTests({ scout: "Scout" });

    expect(getAgentProfile("scout")).toEqual({
      agentId: "scout",
      name: "Scout",
      domain: "general",
      role: "worker",
      capabilities: [],
      strengths: "",
      antiPatterns: [],
    });
  });
});

describe("the model override", () => {
  it("comes from the registration entry, not the card", () => {
    register([{ id: "general", model: { primary: "claude-sonnet-4-5" } }]);

    expect(getAgentProfile("general")?.model).toBe("claude-sonnet-4-5");
  });

  it("is absent when the entry names no model", () => {
    register([{ id: "general" }]);

    expect(getAgentProfile("general")?.model).toBeUndefined();
  });

  it("does not reach an agent with neither card nor built-in", () => {
    // Pinned as it behaves: that branch returns its minimal profile before the
    // model is read.
    register([{ id: "scout", model: { primary: "claude-sonnet-4-5" } }]);

    expect(getAgentProfile("scout")?.model).toBeUndefined();
  });

  it("is never written into the card", async () => {
    register([{ id: "general", model: { primary: "claude-sonnet-4-5" } }]);

    await setPreloadSkills("general", ["web-tools", "fold-api"]);

    expect(readCard("general").model).toBeUndefined();
    expect(readCard("general").preloadSkills).toEqual(["web-tools", "fold-api"]);
  });
});

describe("preloadSkills", () => {
  it("reads the agent's list", () => {
    register([{ id: "general" }]);

    expect(getPreloadSkills("general")).toEqual(["web-tools"]);
  });

  it("returns an empty list for an agent that has none", () => {
    register([{ id: "scout" }]);

    expect(getPreloadSkills("scout")).toEqual([]);
  });

  it("returns an empty list for an unregistered agent", () => {
    register([{ id: "general" }]);

    expect(getPreloadSkills("ghost")).toEqual([]);
  });

  it("persists an override to the card so it survives a restart", async () => {
    register([{ id: "general" }]);

    await setPreloadSkills("general", ["fold-api"]);

    expect(readCard("general").preloadSkills).toEqual(["fold-api"]);
    expect(getPreloadSkills("general")).toEqual(["fold-api"]);
  });

  it("refuses to write a card for the reserved engram agent", async () => {
    register([{ id: "engram" }]);

    await setPreloadSkills("engram", ["anything"]);

    expect(fs.existsSync(path.join(directory, "agents", "engram", "profile.json"))).toBe(false);
  });

  it("writes nothing for an agent that does not exist", async () => {
    register([{ id: "general" }]);

    await setPreloadSkills("ghost", ["anything"]);

    expect(fs.existsSync(path.join(directory, "agents", "ghost", "profile.json"))).toBe(false);
  });

  it("applies only the legacy config entries that carry a list", async () => {
    register([{ id: "general" }, { id: "scout" }]);
    writeCard("scout", { agentId: "scout", name: "Scout" });

    await loadPreloadSkillsFromConfig([
      { id: "general", preloadSkills: ["fold-api"] },
      { id: "scout" },
      { id: "ghost", preloadSkills: ["ignored"] },
    ]);

    expect(getPreloadSkills("general")).toEqual(["fold-api"]);
    expect(readCard("scout").preloadSkills).toBeUndefined();
    expect(fs.existsSync(path.join(directory, "agents", "ghost", "profile.json"))).toBe(false);
  });
});

describe("buildAgentSelectionBlock", () => {
  function selectionFor(allowed: string[], reason?: string): string {
    return buildAgentSelectionBlock(new Set(allowed), reason);
  }

  it("lists only worker-role agents the caller is allowed to see", () => {
    register([{ id: "general" }, { id: "coordinator" }, { id: "passthrough" }, { id: "engram" }]);
    nameAgentsForTests({ general: "General" });

    const block = selectionFor(["general", "coordinator", "passthrough", "engram"]);
    expect(block).toContain("**general** (General):");
    // Non-worker roles never appear, even when allowed.
    expect(block).not.toContain("**coordinator**");
    expect(block).not.toContain("**passthrough**");
    expect(block).not.toContain("**engram**");
  });

  it("drops a worker the caller is not allowed to see", () => {
    register([{ id: "general" }, { id: "main" }]);

    const block = selectionFor(["general"]);
    expect(block).toContain("**general**");
    expect(block).not.toContain("**main**");
  });

  it("tags the agent's model override", () => {
    register([{ id: "general", model: { primary: "claude-sonnet-4-5" } }]);
    nameAgentsForTests({ general: "General" });

    expect(selectionFor(["general"])).toContain("**general** (General) [model: claude-sonnet-4-5]:");
  });

  it("says why the list is empty, in the caller's words when it has them", () => {
    register([{ id: "general" }]);

    expect(selectionFor([])).toContain("(no worker agents are available in this job's Project)");
    expect(selectionFor([], "the Project has no workers")).toContain(
      "the Project has no workers",
    );
  });

  it("always closes with the five selection rules", () => {
    register([{ id: "general" }]);

    const block = selectionFor(["general"]);
    expect(block).toContain("### Agent Selection Rules");
    expect(block).toContain("1. Assign tasks only to agents listed above.");
    expect(block).toContain(
      "3. When multiple agents could fit, prefer the specialist over `general`.",
    );
    expect(block).toContain(
      "4. If no listed agent fits, report the gap instead of guessing another agent id.",
    );
    // #641: the rule the claim enforces is stated where the coordinator picks.
    expect(block).toContain("5. When the job names agents for its work");
    expect(block).toContain("`assignmentReason`");
  });

  it("still renders the rules when the registration authority is unreadable", () => {
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, "{not json\n");

    const block = selectionFor(["general"]);
    expect(block).toContain("(no worker agents are available in this job's Project)");
    expect(block).toContain("### Agent Selection Rules");
  });
});

describe("BUILTIN_PROFILES", () => {
  it("carries the four ids a fresh install provisions plus the two reserved agents", () => {
    expect(BUILTIN_PROFILES.map((profile: AgentProfile) => profile.agentId)).toEqual([
      "main",
      "general",
      "passthrough",
      "flowdown-compiler",
      "engram",
      "coordinator",
    ]);
  });
});
