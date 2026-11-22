import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import type { AgentHarness, HarnessAccess } from "@/lib/harness-agents";

/**
 * What a harness agent's page offers (plan `harness-agents`, part 2: "the
 * agent's page and its ui skill follow the table"), keyed on the roster's
 * `executionKind`: `acp` with the agent's harness block.
 *
 * APPLIES: its chats, name and picture, its Role and Instructions (the ROLE.md
 * and AGENTS.md in its home, which its harness reads at every session start),
 * its strengths, its home (the Workspace tab), its projects and its memory,
 * and its model and effort: the levels its harness takes, in its chats' picker
 * and on a `teammate` start, and a default effort on the agent
 * (`agent.harness.set` `effort`), where its harness takes one at all.
 * Its harness settings are Settings > Model and Settings > Computer, and its
 * MCP servers are Advanced > Tools (`pages/agents/harness/`); the sections each
 * kind of agent has are in `pages/agents/agent-settings-tabs.ts` and
 * `agent-advanced-tabs.ts`.
 * REFUSED: Arc's skills (the harness brings its own, so the Skills tab is not
 * here), pins and compaction, the permission modes (its harness approves its
 * own requests), and core teams. LATER: voice, channels, jobs and
 * schedules. In its chats the composer keeps attachments and voice notes, which
 * reach a harness turn as files and text, and offers no Speak Back or call,
 * which need Arc's own voice (`agentSupportsSpokenReplies`).
 *
 * The runtime refuses the same things at its own doors (`team-chat/start-harness.ts`,
 * `teams/eligibility.ts`, `agents/agent-harness/creation.ts`); hiding a tab is
 * the page saying so, never the rule itself.
 */

/** Tabs whose whole content is a feature a harness agent does not have: its harness brings its own skills. */
const HARNESS_HIDDEN_TABS = ["Skills"] as const;

export type HarnessAgentControlPolicy = {
  harness: AgentHarness;
  hiddenTabs: readonly string[];
  /** The one quiet line under the Runs on line, on the first tab, saying why a tab is not there. */
  note: string;
};

/** The policy for a harness agent's page, or null for any other agent. */
export function harnessAgentControlPolicy(
  agent: { executionKind?: AgentExecutionKind; harness?: AgentHarness } | null | undefined,
): HarnessAgentControlPolicy | null {
  if (!agent?.harness || agent.executionKind !== "acp") return null;
  return {
    harness: agent.harness,
    hiddenTabs: HARNESS_HIDDEN_TABS,
    note: "Its harness brings its own skills, so it has no Skills tab.",
  };
}

/** What the page's Harness settings may offer, as `agent.harness.get` says. */
export type HarnessSettingChoices = {
  harnesses: string[];
  readOnly: Record<string, boolean>;
  /** The accounts each harness can run on: Arc's only where Arc's endpoint serves its wire (Gemini CLI has its own only). */
  accounts?: Record<string, Array<"arc" | "own">>;
  mcpServers: Array<{ name: string; operatorOnly: boolean }>;
  /** The computers paired through Sidekick it may run on, by their names in the machines list. */
  machines: string[];
  /** The values of what it may change that the runtime offers; "nothing" is offered only where `readOnly` says so. */
  mayChange: HarnessAccess[];
  /**
   * The models each account offers this agent as `provider/model` (the chat picker's own list, asked about the agent),
   * and what a chat with no default runs on now.
   */
  models: HarnessOfferedModels;
  /** Every routing profile it may be pointed at: a built-in one names the harness whose rule it is. */
  routingProfiles?: Array<{ id: string; label: string; models: string[]; harness?: string }>;
};

export type HarnessOfferedModels = {
  /** What Arc's accounts serve it. */
  arc: string[];
  /** What its own sign-in offers. */
  own: string[];
  automatic?: string;
  /**
   * The effort levels each model takes on each account, in its harness's own words; absent for a harness that takes
   * no effort, and an empty list for a model that takes none.
   */
  efforts?: { arc: Record<string, string[]>; own: Record<string, string[]> };
  /** The levels Automatic takes on each account: those of the model a chat with no default runs on. */
  automaticEfforts?: { arc: string[]; own: string[] };
};

/** The settings a person edits on the page: the harness block less the harness, which is fixed. */
export type HarnessSettingsDraft = Pick<
  AgentHarness,
  "machine" | "account" | "mayChange" | "model" | "models" | "mcpServers"
> & {
  /** Its default effort, or null for its harness's own; left out where a caller names none. */
  effort?: string | null;
  /** Its routing profile, or null for its harness's own; left out where a caller names none. */
  routingProfile?: string | null;
};

export function harnessSettingsDraft(harness: AgentHarness): HarnessSettingsDraft {
  return {
    machine: harness.machine,
    account: harness.account,
    mayChange: harness.mayChange,
    model: harness.model,
    models: [...harness.models],
    effort: harness.effort ?? null,
    mcpServers: [...harness.mcpServers],
    routingProfile: harness.routingProfile ?? null,
  };
}

/** What `agent.harness.set` is sent: only the settings the draft changed, or null when it changed none. */
export function harnessSettingsPatch(
  before: AgentHarness,
  draft: HarnessSettingsDraft,
): Partial<HarnessSettingsDraft> | null {
  const was = harnessSettingsDraft(before);
  const patch: Partial<HarnessSettingsDraft> = {};
  for (const key of Object.keys(was) as Array<keyof HarnessSettingsDraft>) {
    // A setting the draft does not name is not a change to it.
    if (draft[key] === undefined) continue;
    if (JSON.stringify(was[key]) !== JSON.stringify(draft[key])) {
      Object.assign(patch, { [key]: draft[key] });
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}
