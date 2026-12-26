/**
 * Routing profiles: named, ordered lists of models with an option at a limit, which a coding harness (and an Arc agent's
 * lane) is pointed at. Frank, 22 Nov 2026: harnesses call Arc's endpoint, "observe the routing profile select
 * (claudecode/codex/whatever/custom ones) and then route appropriately", and "the router should supply the models per
 * profile, managed by Arc". They live in the one routing store (decision `routing is one store and one set of calls`):
 * a profile is a view of it, never a store of its own.
 *
 * Two kinds, read the same way:
 *
 * - **Built in, one per harness** (its definition's `routingProfile`, `canon/harnesses/`): a view of that harness's
 *   `harness:<name>` rule (`harness-rule.ts`), which Admin › Harnesses edits. With no rule it is Arc's own models for the
 *   harness's family (`harnessCatalogueModels`), so it follows the catalogue until the operator sets one.
 * - **Custom**: a routing list (`lists[id]`), with its own option at a limit.
 *
 * A profile never names an account: the accounts a harness reaches stay its own list (`gateway/harness-pool/list.ts`).
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import {
  HARNESS_IDS,
  HARNESSES,
  type HarnessId,
  harnessDefinitionOf,
  harnessIdOf,
} from "../../canon/harnesses/index.js";
import type { EffortLevel } from "../../catalog/catalogue-format.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  DEFAULT_ON_LIMIT,
  type ModelRoutingConfig,
  type RoutingListRef,
  type RoutingOnLimit,
} from "../../config/types.model-routing.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { harnessCatalogueModels } from "../harness-model.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { modelKey } from "../model-selection.js";
import { findHarnessRule } from "./harness-rule.js";
import { listRefModels } from "./list-ref.js";
import { isRoutingProfileId } from "./profile-id.js";
import { readRoutingTable } from "./store.js";

const log = createSubsystemLogger("agents/routing-profiles");

export type RoutingProfile = {
  id: string;
  label: string;
  /** Its entries, primary first (`provider/model[level]`), a rule's named list's too; empty when its rule picks otherwise. */
  models: string[];
  onLimit: RoutingOnLimit;
  /** A built-in profile: the harness whose rule it is. */
  harness?: HarnessId;
  /** A built-in profile whose harness has no rule: Arc's own models for it, which follow the catalogue. */
  followsCatalogue?: true;
  /**
   * A built-in profile whose rule picks its models some other way than a chain (a list, a role, a need, Auto): its
   * models are the router's answer, and it is edited in Advanced Routing.
   */
  ruleUse?: RoutingListRef;
  /** Its entries (or, for a rule on a list, that list's) naming an account that an agent wrote, as `provider/model@account` (`agent-named-entries.ts`). */
  agentNamed?: string[];
};

/** The harness whose built-in profile `id` is; undefined for a custom one. */
export function harnessOfBuiltInProfile(id: string): HarnessId | undefined {
  return HARNESS_IDS.find((harness) => HARNESSES[harness].routingProfile === id);
}

/** The built-in profile of a harness (`claude` is `claude-code`); undefined for a name that is no harness. */
export function builtInProfileOf(harness: string | undefined): string | undefined {
  return harnessDefinitionOf(harness)?.routingProfile;
}

function builtInProfile(
  harness: HarnessId,
  table: ModelRoutingConfig,
  cfg: PlayerOneConfig | undefined,
): RoutingProfile {
  const definition = HARNESSES[harness];
  const base = { id: definition.routingProfile, label: definition.displayName, harness };
  const rule = findHarnessRule(harness, cfg, table);
  if (rule) {
    const inline = "models" in rule.use && !("auto" in rule.use);
    const agentNamed = [
      ...new Set([
        ...(table.agentNamed?.[`rule:${rule.id}`] ?? []),
        ...("list" in rule.use ? (table.agentNamed?.[`list:${rule.use.list}`] ?? []) : []),
      ]),
    ];
    return {
      ...base,
      models: inline || "list" in rule.use ? [...listRefModels(table, rule.use)] : [],
      onLimit: rule.onLimit ?? DEFAULT_ON_LIMIT,
      ...(inline ? {} : { ruleUse: rule.use }),
      ...(agentNamed.length > 0 ? { agentNamed } : {}),
    };
  }
  let models: string[] = [];
  try {
    models = harnessCatalogueModels(harness);
  } catch (error) {
    log.warn(`evt=routing-profile-catalogue-unread harness=${harness} error=${String(error)}`);
  }
  return { ...base, models, onLimit: DEFAULT_ON_LIMIT, followsCatalogue: true };
}

/**
 * Every profile, the built-in ones first in the harnesses' order, then the custom ones in the table's order. A stored
 * list whose id a harness's profile takes is no profile of its own (the built-in one wins). Throws when the table
 * cannot be read.
 */
export function readRoutingProfiles(
  opts: { table?: ModelRoutingConfig; cfg?: PlayerOneConfig } = {},
): RoutingProfile[] {
  const table = opts.table ?? readRoutingTable();
  // A harness on its own sign-in (Antigravity CLI) takes no models from Arc, so it has no profile to list.
  const builtIn = HARNESS_IDS.filter((harness) => HARNESSES[harness].endpoint).map((harness) =>
    builtInProfile(harness, table, opts.cfg),
  );
  const custom = Object.entries(table.lists ?? {})
    .filter(([id]) => isRoutingProfileId(id) && harnessOfBuiltInProfile(id) === undefined)
    .map(
      ([id, list]): RoutingProfile => ({
        id,
        label: list.label?.trim() || id,
        models: [...list.models],
        onLimit: list.onLimit ?? DEFAULT_ON_LIMIT,
      }),
    );
  return [...builtIn, ...custom];
}

/** One profile, or undefined when there is none of that id. Throws when the table cannot be read. */
export function readRoutingProfile(
  id: string,
  opts: { table?: ModelRoutingConfig; cfg?: PlayerOneConfig } = {},
): RoutingProfile | undefined {
  if (!isRoutingProfileId(id)) {
    return undefined;
  }
  const table = opts.table ?? readRoutingTable();
  const harness = harnessOfBuiltInProfile(id);
  if (harness) {
    return builtInProfile(harness, table, opts.cfg);
  }
  const list = table.lists?.[id];
  const agentNamed = table.agentNamed?.[`list:${id}`];
  return list
    ? {
        id,
        label: list.label?.trim() || id,
        models: [...list.models],
        onLimit: list.onLimit ?? DEFAULT_ON_LIMIT,
        ...(agentNamed ? { agentNamed } : {}),
      }
    : undefined;
}

/**
 * The profile a harness session reads: the one its agent names, else its harness's built-in one. Undefined for a
 * harness Arc does not know.
 */
export function sessionRoutingProfileId(harness: string, named: string | null | undefined): string | undefined {
  return named ?? builtInProfileOf(harnessIdOf(harness));
}

/**
 * The thinking level written on the entry naming `ref` (`provider/model`) in routing profile `profileId`.
 * `hasChain` is true when that profile exists with an inline model chain (so callers do not fall through from a
 * custom profile onto the harness's built-in rule). Best-effort: never throws.
 */
export function resolveProfileEntryThinking(
  profileId: string,
  ref: string,
  opts: { table?: ModelRoutingConfig; cfg?: PlayerOneConfig } = {},
): { hasChain: boolean; thinking?: EffortLevel } {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash >= ref.length - 1) {
    return { hasChain: false };
  }
  const target = modelKey(ref.slice(0, slash), ref.slice(slash + 1));
  try {
    const profile = readRoutingProfile(profileId, opts);
    if (!profile || profile.models.length === 0) {
      return { hasChain: false };
    }
    for (const entry of profile.models) {
      const parsed = splitTrailingThinkingLevel(entry);
      if (parsed.invalidThinking !== undefined || parsed.invalidHarness !== undefined) {
        continue;
      }
      const bare = splitTrailingAuthProfile(parsed.ref).model.trim();
      const entrySlash = bare.indexOf("/");
      if (entrySlash <= 0 || entrySlash >= bare.length - 1) {
        continue;
      }
      if (modelKey(bare.slice(0, entrySlash), bare.slice(entrySlash + 1)) === target) {
        return { hasChain: true, ...(parsed.thinking ? { thinking: parsed.thinking } : {}) };
      }
    }
    return { hasChain: true };
  } catch {
    return { hasChain: false };
  }
}
