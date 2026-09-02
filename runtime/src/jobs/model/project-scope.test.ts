// Characterisation pins for job-project-scope (chunk 15 series 2).
//
// This module had NO test at all, and it is a security boundary: it is what
// stands between "the coordinator picked an agent" and "the coordinator picked
// an agent from another customer's Project". Jobs are single-Project entities,
// and the rule it enforces is that a missing OR ambiguous binding is an error,
// never a fall-back to the global agent registry.
//
// The error strings are pinned because both are handed to an agent verbatim:
// the coordinator reads them and decides what to do next.

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEasyDb } from "../../easy-db/database.js";
import {
  closeOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { createProject, linkEntity } from "../../projects/store.js";
import { resolveJobProjectScope, validateJobAgentMembership } from "./project-scope.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "jobs-core-project-scope-"));
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

/**
 * Every Project carries the system agents by derivation, so the roster is
 * never empty and never only the agents someone linked by hand. Named here
 * once so the assertions below can say what they mean.
 */
const SYSTEM_AGENTS = ["general", "main", "passthrough"];

describe("resolveJobProjectScope", () => {
  it("resolves the one Project and its agent roster", () => {
    const project = createProject({ name: "Acme" });
    linkEntity("job", "job-1", project.id);
    linkEntity("agent", "worker-a", project.id);
    linkEntity("agent", "worker-b", project.id);

    const scope = resolveJobProjectScope("job-1");

    expect(scope.ok).toBe(true);
    if (!scope.ok) {
      return;
    }
    expect(scope.project.id).toBe(project.id);
    expect([...scope.agentIds].toSorted()).toEqual(
      [...SYSTEM_AGENTS, "worker-a", "worker-b"].toSorted(),
    );
  });

  it("always carries the system agents, so the roster is never empty", () => {
    // main, general and passthrough are members of every Project by
    // derivation. A coordinator's Available Agents list therefore always has
    // something in it, and an "empty Project" is not an empty roster.
    const project = createProject({ name: "Fresh" });
    linkEntity("job", "job-1", project.id);

    const scope = resolveJobProjectScope("job-1");

    expect(scope.ok).toBe(true);
    if (!scope.ok) {
      return;
    }
    expect([...scope.agentIds].toSorted()).toEqual([...SYSTEM_AGENTS].toSorted());
  });

  it("refuses a job bound to NO Project rather than falling back to every agent", () => {
    createProject({ name: "Acme" });

    const scope = resolveJobProjectScope("job-unbound");

    expect(scope).toEqual({
      ok: false,
      error: "job_project_binding_invalid",
      message:
        "Job job-unbound must belong to exactly one Project before agents can be selected or assigned. Found 0.",
    });
  });

  it("cannot be given a second Project at all -- the store enforces it below the API", () => {
    // Two layers say the same thing. `linkEntity` refuses with
    // project_single_assignment_required, and under it a partial UNIQUE index
    // (idx_project_links_single_project, on entity_type+entity_id where the
    // type is job or scheduled_task) refuses the row itself. So the module's
    // `projects.length !== 1` guard is defence in depth: its only REACHABLE
    // failure on this schema is "Found 0". Pinned as a pair, because a future
    // change that drops the index would make the guard load-bearing again and
    // this is where that shows up.
    const a = createProject({ name: "Acme" });
    const b = createProject({ name: "Beta" });
    linkEntity("job", "job-1", a.id);

    // A list of two is refused outright...
    expect(() => linkEntity("job", "job-1", [a.id, b.id])).toThrow(
      /project_single_assignment_required/,
    );
    // ...and a single id MOVES the job rather than adding a second binding.
    linkEntity("job", "job-1", b.id);
    // ...and the row itself cannot be forced in underneath the API.
    expect(() =>
      getEasyDb()
        .prepare(
          "INSERT INTO project_links (project_id, entity_type, entity_id, created_at) VALUES (?, 'job', 'job-1', ?)",
        )
        .run(a.id, new Date().toISOString()),
    ).toThrow(/UNIQUE constraint failed/);

    const scope = resolveJobProjectScope("job-1");
    expect(scope.ok).toBe(true);
    if (!scope.ok) {
      return;
    }
    expect(scope.project.id).toBe(b.id);
  });

  it("says how many it found, so an ambiguous binding would report itself", () => {
    const scope = resolveJobProjectScope("job-unbound");
    expect(scope.ok).toBe(false);
    if (scope.ok) {
      return;
    }
    expect(scope.message).toContain("Found 0.");
  });

  it("counts only agents, not the job or any other entity linked to the Project", () => {
    const project = createProject({ name: "Acme" });
    linkEntity("job", "job-1", project.id);
    linkEntity("job", "job-2", project.id);
    linkEntity("agent", "worker-a", project.id);

    const scope = resolveJobProjectScope("job-1");

    expect(scope.ok).toBe(true);
    if (!scope.ok) {
      return;
    }
    expect([...scope.agentIds].toSorted()).toEqual([...SYSTEM_AGENTS, "worker-a"].toSorted());
    expect(scope.agentIds.has("job-2")).toBe(false);
  });
});

describe("validateJobAgentMembership", () => {
  it("passes an agent that is in the job's Project, and hands back the scope", () => {
    const project = createProject({ name: "Acme" });
    linkEntity("job", "job-1", project.id);
    linkEntity("agent", "worker-a", project.id);

    const result = validateJobAgentMembership("job-1", "worker-a");

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.project.id).toBe(project.id);
  });

  it("refuses an agent from another Project, with the sentence the coordinator is shown", () => {
    const acme = createProject({ name: "Acme" });
    const beta = createProject({ name: "Beta" });
    linkEntity("job", "job-1", acme.id);
    linkEntity("agent", "outsider", beta.id);

    const result = validateJobAgentMembership("job-1", "outsider");

    expect(result).toEqual({
      ok: false,
      error: "agent_not_in_job_project",
      message:
        'Agent "outsider" is not available in this job\'s Project. ' +
        "Select a worker from the coordinator's Available Agents list. No task was claimed and no worker was started.",
    });
  });

  it("passes a SYSTEM agent, which every Project carries", () => {
    const project = createProject({ name: "Acme" });
    linkEntity("job", "job-1", project.id);

    expect(validateJobAgentMembership("job-1", "main").ok).toBe(true);
  });

  it("refuses an agent that exists nowhere at all", () => {
    const project = createProject({ name: "Acme" });
    linkEntity("job", "job-1", project.id);

    const result = validateJobAgentMembership("job-1", "ghost");

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error).toBe("agent_not_in_job_project");
  });

  it("reports the BINDING failure, not the membership failure, when the job has no Project", () => {
    // Order matters: a caller that saw "agent_not_in_job_project" for an
    // unbound job would go looking for the agent instead of the binding.
    const result = validateJobAgentMembership("job-unbound", "worker-a");

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error).toBe("job_project_binding_invalid");
  });
});
