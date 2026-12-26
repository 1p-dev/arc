/**
 * The line for an agent whose `teammate` start named no agent, where the one chosen for the work has its first model set
 * to a coding harness: such a start settles no place, so the chat runs on Arc, and it is told so and how to get the
 * harness.
 */

import { HARNESSES } from "../../canon/harnesses/index.js";
import { readRoutingTable } from "../routing/store.js";
import { readStartCandidateEntries } from "./session-target-decision.js";

export function placedStartOnArcNote(agentId: string, projectId?: string): string | undefined {
  let harness: ReturnType<typeof readStartCandidateEntries>[number]["harness"];
  try {
    harness = readStartCandidateEntries({
      agentId,
      ...(projectId ? { projectId } : {}),
      table: readRoutingTable(),
    })[0]?.harness;
  } catch {
    return undefined;
  }
  if (!harness || harness === "arc") {
    return undefined;
  }
  const name = HARNESSES[harness].displayName;
  return `The new chat runs on Arc, though ${agentId}'s first model is set to ${name}: a start that names no agent always runs there. To start ${agentId} on ${name}, name it with agentId.`;
}
