import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");

describe("work router surface", () => {
  it("keeps the detailed router searchable beside the execution-shape gate", () => {
    // The gate left the base prompt (nano-common-router) on 2026-11-07 for a
    // searchable skill, and work-router joined the searchable library on
    // 2026-11-08 (Frank) so the hydrated search inlines it in the same call
    // that attaches job_create; the gate still names it.
    const gate = readFileSync(join(root, "runtime/assets/skills/execution-shape-gate/SKILL.md"), "utf8");
    const map = readFileSync(join(root, "runtime/assets/skills/common-router/SKILL.md"), "utf8");
    const nano = readFileSync(join(root, "runtime/assets/skill-data/nano-common-router/SKILL.md"), "utf8");
    const router = readFileSync(join(root, "runtime/assets/skills/work-router/SKILL.md"), "utf8");
    const schedule = readFileSync(join(root, "runtime/assets/skills/schedule-router/SKILL.md"), "utf8");

    expect(existsSync(join(root, "runtime/assets/skills/work-router/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "runtime/assets/skill-data/work-router/SKILL.md"))).toBe(false);
    expect(router).toMatch(/^\s+summary: ".+"$/m);
    // A nano skill is the base prompt, never a parent (operator ruling
    // 2026-09-16); the child relationship is the skill-data location above.
    expect(router).not.toMatch(/^parent:/m);
    expect(router).toContain("tier: deferred");
    expect(router).not.toContain("The single entry point for all work routing");
    expect(router).not.toContain("Every work request passes through here");

    expect(gate).toMatch(/^name: execution-shape-gate$/m);
    expect(gate).toMatch(/^\s+summary: ".*\bwork-router\b.*"$/m);
    expect(gate).toContain("Moved from the base prompt (nano-common-router) on 2026-11-07.");
    expect(gate).toContain("Do not load `work-router` solely");
    expect(gate).toContain("Apply this execution-shape gate before the domain routers");
    // The scheduling line in the map defers to the gate by name.
    expect(map).toContain("matches the `work-router` gate in `execution-shape-gate` first");
    expect(gate).toContain('"Add a null check"');
    expect(gate).toContain('"Remind me every day at 08:30 to check my email" → `schedule-router` only');
    expect(gate).toContain('"Keep an eye on my inbox and tell me only if something is urgent"');
    expect(gate).toContain('"I\'d like to make a daily routine to scan my emails" → `work-router` first');
    expect(gate).toContain('"Research competitor pricing and write a report"');
    expect(gate).toContain('"Make onboarding repeatable and auditable"');
    expect(nano).not.toContain("execution-shape gate");
    expect(router).toContain('"I\'d like to make a daily routine to scan my emails"');
    expect(schedule).toContain("load `work-router` first");
    expect(schedule).toContain("scheduled-task-versus-flow decision");
  });

  it("routes ordinary coding directly and only escalates structured execution", () => {
    const coding = readFileSync(join(root, "runtime/assets/skills/coding-router/SKILL.md"), "utf8");

    expect(coding).toContain("reached directly from `common-router`");
    expect(coding).toContain("Load `work-router` only");
    expect(coding).not.toContain("reached from `work-router`");
  });

  it("keeps general job creation outcome-first and adaptive", () => {
    const router = readFileSync(join(root, "runtime/assets/skills/work-router/SKILL.md"), "utf8");
    const orchestration = readFileSync(
      join(root, "runtime/assets/skill-data/player-one-orchestration/SKILL.md"),
      "utf8",
    );
    const coordinator = readFileSync(
      join(root, "runtime/assets/skills/job-coordinator/SKILL.md"),
      "utf8",
    );
    // Both moved into the runtime with the job model (474a0ce50): the template
    // ships from runtime/assets/jobs/, the module from runtime/src/jobs/model/.
    const coordinatorPrompt = readFileSync(
      join(root, "runtime/assets/jobs/coordinator-system.md"),
      "utf8",
    );
    const jobPromptSource = readFileSync(
      join(root, "runtime/src/jobs/model/prompt.ts"),
      "utf8",
    );
    const promptBuilderSource = readFileSync(
      join(root, "runtime/src/agents/prompt/builder-hook.ts"),
      "utf8",
    );

    expect(router).toContain("outcome brief");
    expect(router).toContain("execution constraints the operator explicitly requested");
    expect(router).toContain("Leave task breakdown, agent selection, sequencing, tools, synthesis and verification approach to the coordinator");
    expect(router).toContain("unless a specialist workflow contract requires something specific");
    expect(orchestration).toContain("the coordinator owns task breakdown, agent selection, sequencing, tools, synthesis and verification");
    expect(orchestration).toContain("any specialist workflow contract");
    expect(coordinator).toContain("The job brief defines the outcome and genuine constraints");
    expect(coordinator).toContain("then own the task breakdown");

    // Controls for the four negatives below: `readFileSync` throws on a missing
    // path, but an empty read would satisfy every `not.toContain` silently, and
    // these two paths have moved once already.
    expect(coordinatorPrompt).toContain("coordinator");
    expect(jobPromptSource).toContain("export");

    expect(coordinatorPrompt).not.toContain("Setup & Plan");
    expect(coordinatorPrompt).not.toContain("setupTaskId");
    expect(jobPromptSource).not.toContain("setupTaskId");
    expect(promptBuilderSource).not.toContain("pre-created Setup & Plan");
  });

  it("is searchable again, and still never hinted or preloaded", () => {
    const builder = readFileSync(join(root, "runtime/scripts/build-skills-index.mjs"), "utf8");
    // The retired-name lists moved with the sync engine: the plugin file is
    // now a thin wrapper that only resolves the bundle roots.
    const runtime = readFileSync(
      join(root, "runtime/src/agents/skills/sync.ts"),
      "utf8",
    );
    const registry = readFileSync(
      join(root, "runtime/src/agents/registry/builtin-profiles.ts"),
      "utf8",
    );

    // Back in the searchable library (Frank, 2026-11-08): neither the index
    // builder nor the boot sync may list it as a retired name, or the prune
    // would delete the copy it just installed.
    expect(builder).not.toContain('"work-router"');
    expect(runtime).not.toContain('"work-router"');
    expect(registry).not.toContain('preloadSkills: ["work-router"]');
  });
});
