/**
 * Agent model chains that name a removed account by `@profile` (Use in Arc, T-1206, plan section 05): the boot pass
 * only. An install whose router accounts went through the virtual-account migration holds `model@<router account>`
 * entries in its agents' model settings (`agents.defaults.model`, each agent's `model`, and their `subagents.model`),
 * and a router account removed later leaves them dead. Each such entry is removed, as a routing rule's is
 * (`removed-account-entries.ts`); the rest of the chain moves up in its order, as the chain itself would at run time.
 * A setting left with no model is removed, so the agent takes routing's own answer.
 *
 * Written through the config's own locked writer (`mutateConfigFile`), with its unlocked "nothing to write" check
 * first, so a boot with nothing dead takes no lock and writes nothing. Not run on each removal: compile already drops
 * a dead entry as `account_removed`, and the next boot cleans it. Never throws.
 */

import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { chainEntryProfile } from "./removed-account-entries.js";

const log = createSubsystemLogger("model-router");

type PlainRecord = Record<string, unknown>;

function isRecord(value: unknown): value is PlainRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function namesRemoved(entry: unknown, isRemoved: (profileId: string) => boolean): boolean {
  if (typeof entry !== "string") {
    return false;
  }
  const profile = chainEntryProfile(entry);
  return profile !== undefined && isRemoved(profile);
}

/**
 * One model setting without its dead entries: `{ next, changed }`, `next` undefined when nothing is left. A string
 * setting is one entry; an object is `primary` then `fallbacks`, and a dead primary gives way to the first live
 * fallback.
 */
function cleanModelSetting(
  value: unknown,
  isRemoved: (profileId: string) => boolean,
): { next: unknown; changed: boolean } {
  if (typeof value === "string") {
    return namesRemoved(value, isRemoved) ? { next: undefined, changed: true } : { next: value, changed: false };
  }
  if (!isRecord(value)) {
    return { next: value, changed: false };
  }
  const fallbacks = Array.isArray(value.fallbacks) ? value.fallbacks : undefined;
  const primaryDead = namesRemoved(value.primary, isRemoved);
  const liveFallbacks = fallbacks?.filter((entry) => !namesRemoved(entry, isRemoved));
  const fallbacksChanged = fallbacks !== undefined && liveFallbacks?.length !== fallbacks.length;
  if (!primaryDead && !fallbacksChanged) {
    return { next: value, changed: false };
  }
  const next: PlainRecord = { ...value };
  let remaining = liveFallbacks ?? [];
  if (primaryDead) {
    const promoted = remaining.find((entry): entry is string => typeof entry === "string");
    if (promoted === undefined) {
      delete next.primary;
    } else {
      next.primary = promoted;
      remaining = remaining.filter((entry) => entry !== promoted);
    }
  }
  if (fallbacks !== undefined) {
    if (remaining.length > 0) {
      next.fallbacks = remaining;
    } else {
      delete next.fallbacks;
    }
  }
  const empty = next.primary === undefined && next.fallbacks === undefined;
  return { next: empty && Object.keys(next).length === 0 ? undefined : next, changed: true };
}

/** Clean `holder[key]` in place; true when it changed. */
function cleanSlot(holder: unknown, key: string, isRemoved: (profileId: string) => boolean): boolean {
  if (!isRecord(holder) || !(key in holder)) {
    return false;
  }
  const { next, changed } = cleanModelSetting(holder[key], isRemoved);
  if (!changed) {
    return false;
  }
  if (next === undefined) {
    delete holder[key];
  } else {
    holder[key] = next;
  }
  return true;
}

/** Every agent model setting holder in the config: the defaults, and each listed agent. */
function agentHolders(config: PlainRecord): PlainRecord[] {
  const agents = config.agents;
  if (!isRecord(agents)) {
    return [];
  }
  const holders: PlainRecord[] = [];
  if (isRecord(agents.defaults)) {
    holders.push(agents.defaults);
  }
  if (Array.isArray(agents.list)) {
    for (const agent of agents.list) {
      if (isRecord(agent)) {
        holders.push(agent);
      }
    }
  }
  return holders;
}

/**
 * Remove, in the config in hand, every agent model entry naming an account `isRemoved` says is gone. Returns how many
 * settings changed. Mutates `config`.
 */
export function cleanAgentChainsInConfig(config: PlainRecord, isRemoved: (profileId: string) => boolean): number {
  let changed = 0;
  for (const holder of agentHolders(config)) {
    if (cleanSlot(holder, "model", isRemoved)) {
      changed += 1;
    }
    if (cleanSlot(holder.subagents, "model", isRemoved)) {
      changed += 1;
    }
  }
  return changed;
}

/** Whether the config holds any agent model entry naming an account `isRemoved` says is gone. Pure. */
export function configNamesRemovedAccounts(config: PlainRecord, isRemoved: (profileId: string) => boolean): boolean {
  return cleanAgentChainsInConfig(structuredClone(config), isRemoved) > 0;
}

/**
 * The boot pass over the agents' model settings: entries naming an account the credential store no longer holds go.
 * Skipped when the store holds no accounts at all. Returns how many settings changed (0 when none, or on failure).
 */
export async function cleanAgentChainsOfAccountsNotInStore(
  profileIdsInStore: ReadonlySet<string>,
  deps: { mutateConfig?: typeof mutateConfigFile; signal?: AbortSignal } = {},
): Promise<number> {
  if (profileIdsInStore.size === 0) {
    return 0;
  }
  const isRemoved = (profileId: string) => !profileIdsInStore.has(profileId);
  try {
    const result = await (deps.mutateConfig ?? mutateConfigFile)(
      (config) => {
        const changed = cleanAgentChainsInConfig(config, isRemoved);
        return changed > 0 ? changed : SKIP_WRITE;
      },
      {
        label: "routing-removed-account-agent-chains",
        nothingToWrite: (config) => !configNamesRemovedAccounts(config, isRemoved),
        ...(deps.signal ? { signal: deps.signal } : {}),
      },
    );
    const changed = result === SKIP_WRITE ? 0 : result;
    if (changed > 0) {
      log.info(`evt=routing-removed-account-agent-chains settings=${changed}`);
    }
    return changed;
  } catch (err) {
    log.warn(`evt=routing-removed-account-agent-chains-failed error=${formatErrorMessage(err)}`);
    return 0;
  }
}
