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
 * is what the resolver answers with from then on. The row and the override
 * are written once the registration is durable, with everything else that is
 * settled then (`agent-record/settle.ts`). The resolver decides the
 * agent's prompt blocks, and an exact profile's row (the coding profile) also
 * decides its skills and loaded tools (`row.ts`), so nothing of those is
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
import { getDefaultConfig, readPromptConfig, writePromptConfig, type PromptConfig } from "../prompt-config/config.js";
import { isActiveSandboxMode } from "../sandbox/sandboxed-agents.js";
import { normalizeToolName } from "../tool-policy-shared.js";
import { resolveTools, type ResolvedToolConfig, type ToolGroup } from "../tools/policy/agent-groups.js";
import { isKnownToolName } from "../tools/rpc.js";
import { parseCreationProfile, type CreationProfileChoice, type CreationProfileRefusal } from "./choice.js";
import { AGENT_PROFILES, isAgentProfileId } from "./table.js";

export type ProfiledCreationPlan = {
  profile: CreationProfileChoice["profile"];
  /**
   * The stored override: the profile's group, less what the profile leaves out
   * and what the creator took away, with the tools the profile holds in place
   * of others. `alsoAllow` is absent when there are none, and so is
   * `operatorDeny`: the names the creator took away that the profile leaves
   * out too, which stay denied if the agent's type is changed.
   */
  toolConfig: { group: ToolGroup; deny: string[]; alsoAllow?: string[]; operatorDeny?: string[] };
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
  const leftOut = [...withoutTools, ...replacements.map(([replaced]) => replaced)];
  const denied = new Set([...leftOut, ...choice.deny].map(normalizeToolName));
  const groupSpellings = groupTools.filter((name) => denied.has(normalizeToolName(name)));
  const deny = [...new Set([...leftOut, ...choice.deny, ...groupSpellings])].toSorted();
  const leftOutNames = new Set(leftOut.map(normalizeToolName));
  const operatorDeny = deny.filter(
    (name) => leftOutNames.has(normalizeToolName(name)) && takenAway.has(normalizeToolName(name)),
  );
  const alsoAllow = replacements.map(([, held]) => held).toSorted();
  return {
    profile: choice.profile,
    toolConfig: {
      group,
      deny,
      ...(alsoAllow.length > 0 ? { alsoAllow } : {}),
      ...(operatorDeny.length > 0 ? { operatorDeny } : {}),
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
 * a previous agent of the id stored is cleared, since a stored skill list or
 * tool list replaces the profile's own.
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
 * The domain an agent of this profile is given when its creator names none
 * (the coding profile's: coding). Undefined for a profile that has none, and
 * for anything that is no profile: such a creation needs the creator's.
 */
export function profileDefaultDomain(profile: unknown): string | undefined {
  return isAgentProfileId(profile) ? AGENT_PROFILES[profile].domain : undefined;
}

/** What a creation with a chosen profile reports: the profile, its tools, and what could not be stored. */
export function profiledCreationResult(plan: ProfiledCreationPlan, notStored: readonly string[]) {
  const { group, deny, alsoAllow } = plan.toolConfig;
  return {
    profile: plan.profile,
    tools: { group, deny, ...(alsoAllow ? { alsoAllow } : {}) },
    ...(notStored.length > 0 ? { profileNotes: [...notStored] } : {}),
  };
}
