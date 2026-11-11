/**
 * Creating an agent with a profile its creator chose (`agent_create` and
 * `agent_forge`, phase 2 of private-repo/1p/plans/agent-profiles/PLAN.md).
 *
 * The choice makes the new agent start lean: a lean profile, less the tools
 * its creator takes away. It is not a way to hand out authority. Creation
 * without a profile already gives the worker's tools, a chosen profile gives
 * that group's template less the denied names, and a creator can add nothing,
 * so no agent gets a tool this way that it would not have had without it. The
 * one exception is the profile's own: a tool its table entry declares in
 * place of one of the group's (`inPlaceOf`, the coding profile's
 * `teammate_send` for `teammate`), which does strictly less than the tool it
 * replaces. That is why nothing here compares the new agent with its creator
 * or asks the operator.
 *
 * The choice is a `chosen` row of `agent_profiles` in 1p.db (`store.ts`), which
 * is what the resolver answers with from then on. The resolver decides the
 * agent's prompt blocks, and an exact profile's row (the coding profile) also
 * decides its skills and loaded tools (`chosen.ts`), so nothing of those is
 * stored. The rest is not yet read from the row, so creation stores it where
 * it is read today: the tool group, the denied names, the profile's own
 * left-out tools among them, and the tools it holds in place of others, as
 * the agent's tool override (plugin-state `toolConfig`), so the boot sweep and
 * every TOOL_CONFIG_VERSION reconcile rebuild the same policy; and the worker
 * profile's skills in its prompt-config.json, the way a forged or sandboxed
 * agent's are.
 */

import { readWorkspaceTemplateAsset } from "../../canon/workspace-template-assets.js";
import { loadConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getDefaultConfig, readPromptConfig, writePromptConfig, type PromptConfig } from "../prompt-config/config.js";
import { isActiveSandboxMode } from "../sandbox/sandboxed-agents.js";
import { normalizeToolName } from "../tool-policy-shared.js";
import { resolveTools, type ResolvedToolConfig, type ToolGroup } from "../tools/policy/agent-groups.js";
import { setAgentToolConfig } from "../tools/registry/agent-tool-config.js";
import { isKnownToolName } from "../tools/rpc.js";
import { parseCreationProfile, type CreationProfileChoice, type CreationProfileRefusal } from "./choice.js";
import { guessAgentProfile } from "./guess.js";
import { forgetAgentProfileRowOfNewAgent, recordChosenAgentProfile, writeGuessedAgentProfiles } from "./store.js";
import { AGENT_PROFILES, isAgentProfileId } from "./table.js";

const log = createSubsystemLogger("agent-profiles");

export type ProfiledCreationPlan = {
  profile: CreationProfileChoice["profile"];
  /**
   * The stored override: the profile's group, less what the profile leaves out
   * and what the creator took away, with the tools the profile holds in place
   * of others. `alsoAllow` is absent when there are none.
   */
  toolConfig: { group: ToolGroup; deny: string[]; alsoAllow?: string[] };
};

/**
 * What a creation with a chosen profile stores. Pure.
 *
 * The tools a profile leaves out of its group (the coding profile's
 * web-interface tools) are denied with the creator's, so the agent's tools
 * are its group's less a deny list however they are resolved.
 *
 * The group's lists are filtered by exact name while the policy matches a
 * deny after `normalizeToolName`, so a denied tool is also denied under each
 * spelling the group writes it in (`oc_message` for `message`): otherwise the
 * allowlist readers would still show a tool the agent cannot call.
 *
 * A tool the profile holds in place of one of the group's (the coding
 * profile's `teammate_send` for `teammate`) is the one name added: the tool it
 * replaces is denied and it is allowed by name. A replacement the creator took
 * away is not made, and the group's own tool stays, as the floor would keep it
 * anyway (tools/policy/teammate-tools.ts).
 */
export function planProfiledCreation(choice: CreationProfileChoice): ProfiledCreationPlan {
  const { toolGroup: group, withoutTools = [], inPlaceOf = {} } = AGENT_PROFILES[choice.profile];
  const groupTools = resolveTools(group).alsoAllow ?? [];
  const takenAway = new Set(choice.deny.map(normalizeToolName));
  const replacements = Object.entries(inPlaceOf).filter(
    ([replaced, held]) => groupTools.includes(replaced) && !takenAway.has(normalizeToolName(held)),
  );
  const deny = [...withoutTools, ...replacements.map(([replaced]) => replaced), ...choice.deny];
  const denied = new Set(deny.map(normalizeToolName));
  const groupSpellings = groupTools.filter((name) => denied.has(normalizeToolName(name)));
  const alsoAllow = replacements.map(([, held]) => held).toSorted();
  return {
    profile: choice.profile,
    toolConfig: {
      group,
      deny: [...new Set([...deny, ...groupSpellings])].toSorted(),
      ...(alsoAllow.length > 0 ? { alsoAllow } : {}),
    },
  };
}

/**
 * Whether this instance jails an agent that has no sandbox block of its own,
 * as a new agent created outside the jail has none. An unreadable config
 * answers yes, so that no profile is written on a guess.
 */
export function instanceJailsNewAgents(): boolean {
  try {
    return isActiveSandboxMode(loadConfig().agents?.defaults?.sandbox);
  } catch {
    return true;
  }
}

/**
 * A creation's `profile` and `tools` arguments, checked at the boundary: no
 * plan for creation as before profiles or for a sandboxed agent, which keeps
 * the jail's rules; else what to store.
 *
 * On an instance whose default is a jail, the new agent is jailed whatever it
 * is called, and a lean profile's skills would replace the jail's own prompt
 * (`sandbox-agent-core` and the rest; check of phase 2, 2026-11-11). So a
 * profile or tools there are refused, not mapped to `public`, as every other
 * choice this does not take is refused.
 */
export function planCreationProfile(
  input: {
    profile?: unknown;
    tools?: unknown;
    sandbox?: unknown;
  },
  deps: { jailsNewAgents?: () => boolean } = {},
): { ok: true; plan?: ProfiledCreationPlan } | CreationProfileRefusal {
  const parsed = parseCreationProfile(input, { isKnownTool: isKnownToolName });
  if (!parsed.ok) {
    return parsed;
  }
  if (!parsed.choice) {
    return { ok: true };
  }
  if ((deps.jailsNewAgents ?? instanceJailsNewAgents)()) {
    return {
      ok: false,
      error: "profile_under_default_jail",
      message:
        "This instance jails every new agent, so a new agent's profile is the jail's: leave profile and tools out, or pass sandbox: true with profile 'public'.",
    };
  }
  return { ok: true, plan: planProfiledCreation(parsed.choice) };
}

/**
 * The new agent's registered tool policy: its profile's group as the template
 * writes it, less the denied names. The stored override resolves to the same
 * policy at every boot, which then adds the operator's dynamic tools for the
 * group, as it does for an agent created without a profile.
 */
export function profiledToolPolicy(plan: ProfiledCreationPlan): ResolvedToolConfig {
  const { group, deny, alsoAllow } = plan.toolConfig;
  return resolveTools(group, { deny, ...(alsoAllow ? { alsoAllow } : {}) });
}

/**
 * The profile's skills, written into the new agent's prompt-config.json: the
 * file its workspace was seeded with, or the profile's default one. A config a
 * previous agent of the same id left is kept but for its skills, which are the
 * new agent's choice.
 *
 * An exact profile's skills and loaded tools are read from the agent's row, so
 * its file stores none: a list written here would be a copy to go stale. What
 * a previous agent of the id stored is cleared, since a stored skill adds to
 * the profile's and a stored tool list replaces it.
 */
export async function seedProfileSkills(workspace: string, profile: ProfiledCreationPlan["profile"]): Promise<void> {
  const base: PromptConfig = (await readPromptConfig(workspace)) ?? getDefaultConfig(profile);
  const { forceLoadedSkills, hintedSkills, exact } = AGENT_PROFILES[profile];
  await writePromptConfig(
    workspace,
    exact
      ? { ...base, skills: { forceLoaded: [], hinted: [] }, tools: { forceLoaded: [], hinted: [] } }
      : { ...base, skills: { forceLoaded: [...forceLoadedSkills], hinted: [...hintedSkills] } },
  );
}

/**
 * The role text an agent of this profile starts with when its creator writes
 * none (the coding profile's: look for a repository's AGENTS.md and CLAUDE.md).
 * Undefined for a profile that has none, and for anything that is no profile.
 */
export function profileRoleText(profile: unknown): string | undefined {
  const template = isAgentProfileId(profile) ? AGENT_PROFILES[profile].roleTemplate : undefined;
  return template ? readWorkspaceTemplateAsset("roles", `${template}.md`) : undefined;
}

/**
 * What the new agent keeps of its creation, settled once its registration is
 * durable and so only by the creation that registered it: a same-id creation
 * that lost writes nothing here, and the winner's row and stored deny stay
 * the winner's.
 *
 * With a chosen profile that is its tool override and its chosen row. An agent
 * created without one loses whatever row an earlier agent of its id left and
 * gets its guessed row now, the one the next boot's fill would write
 * (`fill.ts`), so no agent waits for a restart to have a row.
 *
 * Never throws, since the agent exists by now. What could not be stored is
 * returned as sentences for the creator. The registration already carries the
 * denied tools; without the stored override the next boot's sweep gives the
 * agent its group's whole template, and without the row it resolves by the
 * inference.
 */
export async function settleProfiledCreation(
  agentId: string,
  plan: ProfiledCreationPlan | undefined,
): Promise<string[]> {
  if (!plan) {
    forgetAgentProfileRowOfNewAgent(agentId);
    try {
      await writeGuessedAgentProfiles({ guesses: [{ agentId, ...guessAgentProfile(agentId) }] });
    } catch (error) {
      // A record only: the boot's fill writes it if this could not.
      log.warn(`the guessed profile of new agent ${agentId} could not be recorded: ${formatErrorMessage(error)}`);
    }
    return [];
  }
  const notes: string[] = [];
  try {
    await setAgentToolConfig(agentId, plan.toolConfig);
  } catch (error) {
    const reason = formatErrorMessage(error);
    log.warn(`the tool override of new agent ${agentId} (${plan.profile} profile) could not be stored: ${reason}`);
    notes.push(
      `The agent's tool override could not be stored (${reason}). The denied tools are off it now and come back at the next restart; deny them again on its Tools tab.`,
    );
  }
  try {
    await recordChosenAgentProfile({ agentId, profile: plan.profile });
  } catch (error) {
    const reason = formatErrorMessage(error);
    log.warn(`the ${plan.profile} profile chosen for agent ${agentId} could not be recorded in 1p.db: ${reason}`);
    notes.push(
      AGENT_PROFILES[plan.profile].exact
        ? `The ${plan.profile} profile could not be recorded (${reason}), and nothing records it later. The agent has the profile's tools, and from now on it carries an ordinary worker's skills and base prompt.`
        : `The ${plan.profile} profile could not be recorded (${reason}). The agent has the profile's tools and skills, and is otherwise treated as the profile its registration suggests.`,
    );
  }
  return notes;
}

/** What a creation with a chosen profile reports: the profile, its tools, and what could not be stored. */
export function profiledCreationResult(plan: ProfiledCreationPlan, notStored: readonly string[]) {
  return {
    profile: plan.profile,
    tools: { ...plan.toolConfig },
    ...(notStored.length > 0 ? { profileNotes: [...notStored] } : {}),
  };
}
