/**
 * The writes of routing profiles (`profiles.ts`), as changes to the one routing table: the only place a profile is
 * written, so the page and the tool cannot rebuild one differently (one writer once dropped a rule's option at a limit
 * by rebuilding the rule by hand). Pure: each takes the table and answers the new one, or why not.
 *
 * - A built-in profile is its harness's `harness:<name>` rule: its chain and its option at a limit are written into that
 *   rule, which is made when the harness has none. Its name is the harness's. Resetting it removes the rule, so the
 *   harness is back on Arc's own models for it.
 * - A custom profile is a routing list. One in use (by a harness agent, an agent's route, a rule or the default) is not
 *   removed: the answer names who uses it.
 */

import { describeChainEntryError, formatChainEntry, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingOnLimit, RoutingRule } from "../../config/types.model-routing.js";
import { harnessRoutingScope } from "../harness-scope.js";
import { findHarnessRule } from "./harness-rule.js";
import { isRoutingProfileId, ROUTING_PROFILE_LABEL_MAX } from "./profile-id.js";
import { harnessOfBuiltInProfile } from "./profiles.js";

/** The most models a profile holds. */
export const ROUTING_PROFILE_MAX_MODELS = 32;

/** A profile's write: `models` left out keeps its chain (a change of name or option at a limit alone). */
export type RoutingProfileWrite = { id: string; label?: string; models?: string[]; onLimit?: RoutingOnLimit };

export type ProfileWriteResult =
  | { ok: true; table: ModelRoutingConfig }
  | {
      ok: false;
      error: "invalid_profile" | "unknown_profile" | "profile_in_use" | "profile_picks_otherwise";
      message: string;
    };

const refuse = (error: Exclude<ProfileWriteResult, { ok: true }>["error"], message: string): ProfileWriteResult => ({
  ok: false,
  error,
  message,
});

/** Who uses a profile: harness agents that name it, agents whose own route is it, other rules, and the default route. */
export type RoutingProfileUses = { harnessAgents: string[]; agents: string[]; rules: string[]; default: boolean };

/** The harness agents' rows the uses are read from: each agent's harness and the profile it names. */
export type HarnessAgentProfileRow = { agentId: string; harness: string; routingProfile: string | null };

function listRuleOf(rule: RoutingRule, id: string): boolean {
  return "list" in rule.use && rule.use.list === id;
}

/** The agent a rule is the own route of (one condition, on the agent), if it is one. */
function laneAgentOf(rule: RoutingRule): string | undefined {
  const only = rule.when.length === 1 ? rule.when[0] : undefined;
  if (only?.provider !== "agent" || (only.op ?? "eq") !== "eq") {
    return undefined;
  }
  return typeof only.value === "string" ? only.value : undefined;
}

export function routingProfileUses(
  table: ModelRoutingConfig,
  id: string,
  harnessAgents: readonly HarnessAgentProfileRow[],
): RoutingProfileUses {
  const agents: string[] = [];
  const rules: string[] = [];
  for (const rule of table.rules ?? []) {
    if (!listRuleOf(rule, id)) {
      continue;
    }
    const agent = laneAgentOf(rule);
    if (agent) {
      agents.push(agent);
    } else {
      rules.push(rule.id);
    }
  }
  return {
    harnessAgents: harnessAgents
      .filter((row) => (row.routingProfile ?? HARNESSES[row.harness as keyof typeof HARNESSES]?.routingProfile) === id)
      .map((row) => row.agentId),
    agents,
    rules,
    default: table.default !== undefined && "list" in table.default && table.default.list === id,
  };
}

function checkedModels(models: unknown): string[] | string {
  if (!Array.isArray(models) || models.some((model) => typeof model !== "string")) {
    return "models is a list of models written as provider/model.";
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of models as string[]) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const parsed = splitTrailingThinkingLevel(trimmed);
    const entryError = describeChainEntryError(trimmed, parsed);
    if (entryError !== undefined) {
      return entryError;
    }
    if (!parsed.ref.includes("/")) {
      return "models is a list of models written as provider/model.";
    }
    const canonical = formatChainEntry(parsed.ref, parsed.thinking ?? null, parsed.harness ?? null);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      cleaned.push(canonical);
    }
  }
  if (cleaned.length === 0) {
    return "A routing profile needs at least one model.";
  }
  if (cleaned.length > ROUTING_PROFILE_MAX_MODELS) {
    return `A routing profile holds at most ${ROUTING_PROFILE_MAX_MODELS} models.`;
  }
  return cleaned;
}

/** `harness-<name>`, or the first of `harness-<name>-2`, `-3` ... that no rule has. */
function freeRuleId(rules: readonly RoutingRule[], harness: string): string {
  const taken = new Set(rules.map((rule) => rule.id));
  const base = `harness-${harness}`;
  if (!taken.has(base)) {
    return base;
  }
  let n = 2;
  while (taken.has(`${base}-${n}`)) {
    n += 1;
  }
  return `${base}-${n}`;
}

/** The table with one profile written. */
export function withRoutingProfile(
  table: ModelRoutingConfig,
  write: RoutingProfileWrite,
  cfg?: PlayerOneConfig,
): ProfileWriteResult {
  if (!isRoutingProfileId(write.id)) {
    return refuse(
      "invalid_profile",
      "A routing profile's id is lower case letters, digits and dashes, starting with a letter or digit, at most 48 long.",
    );
  }
  const models = write.models === undefined ? undefined : checkedModels(write.models);
  if (typeof models === "string") {
    return refuse("invalid_profile", models);
  }
  const label = write.label?.trim();
  if (label !== undefined && label.length > ROUTING_PROFILE_LABEL_MAX) {
    return refuse("invalid_profile", `A routing profile's name is at most ${ROUTING_PROFILE_LABEL_MAX} characters.`);
  }
  const harness = harnessOfBuiltInProfile(write.id);
  if (harness) {
    if (label && label !== HARNESSES[harness].displayName) {
      return refuse("invalid_profile", `The built-in profile ${write.id} keeps its harness's name.`);
    }
    const rules = [...(table.rules ?? [])];
    const found = findHarnessRule(harness, cfg, table);
    const index = found ? rules.findIndex((rule) => rule.id === found.id) : -1;
    const existing = index >= 0 ? rules[index] : undefined;
    if (!models) {
      // Its option at a limit alone: kept on whatever rule the harness has, however that rule picks its models.
      if (!existing) {
        return refuse(
          "invalid_profile",
          `Choose ${HARNESSES[harness].displayName}'s models first: its option at a limit is saved with them.`,
        );
      }
      rules[index] = write.onLimit ? { ...existing, onLimit: write.onLimit } : existing;
      return { ok: true, table: { ...table, rules } };
    }
    if (existing && !("models" in existing.use && !("auto" in existing.use))) {
      return refuse(
        "profile_picks_otherwise",
        `${HARNESSES[harness].displayName}'s rule picks its models another way (a list, a role, a need or Auto): change it in Advanced Routing, or remove that rule first.`,
      );
    }
    const onLimit = write.onLimit ?? existing?.onLimit;
    const rule: RoutingRule = existing
      ? { ...existing, use: { models } }
      : {
          id: freeRuleId(rules, harness),
          enabled: true,
          when: [{ provider: "scope", value: harnessRoutingScope(harness) }],
          use: { models },
        };
    const next: RoutingRule = onLimit ? { ...rule, onLimit } : rule;
    if (index >= 0) {
      rules[index] = next;
    } else {
      rules.push(next);
    }
    return { ok: true, table: { ...table, rules } };
  }
  const before = table.lists?.[write.id];
  const chain = models ?? before?.models;
  if (!chain) {
    return refuse("invalid_profile", "A new routing profile needs its models.");
  }
  const onLimit = write.onLimit ?? before?.onLimit;
  const name = label || before?.label;
  return {
    ok: true,
    table: {
      ...table,
      lists: {
        ...table.lists,
        [write.id]: { ...(name ? { label: name } : {}), models: chain, ...(onLimit ? { onLimit } : {}) },
      },
    },
  };
}

/** The table with a custom profile removed, or a built-in one reset to Arc's own models. */
export function withoutRoutingProfile(
  table: ModelRoutingConfig,
  id: string,
  harnessAgents: readonly HarnessAgentProfileRow[],
  cfg?: PlayerOneConfig,
): ProfileWriteResult {
  const harness = isRoutingProfileId(id) ? harnessOfBuiltInProfile(id) : undefined;
  if (harness) {
    const found = findHarnessRule(harness, cfg, table);
    return {
      ok: true,
      table: found ? { ...table, rules: (table.rules ?? []).filter((rule) => rule.id !== found.id) } : table,
    };
  }
  if (!isRoutingProfileId(id) || !table.lists?.[id]) {
    return refuse("unknown_profile", `There is no routing profile '${id.slice(0, 48)}'.`);
  }
  const uses = routingProfileUses(table, id, harnessAgents);
  const users = [
    ...uses.harnessAgents.map((agent) => `the agent ${agent}`),
    ...uses.agents.map((agent) => `the agent ${agent}'s route`),
    ...uses.rules.map((rule) => `the rule ${rule}`),
    ...(uses.default ? ["the default route"] : []),
  ];
  if (users.length > 0) {
    return refuse(
      "profile_in_use",
      `The routing profile ${id} is in use by ${users.join(", ")}. Point them at another profile first.`,
    );
  }
  const { [id]: _removed, ...lists } = table.lists;
  return { ok: true, table: { ...table, lists } };
}
