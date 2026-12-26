/**
 * What an agent's stored lists become when it changes type. Pure.
 *
 * A type puts names of its own in an agent's stored lists: the coding type's
 * left-out tools, a worker's whole skill list. The rest is the operator's. So
 * a move takes the old type's names out, keeps the operator's, and lays them
 * over the new type's. Where the two disagree on a name, the operator's
 * choice stands. Where both deny a tool, the stored lists say so apart
 * (`operatorDeny`), so the denial is still the operator's when the type goes.
 */

import { AGENT_TYPE_NOUNS, type ChangeableAgentType } from "../../canon/agent-types.js";
import {
  DEPRECATED_FORCE_LOADED_SKILLS,
  DEPRECATED_FORCE_LOADED_TOOLS,
  isSupersededToolDefault,
  type PromptConfig,
} from "../prompt-config/config.js";
import { isStaleForceLoadedSkill } from "../prompt-config/operator-force-load.js";
import { normalizeToolName } from "../tool-policy-shared.js";
import { listGroups, type ToolGroup } from "../tools/policy/agent-groups.js";
import { planProfiledCreation } from "./creation.js";
import { AGENT_PROFILES, type AgentProfileId } from "./table.js";
import { workerKindForceLoadedSkills, workerKindHintedSkills, type WorkerKindId } from "./worker-kinds.js";

export type ToolLists = {
  alsoAllow: readonly string[];
  deny: readonly string[];
  /** The names in `deny` the operator denied although the type denies them too. */
  operatorDeny?: readonly string[] | undefined;
};

/** Tool lists as a change stores them. */
export type CarriedToolLists = { alsoAllow: string[]; deny: string[]; operatorDeny: string[] };

type LoadLists = { forceLoaded: readonly string[]; hinted: readonly string[] };

const NO_TOOL_LISTS: ToolLists = { alsoAllow: [], deny: [] };
const NO_LOAD_LISTS: LoadLists = { forceLoaded: [], hinted: [] };

/** The tool group and lists creation stores for an agent of this type. */
export function toolConfigOfType(type: ChangeableAgentType): { group: ToolGroup; alsoAllow: string[]; deny: string[] } {
  const { group, alsoAllow = [], deny } = planProfiledCreation({ profile: type, deny: [] }).toolConfig;
  return { group, alsoAllow, deny };
}

/** The names a profile itself puts in an agent's stored tool lists; none for one that takes its group as it is. */
function ownToolLists(profile: AgentProfileId): ToolLists {
  return profile === "worker" || profile === "coding" ? toolConfigOfType(profile) : NO_TOOL_LISTS;
}

/** The operator's part of an agent's stored tool lists: less what its profile put there. */
export function operatorToolLists(stored: ToolLists | null, profile: AgentProfileId): ToolLists {
  const own = ownToolLists(profile);
  const ownAllow = new Set(own.alsoAllow.map(normalizeToolName));
  const ownDeny = new Set(own.deny.map(normalizeToolName));
  const deniedToo = new Set((stored?.operatorDeny ?? []).map(normalizeToolName));
  return {
    alsoAllow: (stored?.alsoAllow ?? []).filter((name) => !ownAllow.has(normalizeToolName(name))),
    deny: (stored?.deny ?? []).filter((name) => {
      const tool = normalizeToolName(name);
      return !ownDeny.has(tool) || deniedToo.has(tool);
    }),
  };
}

/** The names in `deny` that the operator denied and the profile denies by itself. */
export function denialsShared(
  profile: AgentProfileId,
  deny: readonly string[],
  byOperator: readonly string[],
): string[] {
  const own = new Set(ownToolLists(profile).deny.map(normalizeToolName));
  const operator = new Set(byOperator.map(normalizeToolName));
  return deny.filter((name) => own.has(normalizeToolName(name)) && operator.has(normalizeToolName(name)));
}

/**
 * `operatorDeny` for an edit of an agent's lists that keeps its type: what it
 * held, and what this edit denies (`denied`) that the type denies as well.
 */
export function operatorDenyAfterEdit(
  stored: ToolLists | null,
  profile: AgentProfileId,
  deny: readonly string[],
  denied: readonly string[],
): string[] {
  const held = new Set((stored?.operatorDeny ?? []).map(normalizeToolName));
  return [
    ...new Set([...deny.filter((name) => held.has(normalizeToolName(name))), ...denialsShared(profile, deny, denied)]),
  ];
}

/**
 * Re-attach shared operator denials a pre-update page dropped when moving an
 * agent off a type with its own denials to another tool group, unless the save
 * explicitly allows the tool.
 */
export function keepOperatorDenialsForGroup(
  stored: ToolLists | null,
  alsoAllow: readonly string[],
  deny: readonly string[],
): string[] {
  const held = stored?.operatorDeny ?? [];
  if (held.length === 0) {
    return [...deny];
  }
  const allowed = new Set(alsoAllow.map(normalizeToolName));
  return [...new Set([...deny, ...held.filter((name) => !allowed.has(normalizeToolName(name)))])];
}

/** An agent's stored tool lists, moved from one profile to a type. */
export function carryToolLists(
  stored: ToolLists | null,
  from: AgentProfileId,
  to: ChangeableAgentType,
): CarriedToolLists {
  const operator = operatorToolLists(stored, from);
  const own = toolConfigOfType(to);
  const operatorAllow = new Set(operator.alsoAllow.map(normalizeToolName));
  const operatorDeny = new Set(operator.deny.map(normalizeToolName));
  const alsoAllow = [
    ...new Set([...operator.alsoAllow, ...own.alsoAllow.filter((name) => !operatorDeny.has(normalizeToolName(name)))]),
  ];
  const deny = [
    ...new Set([...operator.deny, ...own.deny.filter((name) => !operatorAllow.has(normalizeToolName(name)))]),
  ];
  return {
    alsoAllow,
    deny,
    operatorDeny: denialsShared(to, deny, operator.deny),
  };
}

/**
 * The lists a page sent for the new type, as it showed them. A page that says
 * which denials are the operator's is taken at its word. One loaded before it
 * could say left the shared ones out on the way back, so they are put in
 * again, unless it allows the tool. Deny always beats allow across spellings.
 */
export function acceptSentToolLists(
  sent: ToolLists,
  stored: ToolLists | null,
  from: AgentProfileId,
  to: ChangeableAgentType,
): CarriedToolLists {
  if (sent.operatorDeny) {
    const deny = [...sent.deny];
    const denied = new Set(deny.map(normalizeToolName));
    const alsoAllow = sent.alsoAllow.filter((name) => !denied.has(normalizeToolName(name)));
    return { alsoAllow, deny, operatorDeny: denialsShared(to, deny, sent.operatorDeny) };
  }
  const allowed = new Set(sent.alsoAllow.map(normalizeToolName));
  const held = (stored?.operatorDeny ?? []).filter((name) => !allowed.has(normalizeToolName(name)));
  const deny = [...new Set([...sent.deny, ...held])];
  const denied = new Set(deny.map(normalizeToolName));
  const alsoAllow = sent.alsoAllow.filter((name) => !denied.has(normalizeToolName(name)));
  return { alsoAllow, deny, operatorDeny: denialsShared(to, deny, operatorToolLists(stored, from).deny) };
}

function skillsOf(profile: AgentProfileId, kind: WorkerKindId): LoadLists {
  return profile === "worker"
    ? { forceLoaded: workerKindForceLoadedSkills(kind), hinted: workerKindHintedSkills(kind) }
    : { forceLoaded: AGENT_PROFILES[profile].forceLoadedSkills, hinted: AGENT_PROFILES[profile].hintedSkills };
}

function toolsLoadedBy(profile: AgentProfileId): LoadLists {
  return { forceLoaded: AGENT_PROFILES[profile].forceLoadedTools, hinted: AGENT_PROFILES[profile].hintedTools };
}

/**
 * The stored lists less the old profile's, over the new one's. With nothing of
 * the operator's force-loaded, `storesOwn` false leaves that list empty, which
 * reads as the profile's own; a copy written here would go stale.
 */
function carryLoadLists(
  stored: LoadLists,
  from: LoadLists,
  to: LoadLists,
  storesOwn: boolean,
): { forceLoaded: string[]; hinted: string[] } {
  const forced = stored.forceLoaded.filter(
    (name) => !from.forceLoaded.includes(name) && !to.forceLoaded.includes(name),
  );
  const loaded = new Set([...to.forceLoaded, ...forced]);
  const hinted = stored.hinted.filter((name) => !from.hinted.includes(name) && !loaded.has(name));
  return {
    forceLoaded: storesOwn || forced.length > 0 ? [...loaded] : [],
    hinted: [...new Set([...to.hinted, ...hinted])],
  };
}

/**
 * An agent's prompt-config.json, moved from one profile to a type: its skills
 * and its loaded tools. The base prompt's text and the file switches are the
 * operator's and stay as they are.
 */
export function carryPromptConfig(
  config: PromptConfig,
  from: AgentProfileId,
  to: ChangeableAgentType,
  kind: WorkerKindId,
): PromptConfig {
  const skills = config.skills ?? NO_LOAD_LISTS;
  const storedTools = config.tools ?? NO_LOAD_LISTS;
  // An old build's default is no choice of the operator's, as every read takes it.
  const tools = isSupersededToolDefault(storedTools.forceLoaded) ? { ...storedTools, forceLoaded: [] } : storedTools;
  return {
    ...config,
    skills: carryLoadLists(
      {
        ...skills,
        forceLoaded: skills.forceLoaded.filter(
          (name) => !DEPRECATED_FORCE_LOADED_SKILLS.includes(name) && !isStaleForceLoadedSkill(name),
        ),
      },
      skillsOf(from, kind),
      skillsOf(to, kind),
      AGENT_PROFILES[to].exact !== true,
    ),
    tools: carryLoadLists(
      { ...tools, forceLoaded: tools.forceLoaded.filter((name) => !DEPRECATED_FORCE_LOADED_TOOLS.includes(name)) },
      toolsLoadedBy(from),
      toolsLoadedBy(to),
      false,
    ),
  };
}

/** A type as the Tools page's picker shows it, with the lists it puts on an agent. */
export type AgentTypeInfo = {
  id: ChangeableAgentType;
  label: string;
  /** "a coding agent", as a sentence names it. */
  noun: string;
  description: string;
  group: ToolGroup;
  alsoAllow: string[];
  deny: string[];
};

const CODING_LABEL = "Coding";
const CODING_DESCRIPTION =
  "Background coding work. Starts light, with file and shell tools ready from the first message, and without the tools that only work in the web interface.";

/** The types an agent can be moved between, for the Tools page. The worker is worded as its group is. */
export function listAgentTypes(): AgentTypeInfo[] {
  const worker = listGroups().find((group) => group.id === AGENT_PROFILES.worker.toolGroup);
  return [
    {
      id: "worker",
      label: worker?.label ?? "Worker",
      noun: AGENT_TYPE_NOUNS.worker,
      description: worker?.description ?? "",
      ...toolConfigOfType("worker"),
    },
    {
      id: "coding",
      label: CODING_LABEL,
      noun: AGENT_TYPE_NOUNS.coding,
      description: CODING_DESCRIPTION,
      ...toolConfigOfType("coding"),
    },
  ];
}
