import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../..");

describe("work router surface", () => {
  it("keeps the execution-shape gate at the top of the searchable work-router", () => {
    // The gate left the base prompt (nano-common-router) on 2026-11-07 for the
    // searchable execution-shape-gate skill, and work-router joined the
    // searchable library on 2026-11-08 (Frank) so the hydrated search inlines it
    // in the same call that attaches job_create. The gate then moved word for
    // word into work-router and its own skill was retired the same day.
    const map = readFileSync(join(root, "runtime/assets/skills/common-router/SKILL.md"), "utf8");
    const nano = readFileSync(join(root, "runtime/assets/skill-data/nano-common-router/SKILL.md"), "utf8");
    const router = readFileSync(join(root, "runtime/assets/skills/work-router/SKILL.md"), "utf8");
    const schedule = readFileSync(join(root, "runtime/assets/skills/schedule-router/SKILL.md"), "utf8");

    expect(existsSync(join(root, "runtime/assets/skills/work-router/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, "runtime/assets/skill-data/work-router/SKILL.md"))).toBe(false);
    expect(existsSync(join(root, "runtime/assets/skills/execution-shape-gate"))).toBe(false);
    // One text: the description, which the judge reads whole; no summary beside it.
    expect(router).toMatch(/^description: ".+"$/m);
    expect(router).not.toMatch(/^\s+summary:/m);
    // A nano skill is the base prompt, never a parent (operator ruling
    // 2026-09-16); the child relationship is the skill-data location above.
    expect(router).not.toMatch(/^parent:/m);
    expect(router).toContain("tier: deferred");
    expect(router).not.toContain("The single entry point for all work routing");
    expect(router).not.toContain("Every work request passes through here");

    // The gate comes before Step 0, and the description tells the judge it is there.
    const gateAt = router.indexOf("## First: the execution-shape gate");
    expect(gateAt).toBeGreaterThan(0);
    expect(gateAt).toBeLessThan(router.indexOf("## Step 0"));
    expect(router).toMatch(/^description: ".*goes straight to a domain router such as coding-router or schedule-router.*"$/m);
    // The gate lives here, not in the nano layer.
    expect(router).not.toContain("nano layer");
    expect(router).toContain("Do not load `work-router` solely");
    expect(router).toContain("Apply this execution-shape gate before the domain routers");
    // The scheduling line in the map defers to the gate by name.
    expect(map).toContain("matches the execution-shape gate at the top of `work-router` first");
    expect(router).toContain('"Add a null check" → `coding-router` only');
    expect(router).toContain('"Remind me every day at 08:30 to check my email" → `schedule-router` only');
    expect(router).toContain('"Keep an eye on my inbox and tell me only if something is urgent"');
    expect(router).toContain('"I\'d like to make a daily routine to scan my emails" → `work-router` first');
    expect(router).toContain('"Research competitor pricing and write a report" → `work-router` for a job decision');
    expect(router).toContain('"Make onboarding repeatable and auditable"');
    expect(nano).not.toContain("execution-shape gate");
    // The daily email routine the gate sends here is a scheduled task (CRON).
    expect(router).toMatch(/\*\*CRON\*\*[^\n]*a daily scan of the inbox[^\n]*`cron-scheduling`/);
    expect(schedule).toContain("load `work-router` first");
    expect(schedule).toContain("scheduled-task-versus-flow decision");
  });

  it("routes ordinary coding directly and only escalates structured execution", () => {
    const coding = readFileSync(join(root, "runtime/assets/skills/coding-router/SKILL.md"), "utf8");

    expect(coding).toContain("reached directly from `common-router`");
    expect(coding).toContain("Load `work-router` only");
    expect(coding).not.toContain("reached from `work-router`");
  });

  // Live on host.example.com, 22 Nov 2026: asked to "get claude code to write a hello world app", main read
  // claude-code-setup and asked to connect a Claude account, though the harness agent `claude` was there.
  it("starts the harness agent already here before any setup when a request names a harness", () => {
    const coding = readFileSync(join(root, "runtime/assets/skills/coding-router/SKILL.md"), "utf8");
    const body = coding.slice(coding.indexOf("# Coding Router"));
    expect(body.indexOf("**First, a harness agent already here.**")).toBeLessThan(body.indexOf("## Objective"));
    expect(body).toContain("start it with `teammate` (`acp-router`)");
    expect(body).toContain("Offer setup (`claude-code-setup` and its siblings) only when no harness agent on that harness exists");
    for (const [file, agent] of [
      ["claude-code-setup", "claude"],
      ["codex-setup", "codex"],
    ] as const) {
      const setup = readFileSync(join(root, `runtime/assets/skills/${file}/SKILL.md`), "utf8");
      const opening = setup.slice(setup.indexOf("\n# ")).split("\n\n")[1] ?? "";
      expect(opening).toContain(`start the harness agent \`${agent}\` with \`teammate\` (\`acp-router\`)`);
    }
  });

  it("keeps general job creation outcome-first and adaptive", () => {
    // The job brief's rules left work-router for its child job-create on
    // 2026-11-13 (Frank): the router names the JOB route, the child says how.
    const jobCreate = readFileSync(join(root, "runtime/assets/skill-data/job-create/SKILL.md"), "utf8");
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

    expect(jobCreate).toContain("outcome brief");
    expect(jobCreate).toContain("execution constraints the operator explicitly requested");
    expect(jobCreate).toContain("Leave task breakdown, agent selection, sequencing, tools, synthesis and verification approach to the coordinator");
    expect(jobCreate).toContain("unless a specialist workflow contract requires something specific");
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

  // Frank, 2026-11-13 (v4.0.25): at 43 KB the router was "a touch on the large
  // side" for a skill "meant to find out where to delegate work tasks to". It
  // decides and hands over; each mode's how-to lives once, in the skill that
  // runs the mode.
  it("routes each mode to the skill that runs it and keeps none of their how-to", () => {
    const skill = (rel: string) => readFileSync(join(root, "runtime/assets", rel, "SKILL.md"), "utf8");
    const router = skill("skills/work-router");
    const jobCreate = skill("skill-data/job-create");

    // 43 KB before the split; about 11 KB once it held only the routing
    // (Frank, 2026-11-13: "it's meant to find out where to delegate work tasks to").
    expect(Buffer.byteLength(router)).toBeLessThan(12_100);
    for (const next of [
      "`coding-router`",
      "`cron-scheduling`",
      "`flow-select`",
      "`delegate`",
      "`arc-router`",
      "`orchestrating-parallel-agents`",
      "`job-create`",
    ]) {
      expect(router, next).toContain(next);
    }
    // One ordered walk, one line per mode: when to pick it, then the skill.
    expect(router).toContain("Take the first that applies");
    expect(router).toMatch(/\*\*ORCHESTRATE\*\*:[^\n]*the operator is HERE[^\n]*asked you to orchestrate[^\n]*`orchestrating-parallel-agents`/);
    expect(router).toMatch(/\*\*FLOW\*\*:[^\n]*more often than every 15 minutes[^\n]*`flow-select`/);
    expect(router).toMatch(/\*\*JOB\*\*:[^\n]*WITHOUT them[^\n]*`job-create`/);

    // A job's how-to: one home, a child of the router, and the guide that
    // comes with job_create when the tool is loaded by name.
    expect(jobCreate).toMatch(/^parent: work-router$/m);
    expect(jobCreate).toMatch(/^\s+guides: \[job_create\]$/m);
    for (const fact of ["resumeRunId", "description_required", "config.requirePlanning", "deep-research-pro"]) {
      expect(jobCreate, fact).toContain(fact);
      expect(router, fact).not.toContain(fact);
    }

    // The other moved facts, each where the agent is when it needs it.
    const moved: Array<[string, string]> = [
      ["skills/orchestrating-parallel-agents", "with a brief that carries every decision made so far"],
      ["skills/cron-scheduling", "becomes a scheduled flow, a cron trigger that fires a `FLOW.md`"],
      ["skill-data/player-one-orchestration", "Compile cost once per build"],
    ];
    for (const [home, fact] of moved) {
      expect(skill(home), home).toContain(fact);
      expect(router, fact).not.toContain(fact);
    }
  });

  // Frank's rulings, 2026-11-13 (v4.0.25), on the questions the split left open.
  it("asks before a job by one rule, draws the scheduled-task line once, and sends a stored credential one way", () => {
    const skill = (rel: string) => readFileSync(join(root, "runtime/assets", rel, "SKILL.md"), "utf8");
    const router = skill("skills/work-router");

    // One rule for asking before a job; the lines that contradicted it are gone.
    // No question when they asked for the job, are away, or have a standing
    // "get on with it"; a question only when the job is the agent's own unsure
    // suggestion, and then first, before any work (Frank, 2026-11-13: people
    // "leave and come back to find nothing is done").
    expect(router).toMatch(/\*\*The job rule:\*\* no question when the operator asked for a job[^\n]*said they will be away or offline[^\n]*standing "just get on with it"[^\n]*Ask only when the job is your own suggestion and you are not sure\./);
    expect(router).toContain("**Ask early:** a question is the first thing in your reply, before any long thinking, research or work");
    expect(router).not.toContain("a job still follows its rule");
    for (const home of ["skill-data/nano-follow-through", "skills/deep-research-pro"]) {
      expect(skill(home), home).toMatch(/asked the moment you see it, never after a long stretch of work|in your first reply and before any searching/);
    }
    expect(router).toContain("Moving inline or orchestrated work to a job mid-task follows the same rule");
    expect(router).not.toContain("unambiguously big and clearly belongs in the background");
    expect(router).not.toContain("(INLINE -> JOB, CRON -> FLOW) without asking");
    // A single prompt on a timer is a scheduled task by its shape, whatever it is called.
    expect(router).toContain("a single prompt on a timer, whatever they called it");
    // The line between a scheduled task and a flow is stated once, in the router.
    expect(router.split("more often than every 15 minutes").length - 1).toBe(1);
    for (const home of ["skills/cron-scheduling", "skill-data/player-one-orchestration"]) {
      expect(skill(home), home).toContain("`work-router` draws");
    }
    // Recurring work that needs several agents each run: a flow whose step runs a job.
    expect(router).toContain("a FLOW whose step runs a job (`**RUN JOB:**`, `flowdown`)");
    // Leaving mid-orchestration moves the work to a job without a question,
    // in the orchestrating skill and in the jobs explainer alike.
    expect(skill("skills/orchestrating-parallel-agents")).toContain(
      "When they say they are leaving or going offline, move the work to a job without asking",
    );
    expect(skill("skill-data/player-one-orchestration")).toContain(
      "if they say they are leaving or going offline, move it to a job without asking",
    );
    // "Run it in the background" asks for a job only for the whole piece of
    // work, and only leaving counts as away: an orchestration that ends "tell
    // me when it's done" is not handed to a job unasked (2026-09-17).
    expect(router).toContain("one slice sent off while you carry on is DELEGATE");
    expect(router).not.toMatch(/away or offline \([^)]*tell me when it's done/);
    // A scheduled task is created, with its running cost told, not confirmed.
    expect(skill("skills/cron-scheduling")).not.toContain("Confirm they want the standing commitment");
    // Storing a credential has one route, from the map and from META alike.
    expect(router).toContain("`connect-credentials-router` (storing a new credential; finding, using, granting, replacing or deleting one is `vault-router`)");
    expect(skill("skills/things-we-can-do")).toContain("`connect-credentials-router` (storing a credential) or `vault-router` (using one)");
    // The do-not on credentials lives with the skill that stores them.
    expect(skill("skills/connect-credentials-router")).toContain("Never write a credential into a skill, agent prompt, command or flow body");
    expect(router).not.toContain("Bake a credential");
    expect(skill("skills/common-router")).toContain("store an API key / secret → `connect-credentials-router`");
    // job-create yields to an explicit request; delegate leaves the choice to the router.
    expect(skill("skill-data/job-create")).toContain("a job is the wrong mechanism unless they asked for a job");
    expect(skill("skills/delegate")).not.toContain("is a job (work-router)");
  });

  // Three lines the split left behind (v4.0.25): each still contradicted a ruling above.
  it("leaves storing a credential out of vault-router, asks no away operator for a coding tool, and delegates to a specialist", () => {
    const skill = (rel: string) => readFileSync(join(root, "runtime/assets", rel, "SKILL.md"), "utf8");
    const descriptionOf = (text: string) => text.match(/^description: "(.*)"$/m)?.[1] ?? "";
    const tagsOf = (text: string) => text.match(/^tags: \[(.*)\]$/m)?.[1] ?? "";

    // The keyword matcher scores description and tags: a storing or saving word
    // in vault-router ties it with connect-credentials-router on "save my key".
    const vault = skill("skills/vault-router");
    expect(descriptionOf(vault)).toContain("finding, using, granting, replacing or deleting");
    expect(descriptionOf(vault)).toContain("A credential not yet in the Vault goes to `connect-credentials-router`.");
    expect(`${descriptionOf(vault)} ${tagsOf(vault)}`).not.toMatch(/\b(stor|sav)(e|es|ed|ing)\b|\bkeep\b/i);
    // Its own verbs are tags, so "use my saved API key" still finds it first.
    expect(tagsOf(vault)).toContain("use, replace, revoke");
    expect(tagsOf(skill("skills/connect-credentials-router"))).toContain("keep");

    // Under the job rule nobody asks an operator who has said they are away.
    const coding = skill("skills/coding-router");
    expect(coding).toContain("**When the user has said they are away or offline**");
    expect(coding).toContain("Pick the default yourself: a harness agent already here, run on this machine");
    // harness_setup writes config, so it is no check to run for someone who is away.
    expect(coding).not.toContain("NOTES, or `harness_setup`)");
    expect(coding).toContain("Say which you chose and why");

    // A specialist agent gets DELEGATE (work-router's Step 0); a job keeps its rule.
    const things = skill("skills/things-we-can-do");
    expect(things).toContain("If the work belongs to a specialist agent, `delegate` to it rather than doing it inline");
    expect(things).not.toContain("hand off via `job_create`");
    expect(things).not.toContain("a **coordinator** started atomically by `job_create` |");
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
    // The gate's old searchable skill is retired on both lists, so installed
    // copies are pruned rather than left to shadow work-router.
    expect(builder).toContain('"execution-shape-gate"');
    expect(runtime).toContain('"execution-shape-gate"');
  });
});
