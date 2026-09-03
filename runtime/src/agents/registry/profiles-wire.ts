import type { AgentProfile } from "./builtin-profiles.js";
/**
 * The wire shape of `agents.profiles`, in one place.
 *
 * The roster is what the UI reads for every agent on every connect: the
 * agent picker, the home grid, the agents page and the active-agents page
 * show a name, a domain and a one-line strength. Everything else a profile
 * carries -- the capability card, the skills lists and above all the
 * per-agent tool policy (`toolsConfig`, whose `alsoAllow` is the agent's
 * whole tool list) -- is detail, returned only when the caller asks with
 * `detail: true`, the same flag the `agents_list` tool uses for a full
 * record.
 *
 * Why the split is enforced here and not at the call site: on a tenant with
 * 105 agents the unsplit response was a 236 KB websocket frame on every chat
 * open, 76% of it `toolsConfig` that nothing in the UI read. The projection
 * below is the owner of "what the roster carries"; the test beside it pins
 * the byte budget against a tenant-shaped fixture.
 */

/** What the roster carries per agent. Keep this to what the roster surfaces read. */
export type AgentRosterProfile = Pick<
  AgentProfile,
  "agentId" | "name" | "domain" | "role" | "strengths" | "description" | "model" | "emoji"
>;

/** Keys of {@link AgentRosterProfile}, for tests that pin the projection. */
export const AGENT_ROSTER_PROFILE_KEYS = [
  "agentId",
  "name",
  "domain",
  "role",
  "strengths",
  "description",
  "model",
  "emoji",
] as const satisfies readonly (keyof AgentRosterProfile)[];

/** Per-agent tool policy as stored on the agent entry in openclaw.json. */
export type AgentToolsConfig = {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
};

/** The full profile plus the two fields that come from the agent entry, not profile.json. */
export type AgentDetailProfile = AgentProfile & {
  provisionSkills: string[];
  toolsConfig: AgentToolsConfig | null;
};

export type AgentsProfilesRosterResponse = { profiles: AgentRosterProfile[] };
export type AgentsProfilesDetailResponse = {
  profiles: AgentDetailProfile[];
  globalToolsConfig: AgentToolsConfig;
};

/** `detail: true` is the only spelling that opts into the full record. */
export function readAgentsProfilesDetailFlag(params: unknown): boolean {
  return typeof params === "object" && params !== null && (params as { detail?: unknown }).detail === true;
}

export function toAgentRosterProfile(profile: AgentProfile): AgentRosterProfile {
  const roster: AgentRosterProfile = {
    agentId: profile.agentId,
    name: profile.name,
    domain: profile.domain,
    role: profile.role,
    strengths: profile.strengths,
  };
  if (profile.description !== undefined) {
    roster.description = profile.description;
  }
  if (profile.model !== undefined) {
    roster.model = profile.model;
  }
  if (profile.emoji !== undefined) {
    roster.emoji = profile.emoji;
  }
  return roster;
}

export function buildAgentsProfilesResponse(input: {
  profiles: AgentProfile[];
  detail: boolean;
  provisionSkills: ReadonlyMap<string, string[]>;
  toolsConfig: ReadonlyMap<string, AgentToolsConfig>;
  globalToolsConfig: AgentToolsConfig;
}): AgentsProfilesRosterResponse | AgentsProfilesDetailResponse {
  if (!input.detail) {
    return { profiles: input.profiles.map(toAgentRosterProfile) };
  }
  const profiles: AgentDetailProfile[] = input.profiles.map((p) => ({
    ...p,
    provisionSkills: input.provisionSkills.get(p.agentId) ?? [],
    toolsConfig: input.toolsConfig.get(p.agentId) ?? null,
  }));
  return { profiles, globalToolsConfig: input.globalToolsConfig };
}
