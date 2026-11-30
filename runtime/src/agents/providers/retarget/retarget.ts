// providers.retarget (router plan B-7): move every place that names one
// provider connection onto another, in one step.
//
// `planRetarget` is the dry run: it changes nothing and lists every reference,
// the models the target does not list, the target's accounts with how each
// bills and where it stands for chat, what it deliberately leaves (the
// connection and its accounts, which Remove takes out later), and a
// fingerprint. `applyRetarget` takes that fingerprint: it works the plan out
// again, writes nothing if it differs, and then moves exactly the references
// the dry run listed. Each store's pass works its references out again under
// its own lock and writes only when they are the listed ones, so a change made
// in between is never moved unseen. The callers put the confirm in front of it
// (the operator's own call on the RPC; an agent's confirm token on the
// `providers` tool).
//
// Each store is moved in one write of its own (routing in one transaction,
// 1p.json through the config transaction, each chat under its store's lock).
// A pass that fails or finds something it was not shown stops the apply: the
// answer says what moved and what did not, and a second dry run lists only
// what is still left, so a retarget is safe to run again.

import type { SessionEntry } from "../../../config/sessions/types.js";
import type { RoutingReferenceRewrite, RoutingReferenceScan } from "../../routing/store.js";
import { retargetConfig } from "./config.js";
import {
  namesProviderRef,
  retargetChain,
  retargetHarnessPool,
  retargetKindSeed,
  retargetModelRef,
  retargetProviderOrder,
  retargetRowKey,
  sameProvider,
  type RetargetIds,
} from "./refs.js";
import { retargetSessionEntry } from "./session-entry.js";
import {
  planFingerprint,
  referenceKey,
  type RetargetKept,
  type RetargetPlan,
  type RetargetReference,
  type RetargetTargetAccount,
} from "./types.js";

export type RetargetHarnessAgent = { agentId: string; model: string | null; models: string[] };
export type RetargetCronJob = { id: string; name?: string; model?: string; fallbacks?: string[] };

/** The stores, injected so the passes are tested on fixtures. `stores.ts` gives the real ones. */
export type RetargetStores = {
  /** The target's accounts (`to:label`), each with how it bills and its chat place. */
  targetAccounts: (to: string) => RetargetTargetAccount[];
  /** Whether `id` is a connection this install has (a providers row, a config provider or an account). */
  hasConnection: (id: string) => boolean;
  /** The model ids the target serves now, or undefined when its list cannot be read. */
  targetModels: (to: string) => Promise<string[] | undefined>;
  routing: (
    rewrite: RoutingReferenceRewrite,
    opts: { apply: boolean; expect?: (changes: readonly RetargetReference[]) => boolean },
  ) => Promise<RoutingReferenceScan | null>;
  /** 1p.json as the config transaction reads it (agents composed in). */
  readConfig: () => Promise<Record<string, unknown>>;
  /** Write through the config transaction: `mutate` gets the config as it is then and returns it moved. */
  writeConfig: (mutate: (current: Record<string, unknown>) => Record<string, unknown> | undefined) => Promise<void>;
  /** Every chat entry, with its store path and key. */
  sessions: () => Iterable<{ storePath: string; sessionKey: string; entry: SessionEntry }>;
  /** Write one chat under its store's lock: `mutate` gets the entry as it is then. */
  writeSession: (
    storePath: string,
    sessionKey: string,
    mutate: (entry: SessionEntry) => SessionEntry | undefined,
  ) => Promise<void>;
  harnessAgents: () => RetargetHarnessAgent[];
  writeHarnessAgent: (agentId: string, change: { model: string | null; models: string[] }) => Promise<void>;
  cronJobs: () => Promise<RetargetCronJob[]>;
};

export type RetargetRequest = { from: string; to: string };

export type RetargetApplyResult =
  | { ok: true; plan: RetargetPlan; applied: RetargetReference[] }
  | {
      ok: false;
      error: "dry_run_required" | "plan_changed" | "blocked" | "partial";
      message: string;
      plan: RetargetPlan;
      /** What had already moved when a pass stopped (`partial`); empty otherwise. */
      applied: RetargetReference[];
    };

function routingRewrite(ids: RetargetIds): RoutingReferenceRewrite {
  return {
    chain: (models) => retargetChain(ids, models),
    providerOrder: (order) => retargetProviderOrder(ids, order),
    harnessPool: (value) => retargetHarnessPool(ids, value),
    rowKey: (key) => retargetRowKey(ids, key),
    kindSeed: (value) => retargetKindSeed(ids, value),
  };
}

function harnessAgentChange(ids: RetargetIds, row: RetargetHarnessAgent) {
  const model = row.model ? (retargetModelRef(ids, row.model) ?? row.model) : row.model;
  const models = retargetChain(ids, row.models) ?? row.models;
  return model === row.model && models === row.models ? undefined : { model, models };
}

function harnessAgentReference(ids: RetargetIds, row: RetargetHarnessAgent): RetargetReference | undefined {
  const change = harnessAgentChange(ids, row);
  return change
    ? {
        kind: "harness-agent-model",
        where: `harness agent ${row.agentId}`,
        before: JSON.stringify({ model: row.model, models: row.models }),
        after: JSON.stringify(change),
      }
    : undefined;
}

/** The models a reference names under `from`: `from/<model>` in any value it moves. */
function modelsNamed(ids: RetargetIds, refs: readonly RetargetReference[]): string[] {
  const out = new Set<string>();
  for (const ref of refs) {
    for (const match of ref.before.matchAll(/[A-Za-z0-9._-]+\/[^"\s,[\]@|]+/g)) {
      if (namesProviderRef(ids, match[0])) {
        out.add(match[0].slice(match[0].indexOf("/") + 1));
      }
    }
  }
  return [...out];
}

function sameSet(found: readonly RetargetReference[], listed: readonly RetargetReference[]): boolean {
  const keys = new Set(listed.map(referenceKey));
  return found.length === listed.length && found.every((ref) => keys.has(referenceKey(ref)));
}

const PLACE_WORDS: Record<RetargetTargetAccount["chatPlace"], string> = {
  routable: "used automatically for chat",
  not_routable: "only when picked for chat",
  unset: "with no chat place set",
};

/** What the moved references will do on the target's accounts, in a line each. */
function warningsFor(plan: Pick<RetargetPlan, "to" | "targetAccounts" | "references">): string[] {
  const warnings: string[] = [];
  const failover = plan.references.some((ref) =>
    ["routing-rule", "routing-default", "routing-list", "config-model"].includes(ref.kind),
  );
  for (const account of plan.targetAccounts) {
    const words = `${account.profileId} bills as ${account.billing} and is ${PLACE_WORDS[account.chatPlace]}${account.held ? ", with its uses that can bill held until the last step of adding it is confirmed" : ""}`;
    if (account.chatPlace !== "routable" && failover) {
      warnings.push(
        `${words}: a moved pin or a rule's first model still uses it, but failover skips it, so a rule or default that names it later in its chain loses that step until its chat place is routable`,
      );
    } else {
      warnings.push(`${words}: the moved references bill there`);
    }
  }
  return warnings;
}

type Collected = {
  ids: RetargetIds;
  targetAccounts: RetargetTargetAccount[];
  references: RetargetReference[];
  kept: RetargetKept[];
  blockers: string[];
  pinnedModels: string[];
};

/** The dry run's pass over every store. Changes nothing. */
async function collect(stores: RetargetStores, request: RetargetRequest): Promise<Collected> {
  const from = request.from.trim();
  const to = request.to.trim();
  const targetAccounts = to ? stores.targetAccounts(to) : [];
  const ids: RetargetIds = { from, to, targetProfiles: targetAccounts.map((account) => account.profileId) };
  const found: Collected = { ids, targetAccounts, references: [], kept: [], blockers: [], pinnedModels: [] };

  if (!from || !to) {
    found.blockers.push("name both `from` and `to`");
  } else if (sameProvider(from, to)) {
    found.blockers.push("`from` and `to` are the same connection");
  } else if (!stores.hasConnection(to)) {
    found.blockers.push(`${to} is not connected here: connect it first, then retarget`);
  } else if (targetAccounts.length === 0) {
    // With no account, a moved pin has nothing to run on, and a harness pool that took the old account out would
    // leave the account added later free to join it by itself.
    found.blockers.push(`${to} has no account yet: add one first, then retarget`);
  }
  if (found.blockers.length > 0) {
    return found;
  }
  if (stores.hasConnection(from)) {
    found.kept.push({ where: `connection ${from}`, why: "the connection and its accounts stay until Remove" });
  }

  const routing = await stores.routing(routingRewrite(ids), { apply: false });
  if (routing === null) {
    found.blockers.push("the routing store cannot be opened");
  } else {
    found.references.push(...routing.changes);
    found.kept.push(...routing.kept);
  }

  const config = retargetConfig(ids, await stores.readConfig());
  found.references.push(...config.references);
  found.kept.push(...config.kept);

  for (const { sessionKey, entry } of stores.sessions()) {
    const moved = retargetSessionEntry(ids, entry, `chat ${sessionKey}`);
    if (!moved) {
      continue;
    }
    found.references.push(...moved.references);
    // A pinned chat's model sits beside its provider, not in a `from/model` value.
    if (moved.references.some((ref) => ref.kind === "chat-pin") && entry.modelOverride) {
      const model = entry.modelOverride;
      found.pinnedModels.push(model.includes("/") ? model.slice(model.indexOf("/") + 1) : model);
    }
  }

  for (const row of stores.harnessAgents()) {
    const ref = harnessAgentReference(ids, row);
    if (ref) {
      found.references.push(ref);
    }
  }

  // Cron jobs are the cron service's to write: listed, never written here.
  for (const job of await stores.cronJobs()) {
    const named = [job.model, ...(job.fallbacks ?? [])].filter(
      (ref): ref is string => typeof ref === "string" && namesProviderRef(ids, ref),
    );
    if (named.length > 0) {
      found.kept.push({
        where: `cron job ${job.name ?? job.id} (${named.join(", ")})`,
        why: "a scheduled job's model is the cron tool's to change (cron update): change it there",
      });
    }
  }
  return found;
}

async function toPlan(stores: RetargetStores, request: RetargetRequest, found: Collected): Promise<RetargetPlan> {
  const { ids, references, kept, blockers, targetAccounts } = found;
  const named = new Set([...modelsNamed(ids, references), ...found.pinnedModels]);
  const offered = named.size > 0 && blockers.length === 0 ? await stores.targetModels(ids.to) : undefined;
  const unmatchedModels = offered
    ? [...named].filter((model) => !offered.some((id) => id.toLowerCase() === model.toLowerCase())).toSorted()
    : [];
  const plan = {
    from: request.from.trim(),
    to: request.to.trim(),
    targetProfiles: [...ids.targetProfiles],
    targetAccounts,
    references,
    kept,
    unmatchedModels,
    blockers,
  };
  return { ...plan, warnings: warningsFor(plan), fingerprint: planFingerprint(plan) };
}

/** The dry run: every reference, and what it would become. Changes nothing. */
export async function planRetarget(stores: RetargetStores, request: RetargetRequest): Promise<RetargetPlan> {
  return await toPlan(stores, request, await collect(stores, request));
}

/** Write exactly `plan`'s references, store by store; stop at the first pass that fails or finds others. */
async function write(stores: RetargetStores, plan: RetargetPlan): Promise<RetargetApplyResult> {
  const ids: RetargetIds = { from: plan.from, to: plan.to, targetProfiles: plan.targetProfiles };
  const applied: RetargetReference[] = [];
  const of = (kinds: (ref: RetargetReference) => boolean) => plan.references.filter(kinds);
  const stop = (message: string): RetargetApplyResult => ({ ok: false, error: "partial", message, plan, applied });
  const isRouting = (ref: RetargetReference) => ROUTING_KINDS.has(ref.kind);
  const isConfig = (ref: RetargetReference) => ref.kind.startsWith("config-");
  let step = "routing";
  try {
    const routingListed = of(isRouting);
    if (routingListed.length > 0) {
      const scan = await stores.routing(routingRewrite(ids), {
        apply: true,
        expect: (changes) => sameSet(changes, routingListed),
      });
      if (!scan || scan.rolledBack) {
        return stop("the routing store changed since the dry run, so nothing there moved; read a new dry run");
      }
      applied.push(...scan.changes);
    }

    step = "1p.json";
    const configListed = of(isConfig);
    if (configListed.length > 0) {
      let matched = false;
      await stores.writeConfig((current) => {
        const moved = retargetConfig(ids, current);
        matched = sameSet(moved.references, configListed);
        return matched ? moved.next : undefined;
      });
      if (!matched) {
        return stop("1p.json changed since the dry run, so nothing there moved; read a new dry run");
      }
      applied.push(...configListed);
    }

    step = "chats";
    const chatsListed = of((ref) => ref.kind.startsWith("chat-") && ref.kind !== "chat-route");
    const byChat = new Map<string, RetargetReference[]>();
    for (const ref of chatsListed) {
      const key = ref.where.split(" ")[1] ?? "";
      byChat.set(key, [...(byChat.get(key) ?? []), ref]);
    }
    const changedChats: string[] = [];
    for (const { storePath, sessionKey } of stores.sessions()) {
      const listed = byChat.get(sessionKey);
      if (!listed) {
        continue;
      }
      let matched = false;
      await stores.writeSession(storePath, sessionKey, (current) => {
        const moved = retargetSessionEntry(ids, current, `chat ${sessionKey}`);
        matched = moved !== undefined && sameSet(moved.references, listed);
        return matched ? moved?.next : undefined;
      });
      if (matched) {
        applied.push(...listed);
      } else {
        changedChats.push(sessionKey);
      }
    }

    step = "harness agents";
    const agentsListed = of((ref) => ref.kind === "harness-agent-model");
    for (const row of stores.harnessAgents()) {
      const ref = harnessAgentReference(ids, row);
      if (!ref || !agentsListed.some((listed) => referenceKey(listed) === referenceKey(ref))) {
        continue;
      }
      const change = harnessAgentChange(ids, row);
      if (change) {
        await stores.writeHarnessAgent(row.agentId, change);
        applied.push(ref);
      }
    }
    if (changedChats.length > 0) {
      return stop(
        `${changedChats.length} chat(s) changed since the dry run and were left as they are (${changedChats.join(", ")}); a new dry run lists what is still left`,
      );
    }
  } catch (err) {
    return stop(
      `the ${step} pass failed (${err instanceof Error ? err.message : String(err)}); the rest is left for a second run`,
    );
  }
  if (applied.length !== plan.references.length) {
    return stop("some listed references were no longer there; a new dry run lists what is still left");
  }
  return { ok: true, plan, applied };
}

const ROUTING_KINDS = new Set<RetargetReference["kind"]>([
  "routing-list",
  "routing-rule",
  "routing-default",
  "provider-order",
  "harness-pool",
  "chat-route",
  "route-activation",
  "kind-order",
  "model-switch",
  "kind-seed",
  "routing-ignored",
]);

/**
 * Apply the plan a dry run returned. `fingerprint` is that dry run's: with
 * none, or one that no longer matches what the stores hold now, nothing is
 * written.
 */
export async function applyRetarget(
  stores: RetargetStores,
  request: RetargetRequest & { fingerprint?: string },
): Promise<RetargetApplyResult> {
  const plan = await planRetarget(stores, request);
  if (!request.fingerprint?.trim()) {
    return {
      ok: false,
      error: "dry_run_required",
      message: "run the dry run first and apply with its fingerprint",
      plan,
      applied: [],
    };
  }
  if (plan.blockers.length > 0) {
    return { ok: false, error: "blocked", message: plan.blockers.join("; "), plan, applied: [] };
  }
  if (plan.fingerprint !== request.fingerprint.trim()) {
    return {
      ok: false,
      error: "plan_changed",
      message: "what the retarget would change is not what the dry run listed: read the new dry run",
      plan,
      applied: [],
    };
  }
  return await write(stores, plan);
}
