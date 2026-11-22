/**
 * What being in a project lets a harness agent change there (security review
 * of lane H, H1, 22 Nov 2026).
 *
 * For an ordinary agent, membership of a project is the right to change the
 * project's knowledge connections (`context_connections`: who is in it, what
 * it connects, what it passes on) and a shared Fold source the projects it is
 * in use (`fold_sources`): an agent is added to a project on purpose. The
 * seeded `claude` and `codex` are in every project automatically, with `use`
 * links (`agent-harness/projects.ts`), and a harness runs a shell under
 * approve-all over whatever it reads. So a harness agent changes those things
 * only in a project it holds a `manage` link to, which nothing gives it
 * automatically; reading them stays open to it as to any member.
 *
 * A harness record that cannot be read refuses: the change waits rather than
 * treating an unknown agent as ordinary.
 */

import { getProjectLink } from "../../projects/store.js";
import { getAgentHarness } from "../agent-harness/store.js";

/** What the rule reads: whether the agent is a harness agent (throws when that cannot be read), and its link's access. */
export type HarnessProjectFacts = {
  isHarnessAgent: (agentId: string) => boolean;
  linkAccess: (projectId: string, agentId: string) => "use" | "manage" | undefined;
};

const STORED_FACTS: HarnessProjectFacts = {
  isHarnessAgent: (agentId) => getAgentHarness(agentId) !== undefined,
  linkAccess: (projectId, agentId) => getProjectLink(projectId, "agent", agentId)?.access,
};

/**
 * Why `agentId` may not change what `projectId` holds, or undefined when the
 * harness rules let it: always for an ordinary agent (its service's own
 * membership rule still applies), and for a harness agent only with a `manage`
 * link to the project. A harness record or link that cannot be read refuses.
 */
export function harnessProjectChangeRefusal(
  agentId: string,
  projectId: string,
  facts: HarnessProjectFacts = STORED_FACTS,
): string | undefined {
  try {
    if (!facts.isHarnessAgent(agentId) || facts.linkAccess(projectId, agentId) === "manage") {
      return undefined;
    }
  } catch {
    return `Whether ${agentId} may change this project could not be read, so nothing was changed. Try again.`;
  }
  return `${agentId} runs on a coding harness: it is in this project to use what it holds, and changes it only with a manage link to the project, which the operator gives.`;
}
