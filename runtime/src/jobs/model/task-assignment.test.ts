import { describe, expect, it } from "vitest";
import type { Job, Task } from "../../orchestration/types.js";
import {
  checkTaskAssignment,
  namedAgentsForTask,
  specialistsForTaskType,
  type JobSpecialist,
} from "./task-assignment.js";

/**
 * The decision the claim makes (#641), on a roster passed in. The store, the
 * Project scope and the spawn are covered end to end in
 * `platform-tests/unit/job-named-agent-assignment.test.ts`.
 */

const ROSTER: JobSpecialist[] = [
  { agentId: "seo-writer", domain: "seo" },
  { agentId: "netlify-ops", domain: "operations" },
  { agentId: "coder", domain: " Code " },
  { agentId: "analyst", domain: "research" },
];

function job(description: string, members: Job["team"]["members"] = []): Pick<Job, "title" | "description" | "team"> {
  return {
    title: "Service pages",
    description,
    team: {
      coordinator: { agentId: "coordinator", role: "coordinator", mode: "delegate" },
      members,
      config: { planApproval: false },
    },
  };
}

const TASK: Pick<Task, "title" | "description"> = { title: "Recover packs", description: "Recover the packs." };

describe("namedAgentsForTask", () => {
  it("finds roster ids written whole, in any case and beside punctuation", () => {
    const named = namedAgentsForTask(job("Ask SEO-Writer, then `netlify-ops`'s deploy (coder?)."), TASK, ROSTER);
    expect(named).toEqual(["coder", "netlify-ops", "seo-writer"]);
  });

  it("ignores an id inside a longer token, and words that are not on the roster", () => {
    expect(
      namedAgentsForTask(job("The seo-writers and the netlify-ops-team; a general worker."), TASK, ROSTER),
    ).toEqual([]);
  });

  it("reads the task's own title and text", () => {
    expect(namedAgentsForTask(job("Fix it."), { title: "For analyst", description: "" }, ROSTER)).toEqual(["analyst"]);
  });

  it("takes marked members, including the generic worker, and leaves out unmarked ones and agents off the roster", () => {
    const members = [
      { agentId: "seo-writer", role: "copy", named: true },
      { agentId: "general", role: "worker", named: true },
      { agentId: "netlify-ops", role: "worker" },
      { agentId: "stranger", role: "worker", named: true },
    ];
    expect(namedAgentsForTask(job("Fix it.", members), TASK, ROSTER)).toEqual(["general", "seo-writer"]);
  });
});

describe("specialistsForTaskType", () => {
  it("matches the declared domain whole for coding and research, and nothing for general work", () => {
    expect(specialistsForTaskType("coding", ROSTER)).toEqual(["coder"]);
    expect(specialistsForTaskType("research", ROSTER)).toEqual(["analyst"]);
    expect(specialistsForTaskType("general", ROSTER)).toEqual([]);
    expect(specialistsForTaskType(undefined, ROSTER)).toEqual([]);
  });
});

describe("checkTaskAssignment", () => {
  const named = job("seo-writer rewrites; netlify-ops deploys.");

  it("refuses an agent the job did not name, with no reason", () => {
    expect(checkTaskAssignment({ job: named, task: TASK, agentId: "general", roster: ROSTER })).toMatchObject({
      ok: false,
      error: "assignment_reason_required",
      namedAgents: ["netlify-ops", "seo-writer"],
    });
  });

  it("allows it with a reason and records the names beside it", () => {
    expect(
      checkTaskAssignment({ job: named, task: TASK, agentId: "general", reason: "  Both are busy.  ", roster: ROSTER }),
    ).toEqual({ ok: true, note: { reason: "Both are busy.", namedAgents: ["netlify-ops", "seo-writer"] } });
  });

  it("allows a named agent with no note", () => {
    expect(checkTaskAssignment({ job: named, task: TASK, agentId: "seo-writer", roster: ROSTER })).toEqual({
      ok: true,
    });
  });

  it("leaves a job that names nobody alone, and flags the generic worker on a specialist's domain", () => {
    const plain = job("Fix the copy.");
    expect(
      checkTaskAssignment({ job: plain, task: TASK, agentId: "general", taskType: "general", roster: ROSTER }),
    ).toEqual({ ok: true });
    expect(
      checkTaskAssignment({ job: plain, task: TASK, agentId: "general", taskType: "coding", roster: ROSTER }),
    ).toEqual({ ok: true, note: { matchingSpecialists: ["coder"] } });
    expect(
      checkTaskAssignment({ job: plain, task: TASK, agentId: "analyst", taskType: "coding", roster: ROSTER }),
    ).toEqual({ ok: true });
  });
});
