import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DISCORD_MAX_COMMANDS,
  type DiscordSkillCommandPlan,
  type DiscordSkillCommandSpec,
  decideSkillCommands,
  readSkillCommandPlan,
  refreshDiscordSkillCommands,
  registeredSkillCommands,
  sameSkillCommandDecision,
  skillCommandPlanPath,
  writeSkillCommandPlan,
} from "./skill-command-plan.js";

/**
 * Discord's skill commands, decided off the start path (#882).
 *
 * The provider listed every agent's skills on its start path, synchronously:
 * 2.3 s holding the event loop during ai.host.example.com's boot, to find 197 commands
 * against Discord's 100 and throw the 161 skill commands away. The start path
 * now registers the set the last boot decided; after the boot the skills are
 * listed in slices, and Discord's commands are rebuilt only when that
 * decision changes.
 */

function skill(name: string): DiscordSkillCommandSpec {
  return { name, skillName: name.replace(/_/g, "-"), description: `${name} does a thing` };
}

function skills(count: number): DiscordSkillCommandSpec[] {
  return Array.from({ length: count }, (_, i) => skill(`skill_${String(i).padStart(3, "0")}`));
}

function plan(skillCommands: DiscordSkillCommandSpec[] | null): DiscordSkillCommandPlan {
  return {
    version: 1,
    skillCommands,
    skillCount: skillCommands?.length ?? 161,
    baseCount: 36,
    decidedAt: "2026-09-28T00:00:00.000Z",
  };
}

let stateDir: string;
const saved: Record<string, string | undefined> = {};
const STATE_KEYS = ["EASY_STATE_DIR", "OPENCLAW_STATE_DIR"] as const;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-skill-plan-"));
  for (const key of STATE_KEYS) {
    saved[key] = process.env[key];
    process.env[key] = stateDir;
  }
});

afterEach(() => {
  for (const key of STATE_KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the registration rule", () => {
  it("registers every skill command when all of them fit beside the base set, and none when they do not", () => {
    const fits = skills(DISCORD_MAX_COMMANDS - 36);
    expect(decideSkillCommands(36, fits)).toEqual(fits);
    expect(decideSkillCommands(36, skills(DISCORD_MAX_COMMANDS - 35))).toBeNull();
    // ai.host.example.com: 36 base commands and 161 skills.
    expect(decideSkillCommands(36, skills(161))).toBeNull();
    expect(decideSkillCommands(36, [])).toEqual([]);
  });

  it("compares decisions whatever order the skills were listed in", () => {
    const [a, b] = [skill("alpha"), skill("beta")];
    expect(sameSkillCommandDecision([a, b], [b, a])).toBe(true);
    expect(sameSkillCommandDecision([a], [a, b])).toBe(false);
    expect(sameSkillCommandDecision([a], [{ ...a, description: "changed" }])).toBe(false);
    expect(sameSkillCommandDecision(null, null)).toBe(true);
    expect(sameSkillCommandDecision(null, [])).toBe(false);
  });

  it("starts from no skill commands without a plan or with one that did not fit", () => {
    expect(registeredSkillCommands(null)).toEqual([]);
    expect(registeredSkillCommands(plan(null))).toEqual([]);
    expect(registeredSkillCommands(plan([skill("alpha")]))).toEqual([skill("alpha")]);
  });
});

describe("the saved plan", () => {
  it("round-trips under the state dir, per account", async () => {
    await writeSkillCommandPlan("default", plan([skill("alpha")]));
    expect(skillCommandPlanPath("default")).toBe(path.join(stateDir, "discord", "skill-commands.default.json"));
    await expect(readSkillCommandPlan("default")).resolves.toEqual(plan([skill("alpha")]));
    await expect(readSkillCommandPlan("other")).resolves.toBeNull();
  });

  it("reads anything that is not a plan as no plan", async () => {
    fs.mkdirSync(path.join(stateDir, "discord"), { recursive: true });
    fs.writeFileSync(skillCommandPlanPath("default"), "{not json");
    await expect(readSkillCommandPlan("default")).resolves.toBeNull();
    fs.writeFileSync(skillCommandPlanPath("default"), JSON.stringify({ version: 2, skillCommands: [] }));
    await expect(readSkillCommandPlan("default")).resolves.toBeNull();
  });
});

describe("the pass after the boot", () => {
  function harness(listed: DiscordSkillCommandSpec[], startupPlan: DiscordSkillCommandPlan | null) {
    const order: string[] = [];
    let releaseBoot: () => void = () => {};
    const booted = new Promise<void>((resolve) => (releaseBoot = resolve));
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const apply = vi.fn(async (_skillCommands: DiscordSkillCommandSpec[]) => {
      order.push("apply");
    });
    const listSkillCommands = vi.fn(async () => {
      order.push("list");
      return listed;
    });
    let stopped = false;
    const pass = refreshDiscordSkillCommands({
      accountId: "default",
      cfg: {},
      runtime: runtime as never,
      baseCount: 36,
      startupPlan,
      isStopped: () => stopped,
      apply,
      waitForBoot: async () => {
        order.push("wait");
        await booted;
      },
      listSkillCommands: listSkillCommands as never,
    });
    return {
      pass,
      order,
      runtime,
      apply,
      listSkillCommands,
      releaseBoot,
      stop: () => {
        stopped = true;
      },
    };
  }

  it("lists nothing until the boot window has cleared", async () => {
    const run = harness(skills(3), null);
    await Promise.resolve();
    expect(run.listSkillCommands).not.toHaveBeenCalled();

    run.releaseBoot();
    await run.pass;
    expect(run.order).toEqual(["wait", "list", "apply"]);
  });

  it("over the limit with no plan yet: says so, saves the decision and deploys /skill only", async () => {
    const run = harness(skills(161), null);
    run.releaseBoot();
    await run.pass;

    expect(run.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("197 commands exceeds limit; removing per-skill commands and keeping /skill."),
    );
    expect(run.apply).toHaveBeenCalledWith([]);
    await expect(readSkillCommandPlan("default")).resolves.toMatchObject({ skillCommands: null, skillCount: 161 });
  });

  it("changes nothing on Discord when the decision matches the plan the start path registered", async () => {
    const overLimit = harness(skills(161), plan(null));
    overLimit.releaseBoot();
    await overLimit.pass;
    expect(overLimit.apply).not.toHaveBeenCalled();

    const fitting = harness([skill("beta"), skill("alpha")], plan([skill("alpha"), skill("beta")]));
    fitting.releaseBoot();
    await fitting.pass;
    expect(fitting.apply).not.toHaveBeenCalled();
    // Nothing rewritten either.
    expect(fs.existsSync(skillCommandPlanPath("default"))).toBe(false);
  });

  it("rebuilds with the new set when the skills changed, and saves it for the next start", async () => {
    const run = harness([skill("alpha"), skill("gamma")], plan([skill("alpha"), skill("beta")]));
    run.releaseBoot();
    await run.pass;

    expect(run.apply).toHaveBeenCalledWith([skill("alpha"), skill("gamma")]);
    await expect(readSkillCommandPlan("default")).resolves.toMatchObject({
      skillCommands: [skill("alpha"), skill("gamma")],
    });
  });

  it("does nothing once the provider has stopped", async () => {
    const run = harness(skills(3), null);
    run.stop();
    run.releaseBoot();
    await run.pass;
    expect(run.listSkillCommands).not.toHaveBeenCalled();
    expect(run.apply).not.toHaveBeenCalled();
  });

  it("reports a failure and leaves the start path's set in place", async () => {
    const run = harness(skills(3), null);
    run.listSkillCommands.mockRejectedValueOnce(new Error("skills unreadable"));
    run.releaseBoot();
    await expect(run.pass).resolves.toBeUndefined();
    expect(run.apply).not.toHaveBeenCalled();
    expect(run.runtime.error).toHaveBeenCalledWith(expect.stringContaining("skills unreadable"));
  });
});
