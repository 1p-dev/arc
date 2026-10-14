/**
 * `site_admin update_agent` refuses a `skills` name that resolves to nothing,
 * as agent_create does (#899), in a single op and in a batch, and writes
 * nothing. A name the agent already declares is not asked about, so an edit to
 * the rest of the list, including one that removes a stale name, still goes
 * through.
 *
 * Real resolver over a temporary config home, and a real config file: the
 * refusal comes before the write, so no writer is stubbed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlayerOneManagedSkillsDir } from "../../canon/paths.js";
import { captureEnv, playerOneEnvNamesToClear } from "../../test-utils/env.js";
import { createSiteAdminTool, unresolvedAddedSkills } from "./site-admin.js";

const envKeys = [
  "HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  ...playerOneEnvNamesToClear("PLAYER_ONE_HOME"),
  ...playerOneEnvNamesToClear("PLAYER_ONE_CONFIG_DIR"),
  ...playerOneEnvNamesToClear("PLAYER_ONE_AGENT_FILES"),
];

let envSnapshot: ReturnType<typeof captureEnv>;
let root: string;
let configPath: string;

function writeSkill(dir: string, name: string): void {
  fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\n`);
}

function config(): Record<string, any> {
  return {
    agents: {
      list: [
        { id: "main", default: true, workspace: path.join(root, "ws-main") },
        {
          id: "analyst",
          workspace: path.join(root, "ws-analyst"),
          skills: ["job-worker", "job-worker-analytics"],
        },
      ],
    },
  };
}

function json(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}");
}

beforeEach(() => {
  envSnapshot = captureEnv(envKeys);
  for (const key of envKeys) {
    delete process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "site-admin-skills-"));
  process.env.HOME = path.join(root, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  configPath = path.join(process.env.PLAYER_ONE_STATE_DIR, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  fs.writeFileSync(configPath, `${JSON.stringify(config(), null, 2)}\n`);
  const managed = resolvePlayerOneManagedSkillsDir();
  writeSkill(managed, "job-worker");
  writeSkill(managed, "web-tools");
});

afterEach(() => {
  envSnapshot.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("unresolvedAddedSkills", () => {
  it("names a new skills entry that resolves nowhere", async () => {
    expect(
      await unresolvedAddedSkills(config(), "analyst", {
        skills: ["job-worker", "web-tools", "skill-catalogue-worker"],
      }),
    ).toEqual(["skill-catalogue-worker"]);
    expect(await unresolvedAddedSkills(config(), "analyst", { "skills.2": "job-worker-sales" })).toEqual([
      "job-worker-sales",
    ]);
  });

  it("does not ask about a name the agent already declares, or a write that sets no skills", async () => {
    // Removing web-tools while the stale job-worker-analytics stays: allowed.
    expect(await unresolvedAddedSkills(config(), "analyst", { skills: ["job-worker-analytics"] })).toEqual([]);
    expect(await unresolvedAddedSkills(config(), "analyst", { name: "Ada" })).toEqual([]);
  });
});

describe("site_admin update_agent", () => {
  it("refuses a skills write with a name that resolves nowhere, and writes nothing", async () => {
    const before = fs.readFileSync(configPath, "utf8");

    const result = json(
      await createSiteAdminTool().execute("call", {
        action: "update_agent",
        agentId: "analyst",
        updates: { skills: ["job-worker", "job-worker-marketing"] },
      }),
    );

    expect(result).toMatchObject({ error: "unresolved_skills", unresolved: ["job-worker-marketing"] });
    expect(String(result.message)).toContain("job-worker-marketing");
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });

  it("refuses the whole batch when one op adds such a name", async () => {
    const before = fs.readFileSync(configPath, "utf8");

    const result = json(
      await createSiteAdminTool().execute("call", {
        action: "batch",
        ops: [
          { action: "update_agent", agentId: "main", updates: { name: "Main" } },
          { action: "update_agent", agentId: "analyst", updates: { skills: ["nope-skill"] } },
        ],
      }),
    );

    expect(result).toMatchObject({ error: "unresolved_skills", unresolved: ["nope-skill"] });
    expect(String(result.message)).toMatch(/^ops\[1\]: /);
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });
});
