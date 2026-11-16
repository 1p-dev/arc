import type { HelperModelChooser } from "../../agents/routing/helper-model.runtime.js";
import type { JudgementResult } from "../../canon/judgement-contract.js";
import type { Team, TeamMember } from "../types.js";
import type { PlacementDeps } from "./placement.runtime.js";

/** A team as `listTeams` answers it, with only what a test names. */
export function teamOf(
  id: string,
  name: string,
  members: Array<Partial<TeamMember> & Pick<TeamMember, "agentId">>,
): Team {
  return {
    id,
    name,
    summary: "",
    description: "",
    createdAt: "2026-11-11T00:00:00.000Z",
    updatedAt: "2026-11-11T00:00:00.000Z",
    members: members.map((member, position) => ({
      role: "worker",
      title: "",
      summary: "",
      description: "",
      reportsTo: null,
      position,
      ...member,
    })),
    projectIds: ["project-1"],
  };
}

/** Legal: main manages it, lex reviews contracts, opal is a worker, and ana is not in the project. */
export const LEGAL = teamOf("0a1b2c3d-0000-4000-8000-00000000000a", "Legal", [
  { agentId: "main", role: "manager" },
  { agentId: "lex", role: "reviewer", title: "Legal reviewer", summary: "Reviews contracts and NDAs." },
  { agentId: "opal", role: "worker", summary: "Files and formats documents." },
  { agentId: "ana", role: "specialist" },
]);

/** Ops: main is a worker in it beside dot. */
export const OPS = teamOf("0a1b2c3d-0000-4000-8000-00000000000b", "Ops", [
  { agentId: "main", role: "worker" },
  { agentId: "dot", role: "specialist", summary: "Runs deployments." },
]);

/** The project's agents: ana is not among them. */
export const PROJECT_AGENTS: ReadonlySet<string> = new Set([
  "main",
  "lex",
  "opal",
  "dot",
  "general",
  "jailed",
  "engram",
]);

/** A chooser that picks one route, as the ranking tests stand in for the model choice. */
export function chooserOf(kind: "judgement" | "chat" | null, reason?: string): HelperModelChooser {
  return {
    choose: () =>
      kind === "judgement"
        ? { kind, provider: "typesafe", model: "jev-1.13.0", step: "judgement" }
        : kind === "chat"
          ? { kind, provider: "anthropic", model: "claude-haiku", step: "fast" }
          : null,
    noModelReason: () => reason,
  };
}

/** A decision model that gives each candidate the fit `fits` names for its agent id, 0.1 for any other. */
export function judgeOf(fits: Record<string, number>): PlacementDeps["judge"] {
  return async (params) => {
    const answers: JudgementResult["answers"] = {};
    for (const [key, question] of Object.entries(params.questions)) {
      const text = typeof question.instructions === "string" ? question.instructions : "";
      const agentId = /\(agent ([a-z0-9_-]+)\)|Agent ([a-z0-9_-]+)/.exec(text);
      const id = agentId?.[1] ?? agentId?.[2] ?? "";
      answers[key] = { type: "noul", noul: fits[id] ?? 0.1 };
    }
    return { provider: "typesafe", model: "jev-1.13.0", answers, latencyMs: 5 };
  };
}

/** Agents for a test: every one choosable but `jailed` and the system agents, each named in capitals. */
export const testAgents: PlacementDeps["agents"] = () => (agentId) => ({
  choosable: agentId !== "jailed" && agentId !== "engram" && agentId !== "passthrough",
  card: { name: agentId.toUpperCase(), profile: `Role: worker. Strengths: ${agentId}'s own work.` },
});
