import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../../config/io.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  deleteProjectLink,
  getProjectLink,
  projectMembershipSet,
} from "../../projects/store.js";
import { HARNESS_WITHOUT_TOOLS } from "../agent-profiles/layers.js";
import { readAgentProfileRow, recordChosenAgentProfile, recordGuessedAgentProfile } from "../agent-profiles/store.js";
import { genericProfileStrengths, readAgentProfile, writeAgentProfile } from "../agent-registry.js";
import { systemAgentRefusal } from "../policy/system-agents.js";
import { getAgentToolConfig, loadToolConfigCache, setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { ensureAgentWorkspace } from "../workspace.js";
import { DEFAULT_HARNESS_INSTRUCTIONS } from "./home.js";
import { scopeOf } from "./scope.js";
import {
  checkRegisteredSeed,
  seededHarnessAgentDescription,
  seededHarnessAgentEntry,
  seededHarnessAgentName,
  settleSeededHarnessAgent,
} from "./seed.js";
import { SEEDED_HARNESS_AGENTS, type SeededHarnessAgent } from "./seeded.js";
import { defaultAgentHarnessRow, getAgentHarness, setAgentHarness } from "./store.js";

/**
 * `claude` and `codex` are seeded as harness agents every instance has, and a
 * seeded agent coming back keeps what the operator set on it. An agent of the
 * id that somebody made as an ordinary agent is not turned into one.
 */

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const CLAUDE: SeededHarnessAgent = { agentId: "claude", harness: "claude" };
const CODEX: SeededHarnessAgent = { agentId: "codex", harness: "codex" };

let stateDir = "";
const savedEnv = new Map<string, string | undefined>();
let lines: string[] = [];
const log = { info: (msg: string) => lines.push(msg), warn: (msg: string) => lines.push(`WARN ${msg}`) };

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-seed-"));
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_HOME = path.join(stateDir, "home");
  fs.writeFileSync(path.join(stateDir, "1p.json"), `${JSON.stringify({ agents: { list: [{ id: "main" }] } })}\n`);
  clearConfigCache();
  clearConfigSnapshotCache();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(":memory:");
  loadToolConfigCache();
  lines = [];
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(stateDir, { recursive: true, force: true });
  clearConfigCache();
  clearConfigSnapshotCache();
  loadToolConfigCache();
});

describe("the seeded harness agents", () => {
  it("are claude on Claude Code and codex on Codex, named for their harness", () => {
    expect(SEEDED_HARNESS_AGENTS).toEqual([CLAUDE, CODEX]);
    expect(seededHarnessAgentName(CLAUDE)).toBe("Claude Code");
    expect(seededHarnessAgentName(CODEX)).toBe("Codex");
  });

  it("are registered with the harness profile's tools: nothing the harness does itself", () => {
    const entry = seededHarnessAgentEntry(CLAUDE, { workspace: "/w/claude", agentDir: "/s/agents/claude" });
    expect(entry).toMatchObject({ id: "claude", workspace: "/w/claude", agentDir: "/s/agents/claude", skills: [] });
    const tools = entry.tools as { alsoAllow?: string[]; deny?: string[] };
    for (const name of HARNESS_WITHOUT_TOOLS) {
      expect(tools.alsoAllow ?? [], name).not.toContain(name);
      expect(tools.deny, name).toContain(name);
    }
    expect(tools.alsoAllow).toEqual(expect.arrayContaining(["teammate", "teammate_send"]));
  });

  it("start with a home, a chosen harness profile, its tool override and the default harness row", async () => {
    await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);
    expect(fs.readFileSync(path.join(playerOneWorkspaceDir("claude"), "AGENTS.md"), "utf8")).toBe(
      DEFAULT_HARNESS_INSTRUCTIONS,
    );
    expect(readAgentProfileRow("claude")).toEqual({ agentId: "claude", profile: "harness", provenance: "chosen" });
    expect(getAgentHarness("claude")).toEqual(defaultAgentHarnessRow("claude", "claude"));
    // What it may change starts at its folder, never read-only (Frank's ruling, 21 Nov 2026).
    expect(scopeOf(defaultAgentHarnessRow("claude", "claude"))).toBe("folder");
    expect(getAgentToolConfig("claude")).toMatchObject({ group: "worker" });
    expect(getAgentToolConfig("claude")?.deny).toEqual(expect.arrayContaining(["exec", "read", "web_fetch"]));
    expect(lines.filter((line) => line.startsWith("WARN"))).toEqual([]);
  });

  // Frank, 21 Nov 2026: AGENTS.md and ROLE.md "should be able to be blanked and customised and not overwritten by any of our methods".
  it("seed the home once: a blanked AGENTS.md stays blank and a removed one stays removed, across a boot and a turn", async () => {
    await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);
    await settleSeededHarnessAgent(CODEX, playerOneWorkspaceDir("codex"), log);
    const claude = path.join(playerOneWorkspaceDir("claude"), "AGENTS.md");
    const codex = path.join(playerOneWorkspaceDir("codex"), "AGENTS.md");
    fs.writeFileSync(claude, "");
    fs.rmSync(codex);

    // A boot: each comes back after its registration went missing, then the pass over registered seeds.
    for (const seed of [CLAUDE, CODEX]) {
      await settleSeededHarnessAgent(seed, playerOneWorkspaceDir(seed.agentId), log);
      await checkRegisteredSeed(seed, log);
    }
    // A turn of each.
    for (const seed of [CLAUDE, CODEX]) {
      await ensureAgentWorkspace({
        dir: playerOneWorkspaceDir(seed.agentId),
        ensureBootstrapFiles: true,
        agentId: seed.agentId,
      });
    }

    expect(fs.readFileSync(claude, "utf8")).toBe("");
    expect(fs.existsSync(codex)).toBe(false);
  });

  // Frank, 21 Nov 2026: they join every project the way General does, once.
  it("join every project there is when first seeded, and not again when they come back", async () => {
    const testing = createProject({ name: "Testing" });
    expect(projectMembershipSet(testing.id, "agent").has("codex")).toBe(false);
    await settleSeededHarnessAgent(CODEX, playerOneWorkspaceDir("codex"), log);
    expect(getProjectLink(testing.id, "agent", "codex")?.access).toBe("use");
    expect(projectMembershipSet(DEFAULT_PROJECT_ID, "agent").has("codex")).toBe(true);

    // The project removes it; the agent's registration goes missing for a boot and it comes back.
    expect(deleteProjectLink(testing.id, "agent", "codex")).toBe(true);
    await settleSeededHarnessAgent(CODEX, playerOneWorkspaceDir("codex"), log);
    expect(projectMembershipSet(testing.id, "agent").has("codex")).toBe(false);
  });

  it("coming back keep the operator's harness row, tool override and instructions", async () => {
    await recordChosenAgentProfile({ agentId: "codex", profile: "harness" });
    await setAgentHarness({
      ...defaultAgentHarnessRow("codex", "codex"),
      routingProfile: "gpt-coding",
      model: "gpt-5.5",
    });
    await setAgentToolConfig("codex", { group: "worker", deny: ["exec", "decide"] });
    fs.mkdirSync(playerOneWorkspaceDir("codex"), { recursive: true });
    fs.writeFileSync(path.join(playerOneWorkspaceDir("codex"), "AGENTS.md"), "# Quill\n");

    await settleSeededHarnessAgent(CODEX, playerOneWorkspaceDir("codex"), log);

    expect(getAgentHarness("codex")).toMatchObject({ routingProfile: "gpt-coding", model: "gpt-5.5" });
    expect(getAgentToolConfig("codex")?.deny?.toSorted()).toEqual(["decide", "exec"]);
    expect(fs.readFileSync(path.join(playerOneWorkspaceDir("codex"), "AGENTS.md"), "utf8")).toBe("# Quill\n");
  });

  it("get a missing harness row back on a later boot, and are kept as the seeded agent, picture and all", async () => {
    await recordChosenAgentProfile({ agentId: "claude", profile: "harness" });
    expect(await checkRegisteredSeed(CLAUDE, log)).toBe(true);
    expect(getAgentHarness("claude")).toEqual(defaultAgentHarnessRow("claude", "claude"));
    expect(getAgentHarness("claude")).toMatchObject({ reach: "folder", readOnly: false });
    expect(await checkRegisteredSeed(CLAUDE, log)).toBe(true);
  });

  // The boot keeps a seeded agent's picture only when this is true (`registry/provision.ts`).
  it("leave an ordinary agent of the id as it is, its picture included, and say so", async () => {
    await recordGuessedAgentProfile({ agentId: "claude", profile: "worker" });
    expect(await checkRegisteredSeed(CLAUDE, log)).toBe(false);
    expect(getAgentHarness("claude")).toBeUndefined();
    expect(readAgentProfileRow("claude")).toMatchObject({ profile: "worker" });
    expect(lines).toEqual([expect.stringContaining("evt=seeded-harness-id-taken agent=claude")]);
  });

  it("cannot be deleted or made the main agent, through the refusal every door reads", () => {
    for (const { agentId } of SEEDED_HARNESS_AGENTS) {
      expect(systemAgentRefusal(agentId, "delete")).toMatchObject({
        error: "protected_system_agent",
        message: expect.stringContaining("cannot be deleted"),
      });
      expect(systemAgentRefusal(agentId, "make_main")?.message).toContain("cannot be made the main agent");
    }
    expect(systemAgentRefusal("robin", "delete")).toBeNull();
  });
});

describe("a seeded agent's description", () => {
  const strengthsOf = (agentId: string) => readAgentProfile(agentId)?.strengths;
  const RETIRED = (name: string) => `Coding agent on ${name}: give it a task and it works in its own folder.`;

  async function registered(seed: SeededHarnessAgent) {
    await recordChosenAgentProfile({ agentId: seed.agentId, profile: "harness" });
    await setAgentHarness(defaultAgentHarnessRow(seed.agentId, seed.harness));
  }

  it("is what its harness is, from the canon's definition, so each says its own", () => {
    expect(seededHarnessAgentDescription(CLAUDE)).toBe(harnessDefinition("claude").description);
    expect(seededHarnessAgentDescription(CODEX)).toBe(harnessDefinition("codex").description);
    expect(seededHarnessAgentDescription(CLAUDE)).not.toBe(seededHarnessAgentDescription(CODEX));
  });

  it("is set when the agent is first seeded, in place of the generic line", async () => {
    await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);

    expect(strengthsOf("claude")).toBe(seededHarnessAgentDescription(CLAUDE));
    expect(strengthsOf("claude")).not.toBe(genericProfileStrengths("general"));
    expect(lines.filter((line) => line.startsWith("WARN"))).toEqual([]);
  });

  it("replaces the generic line an earlier boot wrote, and keeps the rest of the profile", async () => {
    await registered(CODEX);
    await writeAgentProfile({
      agentId: "codex",
      domain: "general",
      role: "worker",
      capabilities: ["general-specialist"],
      strengths: genericProfileStrengths("general"),
      searchKeywords: ["review"],
      antiPatterns: [],
      preloadSkills: [],
    });

    expect(await checkRegisteredSeed(CODEX, log)).toBe(true);

    expect(strengthsOf("codex")).toBe(seededHarnessAgentDescription(CODEX));
    expect(readAgentProfile("codex")).toMatchObject({ domain: "general", role: "worker", searchKeywords: ["review"] });
  });

  it("replaces the description an earlier build gave, while it is still that text", async () => {
    await registered(CLAUDE);
    await writeAgentProfile({ agentId: "claude", domain: "general", strengths: RETIRED("Claude Code") });

    await checkRegisteredSeed(CLAUDE, log);

    expect(strengthsOf("claude")).toBe(seededHarnessAgentDescription(CLAUDE));
  });

  it("never replaces what a person wrote, across a boot, even words close to a default", async () => {
    await registered(CLAUDE);
    for (const text of [
      "Reviews pull requests for the payments team.",
      `${RETIRED("Claude Code")} Also reviews our docs.`,
      RETIRED("Codex"),
      `${genericProfileStrengths("general")} `,
    ]) {
      await writeAgentProfile({ agentId: "claude", strengths: text });

      await checkRegisteredSeed(CLAUDE, log);
      await settleSeededHarnessAgent(CLAUDE, playerOneWorkspaceDir("claude"), log);

      expect(strengthsOf("claude"), text).toBe(text);
    }
  });

  it("sets once: after it is set, a person's edit or blank stays", async () => {
    await registered(CLAUDE);
    await writeAgentProfile({ agentId: "claude", strengths: genericProfileStrengths("general") });
    await checkRegisteredSeed(CLAUDE, log);
    expect(strengthsOf("claude")).toBe(seededHarnessAgentDescription(CLAUDE));

    await writeAgentProfile({ agentId: "claude", strengths: "" });
    await checkRegisteredSeed(CLAUDE, log);
    expect(strengthsOf("claude")).toBe("");

    await writeAgentProfile({ agentId: "claude", strengths: "Our payments reviewer." });
    await checkRegisteredSeed(CLAUDE, log);
    expect(strengthsOf("claude")).toBe("Our payments reviewer.");
  });

  it("is not written again when it is already there", async () => {
    await registered(CLAUDE);
    await checkRegisteredSeed(CLAUDE, log);
    const file = path.join(stateDir, "agents", "claude", "profile.json");
    const first = fs.statSync(file).mtimeMs;
    lines = [];

    await checkRegisteredSeed(CLAUDE, log);

    expect(fs.statSync(file).mtimeMs).toBe(first);
    expect(lines.filter((line) => line.includes("was given"))).toEqual([]);
  });

  it("is not given to an ordinary agent that took the seeded id", async () => {
    await recordGuessedAgentProfile({ agentId: "claude", profile: "worker" });

    expect(await checkRegisteredSeed(CLAUDE, log)).toBe(false);

    expect(readAgentProfile("claude")).toBeNull();
  });

  it("leaves the generic line one wording for the boot, a new agent and the seed", () => {
    expect(genericProfileStrengths("general")).toBe("Specialist in general tasks.");
    expect(genericProfileStrengths("finance")).toBe("Specialist in finance tasks.");
  });
});
