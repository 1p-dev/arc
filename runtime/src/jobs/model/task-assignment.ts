/**
 * Whether a task may go to the agent a claim names, and what the claim must
 * record when it goes somewhere other than the obvious place (#641).
 *
 * The coordinator picks the worker, and until this module that pick was
 * advice in a skill: a job whose brief split the work between two named
 * specialists had every task assigned to the generic worker, with no roster
 * check and nothing on record to say why. Two rules now hold at the claim, the
 * one place every assignment passes through:
 *
 *   NAMED AGENTS. When the job names agents for its work, a task assigned to
 *   any other agent is refused unless the claim carries a reason. "Named" is
 *   runtime state, never a reading of the brief's prose: the members
 *   `job_create` was given, plus the ids of agents on the job's roster that
 *   appear in the job's or the task's text. An id is an identifier, matched
 *   whole; nothing here interprets what the brief says about them.
 *
 *   A SPECIALIST FOR THE DOMAIN. When the generic worker is given coding or
 *   research work and the roster holds a specialist whose declared domain is
 *   that work, the claim goes ahead but records those specialists, and the
 *   reason when one was given. That is a flag for the operator, not a refusal:
 *   a brief that names nobody keeps the coordinator's judgement.
 *
 * Either way the note lands on the task row, where `job_status` and the
 * operator's task view read it.
 */

import { resolveAgentLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { GENERIC_WORKER_AGENT_ID } from "../../agents/policy/system-agents.js";
import { getAllAgentProfiles } from "../../agents/registry/profiles.js";
import type { Job, Task, TaskAssignmentNote } from "../../orchestration/types.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";

/** A worker on the job's roster that can take its tasks: its id and declared domain. */
export type JobSpecialist = { agentId: string; domain?: string };

/** The longest reason a claim stores. A reason is a sentence, not a report. */
export const MAX_ASSIGNMENT_REASON_LENGTH = 500;

/**
 * The declared agent domains that count as a task type's specialism. Only
 * `coding` and `research` have one: `general` work is anything, so no domain
 * is its specialist. Matched against the agent's declared `domain` field,
 * whole and case-insensitively. The vocabulary is the agent-create schema's
 * own examples plus the engineering domains the bundled packs declare.
 */
const SPECIALIST_DOMAINS_BY_TASK_TYPE: Readonly<Record<string, ReadonlySet<string>>> = {
  coding: new Set(["code", "coding", "engineering", "frontend", "backend", "mobile"]),
  research: new Set(["research"]),
};

/**
 * The job's specialists: the worker agents in its Project that can be given a
 * task here. Leaves out the operator's own agent, the job's coordinator and
 * the generic worker, which are never the specialist a brief means, and any
 * agent that is jailed or runs on another instance, which cannot take a task.
 */
export function readJobSpecialists(projectAgentIds: ReadonlySet<string>, coordinatorAgentId: string): JobSpecialist[] {
  const excluded = new Set([DEFAULT_AGENT_ID, GENERIC_WORKER_AGENT_ID, coordinatorAgentId]);
  return getAllAgentProfiles()
    .filter(
      (profile) =>
        profile.role === "worker" &&
        projectAgentIds.has(profile.agentId) &&
        !excluded.has(profile.agentId) &&
        resolveAgentLocalResourcePrincipal(profile.agentId) === "local",
    )
    .map((profile) => ({ agentId: profile.agentId, domain: profile.domain }));
}

/** The roster ids that appear whole in any of the texts. */
function idsNamedIn(texts: ReadonlyArray<string | undefined>, rosterIds: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) {
      continue;
    }
    // An agent id is [a-z0-9_-]; everything else separates one from the next.
    for (const raw of text.toLowerCase().split(/[^a-z0-9_-]+/)) {
      const word = raw.replace(/^[-_]+|[-_]+$/g, "");
      if (word && rosterIds.has(word)) {
        found.add(word);
      }
    }
  }
  return [...found];
}

/**
 * The agents a job names for this task: the members `job_create` was given,
 * and the roster's ids written in the job's or the task's title or text.
 */
export function namedAgentsForTask(
  job: Pick<Job, "title" | "description" | "team">,
  task: Pick<Task, "title" | "description">,
  roster: readonly JobSpecialist[],
): string[] {
  const rosterIds = new Set(roster.map((agent) => agent.agentId));
  const fromMembers = job.team.members
    .filter((member) => member.named === true)
    .map((member) => member.agentId)
    // A creator may name the generic worker on purpose; prose cannot, because
    // "general" is a word before it is an id.
    .filter((agentId) => rosterIds.has(agentId) || agentId === GENERIC_WORKER_AGENT_ID);
  const fromText = idsNamedIn([job.title, job.description, task.title, task.description], rosterIds);
  return [...new Set([...fromMembers, ...fromText])].toSorted();
}

/** The specialists whose declared domain is this task type's, or none for a type without one. */
export function specialistsForTaskType(taskType: string | undefined, roster: readonly JobSpecialist[]): string[] {
  const domains = taskType ? SPECIALIST_DOMAINS_BY_TASK_TYPE[taskType] : undefined;
  if (!domains) {
    return [];
  }
  return roster
    .filter((agent) => domains.has((agent.domain ?? "").trim().toLowerCase()))
    .map((agent) => agent.agentId)
    .toSorted();
}

export type TaskAssignmentCheck =
  | { ok: true; note?: TaskAssignmentNote }
  | { ok: false; error: "assignment_reason_required"; message: string; namedAgents: string[] };

/**
 * Decide one assignment. Refuses only the case the job ruled out in advance --
 * named agents passed over with no reason. Everything else is allowed, with a
 * note when there is something for the operator to see.
 */
export function checkTaskAssignment(input: {
  job: Pick<Job, "title" | "description" | "team">;
  task: Pick<Task, "title" | "description">;
  agentId: string;
  /** The `taskType` a `task_spawn_worker` call declared; absent on a plain claim. */
  taskType?: string;
  reason?: unknown;
  roster: readonly JobSpecialist[];
}): TaskAssignmentCheck {
  const { job, task, agentId, taskType, roster } = input;
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, MAX_ASSIGNMENT_REASON_LENGTH) : "";
  const named = namedAgentsForTask(job, task, roster);
  const passesOverNamed = named.length > 0 && !named.includes(agentId);
  if (passesOverNamed && !reason) {
    return {
      ok: false,
      error: "assignment_reason_required",
      namedAgents: named,
      message:
        `This job names ${named.map((id) => `"${id}"`).join(", ")} for its work, and "${agentId}" is not one of them. ` +
        `Assign this task to one of them, or pass assignmentReason saying why "${agentId}" is the right agent for it: ` +
        `the reason is recorded on the task and shown to the operator. The task was not claimed and no worker was started.`,
    };
  }
  const matching = agentId === GENERIC_WORKER_AGENT_ID ? specialistsForTaskType(taskType, roster) : [];
  const note: TaskAssignmentNote = {
    ...(reason ? { reason } : {}),
    ...(passesOverNamed ? { namedAgents: named } : {}),
    ...(matching.length > 0 ? { matchingSpecialists: matching } : {}),
  };
  return Object.keys(note).length > 0 ? { ok: true, note } : { ok: true };
}
