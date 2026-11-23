/**
 * Words for routing profiles, shared by the agents page and Admin › Harnesses › Profiles.
 */

/** A profile as an option names it: a built-in one by its harness, said as the agent's own harness's where it is. */
export function profileOptionLabel(profile: { id: string; label: string; harness?: string }, ownHarness?: string): string {
  if (profile.harness && profile.harness === ownHarness) return `${profile.label} (its harness's own)`;
  if (profile.harness) return `${profile.label} (built in)`;
  return profile.label;
}

/** "Runs on GPT-6.2 Sol, then 2 more." for a profile's models; "No models yet." for none. */
export function profileModelsLine(models: readonly string[], label: (ref: string) => string): string {
  const first = models[0];
  if (!first) return "No models yet.";
  const rest = models.length - 1;
  return rest > 0 ? `Runs on ${label(first)}, then ${rest} more.` : `Runs on ${label(first)}.`;
}

/** Who uses a profile, in a few words: "2 agents", "the default route", or null for no one. */
export function profileUsesLine(uses: {
  harnessAgents: string[];
  agents: string[];
  rules: string[];
  default: boolean;
}): string | null {
  const agents = uses.harnessAgents.length + uses.agents.length;
  const parts = [
    ...(agents > 0 ? [`${agents} ${agents === 1 ? "agent" : "agents"}`] : []),
    ...(uses.rules.length > 0 ? [`${uses.rules.length} ${uses.rules.length === 1 ? "rule" : "rules"}`] : []),
    ...(uses.default ? ["the default route"] : []),
  ];
  return parts.length > 0 ? `Used by ${parts.join(", ")}` : null;
}
