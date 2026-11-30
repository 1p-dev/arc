// providers.retarget (router plan B-7): move every place that names one
// provider connection onto another, in one step.
//
// `planRetarget` is the dry run: it changes nothing and lists every reference,
// the models the target does not list, what it deliberately leaves (the
// connection and its accounts, which Remove takes out later), and a
// fingerprint. `applyRetarget` takes that fingerprint and works the plan out
// again first: if anything changed since the dry run, it writes nothing and
// says so, so an apply is always exactly a dry run someone saw. The callers
// put the confirm in front of it (the operator's own call on the RPC; an
// agent's confirm token on the `providers` tool).
//
// Each store is moved in one write of its own (routing in one transaction,
// 1p.json through the config transaction, each chat under its store's lock).
// A pass that fails leaves the rest for a second run: the dry run then lists
// only what is still left, so a retarget is safe to run again.

import { planFingerprint, type RetargetKept, type RetargetPlan, type RetargetReference } from "./types.js";
import { retargetConfig } from "./config.js";
import {
  namesProviderRef,
  retargetChain,
  retargetHarnessPool,
  retargetModelRef,
  retargetProviderOrder,
  retargetRowKey,
  sameProvider,
  type RetargetIds,
} from "./refs.js";
import { retargetSessionEntry } from "./session-entry.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { RoutingReferenceChange, RoutingReferenceRewrite } from "../../routing/store.js";

export type RetargetHarnessAgent = { agentId: string; model: string | null; models: string[] };
export type RetargetCronJob = { id: string; name?: string; model?: string; fallbacks?: string[] };

/** The stores, injected so the passes are tested on fixtures. `stores.ts` gives the real ones. */
export type RetargetStores = {
  /** The target's accounts (`to:label`). */
  targetProfiles: (to: string) => string[];
  /** Whether `id` is a connection this install has (a providers row, a config provider or an account). */
  hasConnection: (id: string) => boolean;
  /** The model ids the target serves now, or undefined when its list cannot be read. */
  targetModels: (to: string) => Promise<string[] | undefined>;
  routing: (rewrite: RoutingReferenceRewrite, opts: { apply: boolean }) => Promise<RoutingReferenceChange[] | null>;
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
  | { ok: false; error: "dry_run_required" | "plan_changed" | "blocked"; message: string; plan: RetargetPlan };

function routingRewrite(ids: RetargetIds): RoutingReferenceRewrite {
  return {
    chain: (models) => retargetChain(ids, models),
    providerOrder: (order) => retargetProviderOrder(ids, order),
    harnessPool: (value) => retargetHarnessPool(ids, value),
    rowKey: (key) => retargetRowKey(ids, key),
  };
}

function harnessAgentChange(ids: RetargetIds, row: RetargetHarnessAgent) {
  const model = row.model ? (retargetModelRef(ids, row.model) ?? row.model) : row.model;
  const models = retargetChain(ids, row.models) ?? row.models;
  return model === row.model && models === row.models ? undefined : { model, models };
}

/** The models a reference names under `from`: `from/<model>` in any value it moves. */
function modelsNamed(ids: RetargetIds, refs: readonly RetargetReference[]): string[] {
  const out = new Set<string>();
  const collect = (text: string) => {
    for (const match of text.matchAll(/[A-Za-z0-9._-]+\/[^"\s,[\]@]+/g)) {
      const ref = match[0];
      if (namesProviderRef(ids, ref)) {
        out.add(ref.slice(ref.indexOf("/") + 1));
      }
    }
  };
  for (const ref of refs) {
    collect(ref.before);
  }
  return [...out];
}

async function collect(stores: RetargetStores, request: RetargetRequest, apply: boolean) {
  const from = request.from.trim();
  const to = request.to.trim();
  const ids: RetargetIds = { from, to, targetProfiles: stores.targetProfiles(to) };
  const references: RetargetReference[] = [];
  const kept: RetargetKept[] = [];
  const blockers: string[] = [];

  if (!from || !to) {
    blockers.push("name both `from` and `to`");
  } else if (sameProvider(from, to)) {
    blockers.push("`from` and `to` are the same connection");
  }
  if (to && !stores.hasConnection(to)) {
    blockers.push(`${to} is not connected here: connect it first, then retarget`);
  }
  if (blockers.length > 0) {
    return { ids, references, kept, blockers, pinnedModels: [] as string[] };
  }
  if (stores.hasConnection(from)) {
    kept.push({ where: `connection ${from}`, why: "the connection and its accounts stay until Remove" });
  }

  // Routing: one transaction, rolled back on a dry run.
  const routing = await stores.routing(routingRewrite(ids), { apply });
  if (routing === null) {
    blockers.push("the routing store cannot be opened");
  } else {
    references.push(...routing);
  }

  // 1p.json.
  const config = retargetConfig(ids, await stores.readConfig());
  references.push(...config.references);
  kept.push(...config.kept);
  if (apply && config.references.length > 0) {
    await stores.writeConfig((current) => {
      const moved = retargetConfig(ids, current);
      return moved.references.length > 0 ? moved.next : undefined;
    });
  }

  // Chats.
  const pinnedModels: string[] = [];
  for (const { storePath, sessionKey, entry } of stores.sessions()) {
    const moved = retargetSessionEntry(ids, entry, `chat ${sessionKey}`);
    if (!moved) {
      continue;
    }
    references.push(...moved.references);
    // A pinned chat's model sits beside its provider, not in a `from/model` value.
    if (moved.references.some((ref) => ref.kind === "chat-pin") && entry.modelOverride) {
      const model = entry.modelOverride;
      pinnedModels.push(model.includes("/") ? model.slice(model.indexOf("/") + 1) : model);
    }
    if (apply) {
      await stores.writeSession(
        storePath,
        sessionKey,
        (current) => retargetSessionEntry(ids, current, `chat ${sessionKey}`)?.next,
      );
    }
  }

  // Harness agents' own models.
  for (const row of stores.harnessAgents()) {
    const change = harnessAgentChange(ids, row);
    if (!change) {
      continue;
    }
    references.push({
      kind: "harness-agent-model",
      where: `harness agent ${row.agentId}`,
      before: JSON.stringify({ model: row.model, models: row.models }),
      after: JSON.stringify(change),
    });
    if (apply) {
      await stores.writeHarnessAgent(row.agentId, change);
    }
  }

  // Cron jobs are the cron service's to write: listed, never written here.
  for (const job of await stores.cronJobs()) {
    const named = [job.model, ...(job.fallbacks ?? [])].filter(
      (ref): ref is string => typeof ref === "string" && namesProviderRef(ids, ref),
    );
    if (named.length > 0) {
      kept.push({
        where: `cron job ${job.name ?? job.id} (${named.join(", ")})`,
        why: "a scheduled job's model is the cron tool's to change (cron update): change it there",
      });
    }
  }

  return { ids, references, kept, blockers, pinnedModels };
}

async function finish(
  stores: RetargetStores,
  request: RetargetRequest,
  found: Awaited<ReturnType<typeof collect>>,
): Promise<RetargetPlan> {
  const { ids, references, kept, blockers } = found;
  const named = new Set([...modelsNamed(ids, references), ...found.pinnedModels]);
  const offered = named.size > 0 && blockers.length === 0 ? await stores.targetModels(ids.to) : undefined;
  const unmatchedModels = offered
    ? [...named].filter((model) => !offered.some((id) => id.toLowerCase() === model.toLowerCase())).toSorted()
    : [];
  const plan = {
    from: request.from.trim(),
    to: request.to.trim(),
    targetProfiles: [...ids.targetProfiles],
    references,
    kept,
    unmatchedModels,
    blockers,
  };
  return { ...plan, fingerprint: planFingerprint(plan) };
}

/** The dry run: every reference, and what it would become. Changes nothing. */
export async function planRetarget(stores: RetargetStores, request: RetargetRequest): Promise<RetargetPlan> {
  return await finish(stores, request, await collect(stores, request, false));
}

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
    };
  }
  if (plan.blockers.length > 0) {
    return { ok: false, error: "blocked", message: plan.blockers.join("; "), plan };
  }
  if (plan.fingerprint !== request.fingerprint.trim()) {
    return {
      ok: false,
      error: "plan_changed",
      message: "what the retarget would change is not what the dry run listed: read the new dry run",
      plan,
    };
  }
  const found = await collect(stores, request, true);
  return { ok: true, plan, applied: found.references };
}
