/**
 * The boot migration that rewrites stale skill names on existing agents (#899),
 * driven through the common runner exactly as startup drives it, against real
 * files: the agents' registration files, their profiles and plugin-state.json
 * under a temporary state dir, operator skills under a temporary config home,
 * and the real bundle this source tree ships.
 *
 * What it must do: a derived `job-worker-<domain>` that nothing carries becomes
 * `job-worker`, a renamed skill becomes its current name, one log line per
 * changed agent. What it must not: touch a name that resolves anywhere the
 * agent could still load it, or a name that is merely unknown.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlayerOneCustomSkillsDir } from "../canon/paths.js";
import { clearConfigCache, clearConfigSnapshotCache, clearRuntimeConfigSnapshot } from "../config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { captureEnv, playerOneEnvNamesToClear } from "../test-utils/env.js";
import {
  AGENT_SKILL_REFERENCES_MIGRATION_ID,
  migration,
  planAgentSkillReferences,
} from "./2026-09-30-agent-skill-references.js";
import { PLAYER_ONE_MIGRATIONS, playerOneMigrationMarkerKey, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_DISABLE_CONFIG_CACHE",
  ...playerOneEnvNamesToClear("PLAYER_ONE_HOME"),
  ...playerOneEnvNamesToClear("PLAYER_ONE_CONFIG_DIR"),
  ...playerOneEnvNamesToClear("PLAYER_ONE_TEST_FAST"),
  ...playerOneEnvNamesToClear("PLAYER_ONE_AGENT_FILES"),
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let stateDir: string;
let workspacesDir: string;
let lines: string[];
const log: PlayerOneMigrationLogger = {
  info: (line) => lines.push(line),
  warn: (line) => lines.push(`warn: ${line}`),
};

const boot = () => runPlayerOneMigrations({ migrations: [migration], log });
/** This migration's own lines; the runner logs its outcome beside them. */
const changeLines = () => lines.filter((line) => line.startsWith("agent-skill-references:"));
const marked = () =>
  Boolean(
    getPlayerOneDb()
      .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(AGENT_SKILL_REFERENCES_MIGRATION_ID)),
  );

function writeSkill(dir: string, name: string, frontmatterName = name): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${frontmatterName}\ndescription: fixture.\n---\n`);
}

function workspaceOf(id: string): string {
  return path.join(workspacesDir, id);
}

function writeAgent(id: string, skills: string[], preloadSkills?: string[]): void {
  const dir = path.join(stateDir, "agents", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(workspaceOf(id), { recursive: true });
  const agent = { id, name: id, workspace: workspaceOf(id), skills };
  fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent }, null, 2)}\n`);
  if (preloadSkills) {
    const profile = { agentId: id, name: id, domain: "x", role: "worker", strengths: "", preloadSkills };
    fs.writeFileSync(path.join(dir, "profile.json"), `${JSON.stringify(profile, null, 2)}\n`);
  }
}

function writePromptConfig(id: string, skills: { forceLoaded: string[]; hinted: string[] }): void {
  const config = { version: 2, basePrompt: { mode: "custom" }, skills };
  fs.writeFileSync(path.join(workspaceOf(id), "prompt-config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

const readPromptConfig = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(workspaceOf(id), "prompt-config.json"), "utf8"));
const readAgentSkills = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(stateDir, "agents", id, "agent.json"), "utf8")).agent.skills;
const readProfile = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(stateDir, "agents", id, "profile.json"), "utf8"));
const readStatePreload = () =>
  JSON.parse(fs.readFileSync(path.join(stateDir, "plugin-state.json"), "utf8")).preloadSkills;

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-skill-references-"));
  stateDir = path.join(root, "state");
  workspacesDir = path.join(root, "workspaces");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(root, "home"), { recursive: true });
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
  // As shipped: agents live in their own files (vitest's default is off).
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, `${JSON.stringify({ agents: { defaults: {} } }, null, 2)}\n`);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  closePlayerOneDb();
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closePlayerOneDb();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("2026-09-30-agent-skill-references", () => {
  it("is registered with the common runner", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(AGENT_SKILL_REFERENCES_MIGRATION_ID);
  });

  it("rewrites the stale names in every store, one line per changed agent, and verifies", () => {
    // A forged agent from a pack whose domain ships no variant.
    writeAgent("analyst", ["travel-core", "job-worker", "job-worker-analytics"], ["job-worker-analytics"]);
    // The debugger as it used to be provisioned.
    writeAgent("debugger", ["job-debugger", "skill-catalogue-worker"]);
    // A renamed skill in a profile.
    writeAgent("helper", ["job-worker"], ["agent-security", "job-worker"]);
    fs.writeFileSync(
      path.join(stateDir, "plugin-state.json"),
      `${JSON.stringify({ preloadSkills: { analyst: ["job-worker-analytics"], helper: ["job-worker"] }, other: 1 }, null, 2)}\n`,
    );

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: AGENT_SKILL_REFERENCES_MIGRATION_ID, outcome: "ran", verified: true }),
    ]);
    expect(marked()).toBe(true);
    expect(readAgentSkills("analyst")).toEqual(["travel-core", "job-worker"]);
    expect(readProfile("analyst").preloadSkills).toEqual(["job-worker"]);
    expect(readProfile("analyst").domain).toBe("x");
    expect(readAgentSkills("debugger")).toEqual(["job-debugger", "skill-catalogue"]);
    expect(readProfile("helper").preloadSkills).toEqual(["nano-agent-security", "job-worker"]);
    expect(readStatePreload()).toEqual({ analyst: ["job-worker"], helper: ["job-worker"] });
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "plugin-state.json"), "utf8")).other).toBe(1);

    expect(changeLines()).toHaveLength(3);
    expect(changeLines()).toContain(
      "agent-skill-references: 'analyst': job-worker-analytics -> job-worker (agent.json skills; profile.json preloadSkills; plugin-state.json preloadSkills)",
    );
    expect(changeLines()).toContain(
      "agent-skill-references: 'debugger': skill-catalogue-worker -> skill-catalogue (agent.json skills)",
    );
    expect(changeLines()).toContain(
      "agent-skill-references: 'helper': agent-security -> nano-agent-security (profile.json preloadSkills)",
    );
  });

  it("rewrites the prompt-config tiers by the same rule, and leaves the boot strip its own names", () => {
    writeAgent("analyst", ["job-worker"]);
    writePromptConfig("analyst", {
      // agent-security is the strip's (DEPRECATED_FORCE_LOADED_SKILLS): left for it.
      forceLoaded: ["analytics-core", "job-worker-analytics", "agent-security"],
      // job-worker-analytics would become job-worker, which is force-loaded now:
      // dropped from the hints. sidecar is the worker strip's. nano-handoff is
      // renamed. An unknown name is not provably stale.
      hinted: ["job-worker-analytics", "sidecar", "nano-handoff", "unknown-hint"],
    });
    writeSkill(path.join(workspaceOf("analyst"), "skills"), "analytics-core");

    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: AGENT_SKILL_REFERENCES_MIGRATION_ID, outcome: "ran", verified: true }),
    ]);
    const after = readPromptConfig("analyst");
    expect(after.skills).toEqual({
      forceLoaded: ["analytics-core", "job-worker", "agent-security"],
      hinted: ["sidecar", "nano-delegate", "unknown-hint"],
    });
    expect(after.version).toBe(2);
    expect(after.basePrompt).toEqual({ mode: "custom" });
    expect(changeLines()).toEqual([
      "agent-skill-references: 'analyst': job-worker-analytics -> job-worker, nano-handoff -> nano-delegate (prompt-config.json forceLoaded; prompt-config.json hinted)",
    ]);
  });

  it("never writes a rename into a tier that rejects the new name", () => {
    // job-triage's successor, work-router, is deprecated from force-loading:
    // the rename is not written there, though the name is left unresolved.
    writeAgent("router", ["job-worker"]);
    writePromptConfig("router", { forceLoaded: ["job-triage"], hinted: ["context-search"] });

    expect(planAgentSkillReferences()).toEqual([]);
  });

  it("leaves every name that still resolves, and every name it cannot prove stale", () => {
    // Shipped in the bundle.
    writeAgent("coder", ["job-worker", "job-worker-code"], ["job-worker-code"]);
    // The operator's own custom skill under a derived name.
    writeSkill(resolvePlayerOneCustomSkillsDir(), "job-worker-marketing");
    writeAgent("marketer", ["job-worker", "job-worker-marketing"]);
    writePromptConfig("marketer", { forceLoaded: ["job-worker-marketing"], hinted: ["job-worker-marketing"] });
    // A skill in the agent's own workspace, found by its frontmatter name.
    writeAgent("counsel", ["job-worker", "job-worker-legal"]);
    writeSkill(path.join(workspaceOf("counsel"), "skills"), "legal", "job-worker-legal");
    // An operator skill that happens to carry a retired name.
    writeSkill(resolvePlayerOneCustomSkillsDir(), "troubleshooting");
    writeAgent("fixer", ["troubleshooting"]);
    // Unknown, but not one of the two families this migration may rewrite.
    writeAgent("mystery", ["some-skill-nobody-has"]);
    const before = ["coder", "marketer", "counsel", "fixer", "mystery"].map((id) => readAgentSkills(id));

    expect(planAgentSkillReferences()).toEqual([]);
    const summary = boot();

    expect(summary.results).toEqual([
      expect.objectContaining({ id: AGENT_SKILL_REFERENCES_MIGRATION_ID, outcome: "adopted" }),
    ]);
    expect(["coder", "marketer", "counsel", "fixer", "mystery"].map((id) => readAgentSkills(id))).toEqual(before);
    expect(readProfile("coder").preloadSkills).toEqual(["job-worker-code"]);
    expect(readPromptConfig("marketer").skills).toEqual({
      forceLoaded: ["job-worker-marketing"],
      hinted: ["job-worker-marketing"],
    });
    expect(changeLines()).toEqual([]);
  });

  it("runs once: a second boot changes nothing", () => {
    writeAgent("analyst", ["job-worker", "job-worker-analytics"], ["job-worker-analytics"]);
    boot();
    const agentBytes = fs.readFileSync(path.join(stateDir, "agents", "analyst", "agent.json"), "utf8");
    lines = [];

    // Even a stale name written after the migration is not its to rewrite.
    writeAgent("late", ["job-worker-late"]);
    const second = boot();

    expect(second.results.map((result) => result.outcome)).toEqual(["already-marked"]);
    expect(fs.readFileSync(path.join(stateDir, "agents", "analyst", "agent.json"), "utf8")).toBe(agentBytes);
    expect(readAgentSkills("late")).toEqual(["job-worker-late"]);
    expect(changeLines()).toEqual([]);
  });
});
