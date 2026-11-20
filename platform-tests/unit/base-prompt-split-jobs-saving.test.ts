import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDefaultForceLoadedSkills } from "../../runtime/src/agents/prompt-config/config.js";
import { createJobCancelTool } from "../../runtime/src/agents/tools/jobs/job-cancel.js";
import { createJobStatusTool } from "../../runtime/src/agents/tools/jobs/job-status.js";

// The base prompt split of 2026-11-11 (Frank), the second round of the kernel
// cut (private-repo/1p/plans/hydrated-context-search/sections/04-the-kernel.md).
// Two blocks left the prefix every ordinary agent pays for on every call:
//
// - `nano-jobs` held nothing every turn. Its rules are state-bound, so each
//   went to the thing that is present when the state is: the job event texts
//   and the job tools' descriptions, the job skills, and `work-router`.
// - `nano-saving-memory` keeps what every save needs; what a save only
//   sometimes needs went to `agent-memory`, which the nano names.
//
// The rule is the first round's: the cut is a move, nothing is deleted.

const root = join(__dirname, "../..");
const assets = join(root, "runtime/assets");
const read = (rel: string) => readFileSync(join(assets, rel, "SKILL.md"), "utf8");
const source = (rel: string) => readFileSync(join(root, rel), "utf8");

const ORDINARY_ROLES = ["main", "coordinator", "coder", "writer", "designer", "researcher", "sysadmin", "debugger", "general"];

describe("nano-jobs left the base prompt, and its rules ride with the job state", () => {
  it("no role force-loads it and the skill is gone", () => {
    for (const role of ORDINARY_ROLES) {
      expect(getDefaultForceLoadedSkills(role), role).not.toContain("nano-jobs");
    }
    expect(existsSync(join(assets, "skill-data", "nano-jobs"))).toBe(false);
  });

  it("the nested-job gate is in the skills an agent inside a job holds", () => {
    for (const skill of ["skills/job-coordinator", "skills/job-worker"]) {
      const body = read(skill);
      expect(body, skill).toContain("Moved from the base prompt (nano-jobs) on 2026-11-11.");
      // Wrapped differently in each skill, so compare with whitespace folded.
      const folded = body.replace(/\s+/g, " ");
      for (const sentence of [
        "When your prompt contains an active job and task context, the parent coordinator normally owns all extra work.",
        "Create a nested job only for strong cause:",
        "Name the parent job in the child description and report the child job ID to the parent coordinator.",
        "Convenience or parallelism alone is not enough.",
      ]) {
        expect(folded, `${skill}: ${sentence}`).toContain(sentence);
      }
    }
  });

  it("the withheld-tools line is in job-create, which says how a job is created", () => {
    // work-router held it until 2026-11-13, when a job's how-to moved to its
    // child job-create (work-router-surface.test.ts pins that split).
    const jobCreate = read("skill-data/job-create");
    expect(jobCreate).toContain("Moved from the base prompt (nano-jobs) on 2026-11-11.");
    expect(jobCreate).toContain(
      "If an intentionally restricted tool policy withholds the job tools, explain that restriction and direct the operator to main. Do not work around the policy.",
    );
    expect(read("skills/work-router")).not.toContain("withholds the job tools");
  });

  it("the completion-is-a-hint line has no home, because the event it guarded no longer reaches a chat", () => {
    // nano-jobs said to treat "an internal coordinator completion event" as a
    // hint and call job_status first. Live on mai on 2026-11-11 no such event
    // reached a chat on any path a job starts a coordinator by: job_create
    // spawns it with the announce suppressed, and a coordinator started with
    // teammate after job_run answers as a team message. The chat gets the
    // orchestrator's job-completion entry, which is the real outcome. So the
    // line is the one piece of nano-jobs that went nowhere, and a sentence
    // added to the announce flow for it was dead code and was removed.
    expect(source("runtime/src/agents/tools/jobs/job-create.ts")).toContain("suppressCompletionAnnounce: true");
    expect(source("runtime/src/agents/subagent-announce.ts")).not.toContain("getJobIdForSession");
    expect(existsSync(join(root, "runtime/src/agents/announce-suppression/job-coordinator-completion-hint.ts"))).toBe(false);
    expect(source("runtime/src/jobs/orchestrator/completion-turn.ts")).not.toContain("as a hint");
  });

  it("job_cancel says cancelling pauses, and what each termination value means", () => {
    const description = createJobCancelTool().description;
    expect(description).toContain("Cancelling pauses the job, it does not destroy it");
    expect(description).toContain('`termination: "requested"`');
    expect(description).toContain('`"failed"` means nothing running was reached');
  });

  it("job_status says a job waiting for model capacity resumes itself", () => {
    expect(createJobStatusTool().description).toContain(
      "`waitingOnProviderUntil` means every provider is rate-limited and the job resumes itself",
    );
  });

  it("a needs-input event tells the agent not to stand by, after the sentence the chat card cuts from", () => {
    // The card (ui JobNeedsInputCard) removes everything from "Reply with your
    // decision. To unblock" to the end, so an instruction placed before that
    // sentence would be shown to the operator.
    const input = source("runtime/src/agents/tools/jobs/job-operator-input.ts");
    const cut = input.indexOf("Reply with your decision. To unblock the job, call");
    const standBy = input.indexOf("Do not say you are standing by");
    expect(cut).toBeGreaterThan(-1);
    expect(standBy).toBeGreaterThan(cut);
    expect(source("ui/src/components/chat/JobNeedsInputCard.tsx")).toContain("Reply with your decision\\. To unblock");
    expect(source("runtime/src/jobs/orchestrator/attention.ts")).toContain("Do not say you are standing by");
  });

  it("no skill sends a reader to nano-jobs", () => {
    for (const skill of ["skills/responsibilities", "skills/delegate", "skills/things-we-can-do"]) {
      expect(read(skill), skill).not.toContain("nano-jobs");
    }
  });
});

describe("nano-saving-memory keeps what every save needs; the rest is in agent-memory", () => {
  const moved = [
    "Relating to the skill is the half that is nearly always true",
    "- **A skill note is resident.**",
    "- **A Memory Space is searched.**",
    "Each `NOTES.md` has a hard 4 KiB persisted UTF-8 limit.",
    "Do not spill the material into another note scope or skill.",
    "Let's make this clear, if you perform a complex process",
    "Very important, so I'm repeating:",
    "- Skill-note saves return the current notes.",
    "A note about a bug or workaround in the platform itself",
    "**Always-on rules versus searchable memory.**",
    "- `ALL-AGENTS.md` -- only an explicit operator instruction meant for every agent on this site.",
    "Before writing a shared scope, tell the operator it applies to every future turn in that scope",
    "these three files are the rare exception, not a dumping ground.",
    "Ordinary project knowledge belongs in the current project's writable Memory Space when one fits.",
  ];

  it("each moved block is in agent-memory, under its moved-from line, and gone from the base prompt", () => {
    const nano = read("skill-data/nano-saving-memory");
    const destination = read("skills/agent-memory");
    expect(destination).toContain("Moved from the base prompt (nano-saving-memory) on 2026-11-11.");
    for (const sentence of moved) {
      expect(destination, sentence).toContain(sentence);
      expect(nano, sentence).not.toContain(sentence);
    }
  });

  it("the base prompt keeps the route, the two guards and the pointer", () => {
    const nano = read("skill-data/nano-saving-memory");
    for (const rule of [
      "**First: is it about the skill itself?**",
      "needed on every load, it is a note",
      "stay in the task or session record",
      "follow the `Saving changes:` line",
      "Never invent or infer a skill name.",
      // Frank, 2026-11-20: the save_memory answer already in the conversation, in place of "call it immediately".
      "**Use the `save_memory` answer already in this conversation**",
      "Do not run `context_search`, `skills_search`, `skills_load` or load `agent-memory` first",
      "it is agent-reported knowledge, not an operator preference",
      "`READ.md` is already in your prompt",
      "load that exact tool once with `tools_load`",
      "goes in the narrowest of the three instruction files your prompt lists",
      // Back in the base prompt after the live check of 2026-11-11: with the
      // duty only in agent-memory, an agent loaded the skill, wrote
      // PROJECT-AGENTS.md and never told the operator what it costs.
      "tell the operator it applies to every future turn in that scope and adds prompt tokens to each",
      // The cost is stated and agreed before the write, not reported after it
      // (Frank, 2026-11-11): asking for the rule is not the yes.
      "and ask to go ahead, even though they asked for the rule, so they hear the cost first; write it on their yes.",
      "Never claim to have remembered something until the write succeeded.",
    ]) {
      expect(nano, rule).toContain(rule);
    }
    // The nano names the skill that holds the rest, so nothing has to be searched for.
    expect(nano).toContain("`agent-memory` also holds what a save only sometimes needs");
  });

  it("agent-memory holds the full cost-first rule: state the cost and ask, write on a yes, the request is not the yes", () => {
    const destination = read("skills/agent-memory");
    for (const rule of [
      "permanently adds prompt tokens to every one of them, and ask whether to go ahead; write the line when they say yes.",
      "Do that in a reply of its own, in plain words, ahead of the write",
      "The message that asked for the rule is not the yes",
    ]) {
      expect(destination, rule).toContain(rule);
    }
  });

  it("the base prompt copy is roughly half what it was", () => {
    // 7,455 bytes before the split. A ceiling, so the section cannot quietly
    // grow back into a reference: detail belongs in agent-memory.
    expect(Buffer.byteLength(read("skill-data/nano-saving-memory"), "utf8")).toBeLessThan(4500);
  });

  it("agent-memory no longer sends the reader back to the base prompt for the scope rule", () => {
    expect(read("skills/agent-memory")).not.toContain("`nano-saving-memory` carries the scope rule");
    expect(read("skill-data/ui-agents")).toContain("The `agent-memory` skill carries the full scope rule.");
  });
});
