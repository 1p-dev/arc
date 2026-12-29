/**
 * Harness agents, UI side: agents whose chats run on a coding harness (Claude
 * Code, Codex). The roster row says so (`harness` on `agents.list`, from the
 * runtime's `agent_harness` row), and its `executionKind` is `acp`.
 *
 * The roster is the one source. This module keeps the agent-to-harness map the
 * agents monitor last loaded, so the pure helpers that read a chat key
 * (`acp-harness.ts`) can tell `agent:robin:acp:<uuid>`, a chat of the agent
 * robin on Claude Code, from `agent:claude:acp:<uuid>`, a chat of the harness
 * itself. Until the roster answers, every key reads as before harness agents.
 */

/** What a harness agent may change, as the runtime names it: nothing (read only), its folder, or anything. */
export const HARNESS_ACCESS = ["nothing", "folder", "anything"] as const;
export type HarnessAccess = (typeof HARNESS_ACCESS)[number];

export type AgentHarness = {
  /** The harness's id, such as "claude" or "codex". */
  id: string;
  /** The harness's name as the pages say it, from the runtime's definition: no page keeps a table of harnesses. */
  displayName: string;
  /** Where the UI serves the harness's mark from (a path under its public folder), when the harness has one. */
  logo?: string;
  /** The colour its picture is composed on (`#rrggbb`), when it is composed from a mark: a card draws the picture whole on it. */
  avatarTint?: string;
  /** One of the two agents every installation has, which cannot be deleted. */
  seeded: boolean;
  /** A machine's name, or null for this installation. */
  machine: string | null;
  /** Its home on this installation, absolute, where its sessions start; absent when it runs on a paired computer. */
  home?: string;
  /**
   * What it may change, in the runtime's own words (`mayChange`): the one setting the page shows for `reach` and
   * `readOnly`, which the block still carries as the columns the choice is stored in.
   */
  mayChange: HarnessAccess;
  /** "folder", its home and extra folders, or "computer", the sandbox off. */
  reach: "folder" | "computer";
  readOnly: boolean;
  model: string | null;
  models: string[];
  mcpServers: string[];
  /** Its default reasoning effort, in its harness's own words, or null for its harness's own; absent from an older runtime. */
  effort?: string | null;
  /** The routing profile its sessions take their models from, or null for its harness's built-in one. */
  routingProfile?: string | null;
  /** Its harness's built-in routing profile (`claude-code`), which `routingProfile: null` reads as. */
  builtInRoutingProfile?: string;
  /**
   * Its harness runs on the person's own sign-in on its computer (Antigravity CLI): Arc routes none of its models, so it
   * has no routing profile. Absent for every other harness, and from an older runtime.
   */
  ownSignIn?: true;
};

/**
 * The line under a harness agent's name on its gallery card, where an ordinary agent shows its domain: what it runs on
 * (its harness's name, from the roster) and, when that is a computer paired through Sidekick, which one.
 */
export function harnessCardLine(harness: Pick<AgentHarness, "displayName" | "machine">): string {
  return harness.machine ? `${harness.displayName} \u00b7 ${harness.machine}` : harness.displayName;
}

const harnessByAgent = new Map<string, string>();
const rosterAgentIds = new Set<string>();

/** The harness block as the roster sent it, or undefined for any other agent or a shape this build cannot read. */
export function readAgentHarness(raw: unknown): AgentHarness | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return undefined;
  if (row.reach !== "folder" && row.reach !== "computer") return undefined;
  const mayChange = HARNESS_ACCESS.find((access) => access === row.mayChange);
  if (!mayChange) return undefined;
  const names = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return {
    id: row.id,
    // A harness Arc does not define is still named by its id.
    displayName: typeof row.displayName === "string" && row.displayName ? row.displayName : row.id,
    ...(typeof row.logo === "string" && row.logo ? { logo: row.logo } : {}),
    ...(typeof row.avatarTint === "string" && /^#[0-9a-f]{6}$/iu.test(row.avatarTint) ? { avatarTint: row.avatarTint } : {}),
    seeded: row.seeded === true,
    machine: typeof row.machine === "string" ? row.machine : null,
    ...(typeof row.home === "string" && row.home ? { home: row.home } : {}),
    mayChange,
    reach: row.reach,
    readOnly: row.readOnly === true,
    model: typeof row.model === "string" ? row.model : null,
    models: names(row.models),
    mcpServers: names(row.mcpServers),
    ...(typeof row.effort === "string" && row.effort ? { effort: row.effort } : {}),
    routingProfile: typeof row.routingProfile === "string" && row.routingProfile ? row.routingProfile : null,
    ...(typeof row.builtInRoutingProfile === "string" && row.builtInRoutingProfile
      ? { builtInRoutingProfile: row.builtInRoutingProfile }
      : {}),
    ...(row.ownSignIn === true ? { ownSignIn: true as const } : {}),
  };
}

/** What the agents monitor loaded: every agent in the roster, and for harness agents, the harness it runs on. */
export function rememberHarnessAgents(agents: ReadonlyArray<{ id: string; harness?: AgentHarness }>): void {
  harnessByAgent.clear();
  rosterAgentIds.clear();
  for (const agent of agents) {
    const id = agent.id.toLowerCase();
    rosterAgentIds.add(id);
    if (agent.harness) harnessByAgent.set(id, agent.harness.id);
  }
}

/** The harness an agent runs on, when the roster says it is a harness agent. */
export function harnessOfAgent(agentId: string | null | undefined): string | undefined {
  return agentId ? harnessByAgent.get(agentId.toLowerCase()) : undefined;
}

/** Whether the roster holds an agent with this id, ordinary or harness. */
export function isRosterAgent(agentId: string | null | undefined): boolean {
  return agentId ? rosterAgentIds.has(agentId.toLowerCase()) : false;
}

/**
 * Whether Run on sends an agent's new chat to Antigravity from another usual place. Antigravity's own sign-in runs and
 * pays for it there: it takes levels of its own, not the ones Arc lists, and with no model named the start settles one.
 */
export function onAntigravitySignIn(agentId: string | null | undefined, runOn: string | null | undefined): boolean {
  return runOn === "antigravity" && harnessOfAgent(agentId) !== "antigravity";
}

/**
 * A new chat's key with an agent. A harness agent's chats are harness chats,
 * keyed `agent:<id>:acp:<uuid>`, which the runtime opens on its harness when
 * the person first writes into it; every other agent's are `agent:<id>:aa:<uuid>`.
 */
export function newChatSessionKey(agentId: string): string {
  return `agent:${agentId}:${harnessOfAgent(agentId) ? "acp" : "aa"}:${crypto.randomUUID()}`;
}
