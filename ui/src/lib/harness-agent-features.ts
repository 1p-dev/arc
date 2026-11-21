import { acpHarnessDisplayName } from "@/lib/acp-harness";
import type { AgentExecutionKind } from "@/lib/agentExecutionKind";
import type { AgentHarness } from "@/lib/harness-agents";

/**
 * What a harness agent's page offers (plan `harness-agents`, part 2: "the
 * agent's page and its ui skill follow the table"), keyed on the roster's
 * `executionKind`: `acp` with the agent's harness block.
 *
 * APPLIES: its chats, name and picture, its Role and Instructions (the ROLE.md
 * and AGENTS.md in its home, which its harness reads at every session start),
 * its strengths, its home (the Workspace tab), its projects and its memory.
 * REFUSED, with the sentence: Arc's skills, tools, effort, pins and compaction
 * (the harness has its own), the permission modes (its harness approves its own
 * requests for now), and core teams. LATER: voice, channels, jobs and
 * schedules. Its harness settings change on its first tab (`HarnessAgentPanel`),
 * all but the harness. In its
 * chats the composer keeps attachments and voice notes, which reach a harness
 * turn as files and text, and offers no Speak Back or call, which need Arc's
 * own voice (`agentSupportsSpokenReplies`).
 *
 * The runtime refuses the same things at its own doors (`team-chat/start-harness.ts`,
 * `teams/eligibility.ts`, `agents/agent-harness/creation.ts`); hiding a tab is
 * the page saying so, never the rule itself.
 */

/** Tabs whose whole content is a feature a harness agent does not have. */
const HARNESS_HIDDEN_TABS = ["Skills", "Advanced"] as const;

/** The Settings sections that apply: its memory. */
const HARNESS_SETTINGS_SECTIONS = ["memory"] as const;

export type HarnessAgentControlPolicy = {
  harness: AgentHarness;
  hiddenTabs: readonly string[];
  settingsSections: readonly string[];
  /** What is refused and what comes later, said once beside the tabs. */
  reason: string;
};

/** The policy for a harness agent's page, or null for any other agent. */
export function harnessAgentControlPolicy(
  agent: { executionKind?: AgentExecutionKind; harness?: AgentHarness } | null | undefined,
  agentName: string,
): HarnessAgentControlPolicy | null {
  if (!agent?.harness || agent.executionKind !== "acp") return null;
  const harnessName = acpHarnessDisplayName(agent.harness.id);
  return {
    harness: agent.harness,
    hiddenTabs: HARNESS_HIDDEN_TABS,
    settingsSections: HARNESS_SETTINGS_SECTIONS,
    reason: `${agentName} runs on ${harnessName}, which brings its own tools, skills, effort and compaction, and approves its own requests for now, so those tabs are not here; it works in no core team. Its Role and Instructions are what ${harnessName} reads at the start of every session. Spoken replies, calls, channels, jobs and schedules come later.`,
  };
}

/** The harness block as the page shows it, one line per setting. */
export function harnessAgentSettingsRows(harness: AgentHarness): Array<{ label: string; value: string }> {
  return [
    { label: "Harness", value: acpHarnessDisplayName(harness.id) },
    { label: "Machine", value: harness.machine ?? "This installation" },
    {
      label: "Home",
      value: harness.machine ? `Its own folder on ${harness.machine}` : (harness.home ?? "Its folder on this installation"),
    },
    { label: "Account", value: harness.account === "arc" ? "Arc's own provider" : "Its own login" },
    {
      label: "Reach",
      value:
        harness.reach === "folder" ? "Its home and extra folders" : "The whole computer, without the sandbox",
    },
    { label: "Read-only", value: harness.readOnly ? "Yes" : "No" },
    { label: "Model", value: harness.model ?? "The harness's own default" },
    { label: "Models it may use", value: harness.models.length > 0 ? harness.models.join(", ") : "Any its harness offers" },
    { label: "MCP servers", value: harness.mcpServers.length > 0 ? `Arc's, ${harness.mcpServers.join(", ")}` : "Arc's" },
  ];
}

/** What the page's Harness settings may offer, as `agent.harness.get` says. */
export type HarnessSettingChoices = {
  harnesses: string[];
  readOnly: Record<string, boolean>;
  mcpServers: Array<{ name: string; operatorOnly: boolean }>;
  /** The computers paired through Sidekick it may run on, by their names in the machines list. */
  machines: string[];
  /**
   * The models each account offers this agent as `provider/model` (the chat picker's own list, asked about the agent),
   * and what a chat with no default runs on now.
   */
  models: HarnessOfferedModels;
};

export type HarnessOfferedModels = {
  /** What Arc's accounts serve it. */
  arc: string[];
  /** What its own sign-in offers. */
  own: string[];
  automatic?: string;
};

/** The settings a person edits on the page: the harness block less the harness, which is fixed. */
export type HarnessSettingsDraft = Pick<
  AgentHarness,
  "machine" | "account" | "reach" | "readOnly" | "model" | "models" | "mcpServers"
>;

export function harnessSettingsDraft(harness: AgentHarness): HarnessSettingsDraft {
  return {
    machine: harness.machine,
    account: harness.account,
    reach: harness.reach,
    readOnly: harness.readOnly,
    model: harness.model,
    models: [...harness.models],
    mcpServers: [...harness.mcpServers],
  };
}

/** A list typed as text, one per comma or line, blanks dropped. */
export function readModelList(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((item) => item.trim()).filter(Boolean))];
}

/** What `agent.harness.set` is sent: only the settings the draft changed, or null when it changed none. */
export function harnessSettingsPatch(
  before: AgentHarness,
  draft: HarnessSettingsDraft,
): Partial<HarnessSettingsDraft> | null {
  const was = harnessSettingsDraft(before);
  const patch: Partial<HarnessSettingsDraft> = {};
  for (const key of Object.keys(was) as Array<keyof HarnessSettingsDraft>) {
    if (JSON.stringify(was[key]) !== JSON.stringify(draft[key])) {
      Object.assign(patch, { [key]: draft[key] });
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}
