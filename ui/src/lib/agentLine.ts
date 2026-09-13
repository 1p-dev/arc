import type { AgentEntry } from "@/monitors/agents";

/**
 * The one line the site says about an agent: what it is good at, else what it
 * is for, else its domain, else the model behind it, else its bare id.
 *
 * One owner, because the sentence now appears in three places that a person can
 * see side by side -- the agent picker's rows, the Easy Rider panel's agent
 * sub-bar, and the hover popup on the panel header's agent faces, which is the
 * ONLY place those faces carry a name at all. A second copy of the fallback
 * order would show a model id in one and a domain in another for the same
 * agent, on the same screen.
 */
export function agentLine(agent: AgentEntry): string {
  return (
    agent.profile?.strengths
    || agent.profile?.description
    || agent.profile?.domain
    || agent.heartbeat?.model
    || agent.model
    || agent.id
  );
}
