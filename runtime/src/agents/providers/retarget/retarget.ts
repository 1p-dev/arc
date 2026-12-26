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

import { createHash } from "node:crypto";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import type { RoutingReferenceRewrite, RoutingReferenceScan } from "../../routing/store.js";
import { retargetConfig } from "./config.js";
import {
  namesProviderRef,
  retargetChain,
  retargetHarnessPool,
  retargetKindSeed,
  retargetProviderOrder,
  retargetRowKey,
  sameProvider,
  type RetargetIds,
} from "./refs.js";
import { withSessionsAsRead } from "./session-as-read.js";
import { isEndedSpawnedChat, retargetSessionEntry } from "./session-entry.js";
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
  /** The ids of the accounts stored now. Checks only; without it a chat is read as it is stored, no move followed. */
  storedAccounts?: () => ReadonlySet<string>;
  /** Every chat entry, with its store path and key. */
  sessions: () => Iterable<{ storePath: string; sessionKey: string; entry: SessionEntry }>;
  /** Write one chat under its store's lock: `mutate` gets the entry as it is then. */
  writeSession: (
    storePath: string,
    sessionKey: string,
    mutate: (entry: SessionEntry) => SessionEntry | undefined,
  ) => Promise<void>;
  harnessAgents: () => RetargetHarnessAgent[];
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

/** A harness agent's own models that name `from`. */
function harnessAgentModelsNaming(ids: RetargetIds, row: RetargetHarnessAgent): string[] {
  return [row.model, ...row.models].filter(
    (ref): ref is string => typeof ref === "string" && namesProviderRef(ids, ref),
  );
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
  /** Chats with a reference that were spawned by another chat: session key -> the spawner's session key. */
  spawnedChats?: Map<string, string>;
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
  await collectPasses(stores, ids, found);
  return found;
}

/** Every store's pass, naming `ids.from`: what each would move, and what it keeps. Changes nothing. */
async function collectPasses(stores: RetargetStores, ids: RetargetIds, found: Collected): Promise<void> {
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
    const spawnedBy = entry.spawnedBy?.trim();
    if (spawnedBy) {
      (found.spawnedChats ??= new Map()).set(sessionKey, spawnedBy);
    }
    // A pinned chat's model sits beside its provider, not in a `from/model` value.
    if (moved.references.some((ref) => ref.kind === "chat-pin") && entry.modelOverride) {
      const model = entry.modelOverride;
      found.pinnedModels.push(model.includes("/") ? model.slice(model.indexOf("/") + 1) : model);
    }
  }

  // A harness agent's models are changed through its settings (`agent-harness/update.ts`), which check that the
  // account offers them and keep its one writer: listed, never written here.
  for (const row of stores.harnessAgents()) {
    const named = harnessAgentModelsNaming(ids, row);
    if (named.length > 0) {
      found.kept.push({
        where: `harness agent ${row.agentId} (${[...new Set(named)].join(", ")})`,
        why: "a harness agent's models are its settings' to change (harness_agent_update or its page): change them there",
        toChange: true,
        subject: "harness-agent",
      });
    }
  }

  // Cron jobs are the cron service's to write: listed, never written here. A store that cannot be read is named as
  // unread, never taken as "no cron jobs".
  let jobs: RetargetCronJob[] = [];
  try {
    jobs = await stores.cronJobs();
  } catch {
    found.blockers.push("the cron store cannot be read");
  }
  for (const job of jobs) {
    const named = [job.model, ...(job.fallbacks ?? [])].filter(
      (ref): ref is string => typeof ref === "string" && namesProviderRef(ids, ref),
    );
    if (named.length > 0) {
      found.kept.push({
        where: `cron job ${job.name ?? job.id} (${named.join(", ")})`,
        why: "a scheduled job's model is the cron tool's to change (cron update): change it there",
        toChange: true,
        subject: "cron-job",
      });
    }
  }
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

// ── The disconnect check (T-763d03a052cd) ───────────────────────────────────

/**
 * What a disconnect would leave naming `from`, counted the way the confirm says it. Each group is one kind of thing a
 * person fixes on its own page, or with a retarget: harness agents' models, cron jobs, chats (pins, their accounts,
 * their own routes and auto picks), routing chains and fallbacks (lists, rules, the default, harness pools), and
 * 1p.json model settings (a model value or a media/talk/search provider). Bookkeeping that names it and steers
 * nothing (the provider order, a kind's row order and switches, its seed marker, an ignored model, a model's params
 * key, a tool policy key, a chat's last model) is left out: it does no harm once the connection is gone.
 */
export const DISCONNECT_GROUPS = ["harnessAgents", "cronJobs", "chats", "routing", "settings"] as const;
export type DisconnectGroup = (typeof DISCONNECT_GROUPS)[number];

export type DisconnectReference = { group: DisconnectGroup; where: string };

export type DisconnectCheck = {
  from: string;
  /** Each place that still names `from`, under its group. */
  references: DisconnectReference[];
  /** Per group: harness agents, cron jobs and chats counted once each; routing and settings per place. */
  counts: Record<DisconnectGroup, number>;
  total: number;
  /** A store the check could not read, so its group may be short (the disconnect still goes ahead on a confirm). */
  unread: string[];
  /** Binds a confirmed disconnect to this exact list: anything that changes asks again. */
  fingerprint: string;
};

const DISCONNECT_GROUP_OF: Partial<Record<RetargetReference["kind"], DisconnectGroup>> = {
  "routing-list": "routing",
  "routing-rule": "routing",
  "routing-default": "routing",
  "harness-pool": "routing",
  "chat-route": "chats",
  "route-activation": "chats",
  "chat-pin": "chats",
  "chat-account": "chats",
  "chat-auto-choice": "chats",
  "chat-harness-account": "chats",
  "config-model": "settings",
  "config-provider": "settings",
};

/**
 * The passes rewrite onto a target; the check has none, so it hands them one that no connection can be named (a NUL
 * cannot be in a provider id) with one account, so every pass that moves an account reports it. Nothing is written:
 * the routing pass rolls back without `apply`, and the others only read.
 */
const NO_TARGET = "\u0000disconnect-check";

/**
 * The chat a chat reference is about: the session key after its label (`chat <key> <field>`, `chat route <key>`,
 * `route activation <key>`). A session key has no spaces.
 */
function chatOf(where: string): string {
  const rest = where.replace(/^(chat route|route activation|chat) /u, "");
  return rest.split(" ")[0] ?? rest;
}

export async function checkDisconnect(
  stores: RetargetStores,
  fromRaw: string,
  /**
   * Accounts that go with the connection but are stored under another provider: a router's synced accounts
   * (`anthropic:via:cliproxy:a2`), whose chats, settings and routing entries depend on the router too.
   */
  alsoAccounts: readonly string[] = [],
): Promise<DisconnectCheck> {
  const from = fromRaw.trim();
  const accounts = new Set(alsoAccounts.map((id) => id.trim()).filter(Boolean));
  const ids: RetargetIds = {
    from,
    to: NO_TARGET,
    targetProfiles: [`${NO_TARGET}:default`],
    ...(accounts.size > 0 ? { accounts } : {}),
  };
  const found: Collected = { ids, targetAccounts: [], references: [], kept: [], blockers: [], pinnedModels: [] };
  if (from) {
    await collectPasses(withSessionsAsRead(stores), ids, found);
  }
  const references: DisconnectReference[] = [];
  for (const ref of found.references) {
    const group = DISCONNECT_GROUP_OF[ref.kind];
    if (group) {
      references.push({ group, where: ref.where });
    }
  }
  for (const entry of found.kept) {
    if (entry.subject === "harness-agent") {
      references.push({ group: "harnessAgents", where: entry.where });
    } else if (entry.subject === "cron-job") {
      references.push({ group: "cronJobs", where: entry.where });
    }
  }
  const chats = new Set(references.filter((ref) => ref.group === "chats").map((ref) => chatOf(ref.where)));
  const counts = Object.fromEntries(DISCONNECT_GROUPS.map((group) => [group, 0])) as Record<DisconnectGroup, number>;
  for (const ref of references) {
    if (ref.group !== "chats") {
      counts[ref.group] += 1;
    }
  }
  counts.chats = chats.size;
  const sorted = references.map((ref) => `${ref.group}\n${ref.where}`).toSorted((a, b) => a.localeCompare(b));
  return {
    from,
    references,
    counts,
    total: DISCONNECT_GROUPS.reduce((sum, group) => sum + counts[group], 0),
    unread: found.blockers,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([from.toLowerCase(), sorted]))
      .digest("hex")
      .slice(0, 32),
  };
}

const GROUP_WORDS: Record<DisconnectGroup, [one: string, many: string]> = {
  harnessAgents: ["harness agent", "harness agents"],
  cronJobs: ["cron job", "cron jobs"],
  chats: ["chat", "chats"],
  routing: ["routing chain or fallback", "routing chains and fallbacks"],
  settings: ["model setting", "model settings"],
};

/** The counts in words: "2 harness agents, 1 cron job and 5 chats", or "" when nothing names it. */
export function disconnectCountsLine(check: Pick<DisconnectCheck, "counts">): string {
  const parts = DISCONNECT_GROUPS.filter((group) => check.counts[group] > 0).map((group) => {
    const n = check.counts[group];
    return `${n} ${GROUP_WORDS[group][n === 1 ? 0 : 1]}`;
  });
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * What depends on accounts about to be removed. The
 * same passes as the disconnect check, in account mode: only what names one of the accounts counts (an owner's chat
 * pin, a model pinned with `@account`, a routing entry, a setting, a harness agent's model, a harness list entry, a
 * cron job), never a provider-wide `provider/model` that the provider's other accounts keep serving. Two more groups
 * come from outside the passes: a config `auth.order` list the removal would leave empty, and an account pool it would
 * leave with no account.
 */
export const ACCOUNT_DEPENDENT_GROUPS = [
  "chats",
  "spawnedChats",
  "harnessAgents",
  "cronJobs",
  "routing",
  "settings",
  "authOrder",
  "pools",
  "emptiedPools",
] as const;
export type AccountDependentGroup = (typeof ACCOUNT_DEPENDENT_GROUPS)[number];

/**
 * One place that depends on the accounts. `sessionKey` is set on chat references, so a later operator-chosen action
 * on a whole group (moving its chats to an account the operator picks) can act on exactly the listed chats.
 */
export type AccountDependentReference = {
  group: AccountDependentGroup;
  where: string;
  sessionKey?: string;
  /** A spawned chat's spawning agent, so the confirm can group spawned chats by who started them. */
  spawnerAgentId?: string;
};

export type AccountDependentsCheck = {
  /** The accounts checked, sorted. */
  accounts: string[];
  references: AccountDependentReference[];
  /** Per group: chats, harness agents and cron jobs counted once each; the rest per place. */
  counts: Record<AccountDependentGroup, number>;
  total: number;
  /** A store the check could not read, so its group may be short. */
  unread: string[];
  /** Binds an answer to this exact list: anything that changes asks again. */
  fingerprint: string;
};

export type AccountDependentsExtras = {
  /** Every account pool with its accounts; a pool these accounts would leave empty is listed. */
  pools?: () => ReadonlyArray<{ id: string; name: string; accountOrder: readonly string[] }>;
  /**
   * Pools the removal would leave with no account, already judged (takes the place of `pools`): `refusing` ones block
   * (a named pool something is bound to; Default while other accounts remain), `informing` ones go in the confirm (a
   * pool nothing uses; Default when no account remains at all). Each is a place line.
   */
  emptiedPools?: (going: ReadonlySet<string>) => {
    refusing: string[];
    informing: string[];
    /** The informing pools' ids: chats placed on them are listed as pinned chats are. */
    informingPoolIds?: string[];
  };
  /**
   * Whether `provider` keeps a stored account outside the ones being removed. An `auth.order` list left empty only
   * matters then: with no account left the order goes with the provider, but with others left an empty list would let
   * every one of them in.
   */
  keepsOtherAccounts?: (provider: string) => boolean;
};

const ACCOUNT_CHECK_PROVIDER = "\u0000account-check";

const ACCOUNT_GROUP_OF: Partial<Record<RetargetReference["kind"], AccountDependentGroup>> = {
  "routing-list": "routing",
  "routing-rule": "routing",
  "routing-default": "routing",
  "harness-pool": "routing",
  "chat-pin": "chats",
  "chat-account": "chats",
  "config-model": "settings",
  "config-model-key": "settings",
};

export function authOrderLeftEmpty(
  config: Record<string, unknown>,
  accounts: ReadonlySet<string>,
  keepsOtherAccounts: (provider: string) => boolean,
): string[] {
  const auth = config.auth;
  const order =
    auth && typeof auth === "object" && !Array.isArray(auth) ? (auth as { order?: unknown }).order : undefined;
  if (!order || typeof order !== "object" || Array.isArray(order)) {
    return [];
  }
  const out: string[] = [];
  for (const [provider, list] of Object.entries(order as Record<string, unknown>)) {
    if (!Array.isArray(list)) {
      continue;
    }
    const ids = list.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    if (
      ids.some((id) => accounts.has(id.trim())) &&
      ids.every((id) => accounts.has(id.trim())) &&
      keepsOtherAccounts(provider)
    ) {
      out.push(`1p.json auth.order[${provider}]`);
    }
  }
  return out;
}

export async function checkAccountDependents(
  stores: RetargetStores,
  profileIds: readonly string[],
  extras: AccountDependentsExtras = {},
): Promise<AccountDependentsCheck> {
  const accounts = [...new Set(profileIds.map((id) => id.trim()).filter(Boolean))].toSorted();
  const accountSet = new Set(accounts);
  const ids: RetargetIds = {
    from: ACCOUNT_CHECK_PROVIDER,
    to: NO_TARGET,
    targetProfiles: [`${NO_TARGET}:default`],
    accounts: accountSet,
    accountsOnly: true,
  };
  const found: Collected = { ids, targetAccounts: [], references: [], kept: [], blockers: [], pinnedModels: [] };
  const references: AccountDependentReference[] = [];
  if (accounts.length > 0) {
    await collectPasses(withSessionsAsRead(stores), ids, found);
    for (const ref of found.references) {
      const group = ACCOUNT_GROUP_OF[ref.kind];
      if (!group) {
        continue;
      }
      if (group === "chats") {
        const sessionKey = chatOf(ref.where);
        const spawner = found.spawnedChats?.get(sessionKey);
        references.push(
          spawner
            ? {
                group: "spawnedChats",
                where: ref.where,
                sessionKey,
                spawnerAgentId: resolveAgentIdFromSessionKey(spawner),
              }
            : { group: "chats", where: ref.where, sessionKey },
        );
      } else {
        references.push({ group, where: ref.where });
      }
    }
    for (const entry of found.kept) {
      if (entry.subject === "harness-agent") {
        references.push({ group: "harnessAgents", where: entry.where });
      } else if (entry.subject === "cron-job") {
        references.push({ group: "cronJobs", where: entry.where });
      }
    }
    try {
      for (const where of authOrderLeftEmpty(
        await stores.readConfig(),
        accountSet,
        extras.keepsOtherAccounts ?? (() => true),
      )) {
        references.push({ group: "authOrder", where });
      }
    } catch {
      found.blockers.push("1p.json cannot be read");
    }
    if (extras.emptiedPools) {
      try {
        const judged = extras.emptiedPools(accountSet);
        for (const where of judged.refusing) {
          references.push({ group: "pools", where });
        }
        for (const where of judged.informing) {
          references.push({ group: "emptiedPools", where });
        }
        const emptiedIds = new Set(judged.informingPoolIds ?? []);
        if (emptiedIds.size > 0) {
          const listed = new Set(references.map((ref) => ref.sessionKey).filter(Boolean));
          for (const { sessionKey, entry } of stores.sessions()) {
            const poolId = entry.poolId?.trim();
            if (!poolId || !emptiedIds.has(poolId) || listed.has(sessionKey) || isEndedSpawnedChat(entry)) {
              continue;
            }
            const spawner = entry.spawnedBy?.trim();
            const where = `chat ${sessionKey} poolId`;
            references.push(
              spawner
                ? { group: "spawnedChats", where, sessionKey, spawnerAgentId: resolveAgentIdFromSessionKey(spawner) }
                : { group: "chats", where, sessionKey },
            );
          }
        }
      } catch {
        found.blockers.push("the account pools cannot be read");
      }
    } else if (extras.pools) {
      try {
        for (const pool of extras.pools()) {
          const holds = pool.accountOrder.some((id) => accountSet.has(id));
          if (holds && pool.accountOrder.every((id) => accountSet.has(id))) {
            references.push({ group: "pools", where: `account pool ${pool.name} (${pool.id})` });
          }
        }
      } catch {
        found.blockers.push("the account pools cannot be read");
      }
    }
  }
  const counts = Object.fromEntries(ACCOUNT_DEPENDENT_GROUPS.map((group) => [group, 0])) as Record<
    AccountDependentGroup,
    number
  >;
  for (const group of ["chats", "spawnedChats"] as const) {
    counts[group] = new Set(references.filter((ref) => ref.group === group).map((ref) => ref.sessionKey)).size;
  }
  for (const ref of references) {
    if (ref.group !== "chats" && ref.group !== "spawnedChats") {
      counts[ref.group] += 1;
    }
  }
  const sorted = references.map((ref) => `${ref.group}\n${ref.where}`).toSorted((a, b) => a.localeCompare(b));
  return {
    accounts,
    references,
    counts,
    total: ACCOUNT_DEPENDENT_GROUPS.reduce((sum, group) => sum + counts[group], 0),
    unread: found.blockers,
    fingerprint: createHash("sha256")
      .update(JSON.stringify(["accounts", accounts, sorted]))
      .digest("hex")
      .slice(0, 32),
  };
}

const ACCOUNT_GROUP_WORDS: Record<AccountDependentGroup, [one: string, many: string]> = {
  chats: ["chat pinned to it", "chats pinned to it"],
  spawnedChats: ["spawned chat pinned to it", "spawned chats pinned to it"],
  harnessAgents: ["harness agent", "harness agents"],
  cronJobs: ["cron job", "cron jobs"],
  routing: ["routing chain or fallback", "routing chains and fallbacks"],
  settings: ["model setting", "model settings"],
  authOrder: ["account order it would leave empty", "account orders it would leave empty"],
  pools: ["account pool it would leave empty", "account pools it would leave empty"],
  emptiedPools: ["account pool left empty", "account pools left empty"],
};

/** The counts in words: "3 chats pinned to it and 1 routing chain or fallback", or "" when nothing depends on it. */
export function accountDependentsCountsLine(check: Pick<AccountDependentsCheck, "counts">): string {
  const parts = ACCOUNT_DEPENDENT_GROUPS.filter((group) => check.counts[group] > 0).map((group) => {
    const n = check.counts[group];
    return `${n} ${ACCOUNT_GROUP_WORDS[group][n === 1 ? 0 : 1]}`;
  });
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
