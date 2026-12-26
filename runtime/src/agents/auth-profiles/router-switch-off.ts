/**
 * What the operator is told when a router's plain connection is switched off (`placeConnectionUnpinnedOffByDefault`):
 * the saved choices that used it and the accounts of the same router they move to.
 *
 * The list is saved in `routing.db` BEFORE the rewrite, because a choice already rewritten no longer reads as a change:
 * after a failure or a restart halfway, the next sync or the boot replay adds what is still to change to it. It rings
 * once the rewrite is done, when `clearPendingSavedChoicesRepair` tells the listener the gateway sets
 * (`gateway/router-switch-off-notice.ts`), or at the next boot.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type AgentHarnessRow, listAgentHarnesses } from "../agent-harness/store.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { readRouterSwitchOffNotices, writeRouterSwitchOffNotice } from "../routing/migration-redirects.js";
import { listAccountPools } from "../routing/pools-store.js";
import {
  readRoutingTable,
  retargetRoutingReferences,
  type RoutingReferenceChange,
  type RoutingReferenceRewrite,
} from "../routing/store.js";
import {
  type MigratedModelRefPlan,
  providerOfModelRef,
  readConfigWithAgents,
  rewriteConfigSavedChoices,
  rewriteHarnessAgentsSavedChoices,
  rewriteMigratedModelChain,
  rewriteMigratedModelEntry,
  shouldSkipGlobalStoresInVitest,
} from "./migrate-saved-choices.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

const log = createSubsystemLogger("router-switch-off");

/** Where a saved choice lives, which decides where the notice says to change it. */
const SWITCH_OFF_PLACES = [
  "default",
  "rule",
  "list",
  "kind",
  "ignored",
  "chat-route",
  "pool",
  "agent",
  "setting",
  "channel",
] as const;
export type SwitchOffPlace = (typeof SWITCH_OFF_PLACES)[number];

/** One saved choice that moved off a router's plain connection. */
export type SwitchOffChange = {
  place: SwitchOffPlace;
  /** Tells it from the others of its place: a rule's id, a config path, a chat's key. Never shown. */
  id: string;
  /** What the operator calls it: a rule's id, a list's label, a pool's, agent's or channel's name, a config path. */
  name: string;
  /** The router's accounts it uses now, first to last (profile ids, named when the notice rings). */
  accounts: string[];
  /** For a choice that holds a model and no account: the providers it uses now, which only this router serves. */
  providers?: string[];
};

export type RouterSwitchOffNotice = { version: 1; at: number; changes: SwitchOffChange[] };

/** A saved choice as the rewrite found it and as it leaves it. */
type RewrittenChoice = Pick<SwitchOffChange, "place" | "id" | "name"> & {
  before: readonly string[];
  after: readonly string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
}

/** Every kind of change the rewrite can report; undefined for one that is no choice of the operator's. */
const ROUTING_PLACES: Record<RoutingReferenceChange["kind"], SwitchOffPlace | undefined> = {
  "routing-default": "default",
  "routing-rule": "rule",
  "routing-list": "list",
  "kind-order": "kind",
  "model-switch": "kind",
  "routing-ignored": "ignored",
  "chat-route": "chat-route",
  "route-activation": "chat-route",
  // The marker of what Arc itself first put in a kind's order.
  "kind-seed": undefined,
  // They hold providers and account ids, and no model of the plain connection.
  "provider-order": undefined,
  "harness-pool": undefined,
};

/** `routing.db`, from the dry run of the rewrite itself. */
async function routingChoices(rewrite: RoutingReferenceRewrite): Promise<RewrittenChoice[]> {
  const scan = await retargetRoutingReferences(rewrite, { apply: false });
  if (!scan) {
    throw new Error("routing store unavailable");
  }
  const lists = scan.changes.length > 0 ? readRoutingTable().lists : undefined;
  return scan.changes.flatMap((change) => {
    const place = ROUTING_PLACES[change.kind];
    // No `after`: the moved model already had a row, which takes this one's place.
    const moved = change.after ?? rewrite.rowKey(change.before);
    if (!place || !moved) {
      return [];
    }
    // `where` is "<label> <id>": two words before the id, or for a kind's rows the kind itself.
    const id = change.where.split(" ").slice(2).join(" ");
    const name = place === "list" ? lists?.[id]?.label?.trim() || id : id;
    const models = (raw: string): string[] => {
      if (place === "kind" || place === "ignored") {
        return [raw];
      }
      const parsed = JSON.parse(raw) as unknown;
      return strings(isRecord(parsed) ? parsed.models : parsed);
    };
    return [{ place, id, name, before: models(change.before), after: models(moved) }];
  });
}

/** A setting's place and name. Below a channel a path can hold a phone number or a chat id, so only the channel shows. */
function settingName(path: readonly string[]): Pick<SwitchOffChange, "place" | "name"> {
  if (path[0] !== "channels") {
    return { place: "setting", name: path.join(".") };
  }
  return { place: "channel", name: (path[1] === "modelByChannel" ? path[2] : path[1]) ?? "" };
}

/** Every string the config rewrite changed, by path; a `{ primary, fallbacks }` choice counts as one. */
function configChoices(
  before: unknown,
  after: unknown,
  path: string[],
  out: RewrittenChoice[],
  moveKey: (key: string) => string | undefined,
  agent?: string,
): void {
  const push = (was: string[], is: string[]): void => {
    if (was.join("\n") !== is.join("\n")) {
      const named = agent ? { place: "agent" as const, name: agent } : settingName(path);
      out.push({ ...named, id: path.join("."), before: was, after: is });
    }
  };
  if (Array.isArray(before) && Array.isArray(after)) {
    if ([...before, ...after].every((item) => typeof item === "string")) {
      push(before, after);
      return;
    }
    before.forEach((item: unknown, index) => {
      const id =
        path.join(".") === "agents.list" && isRecord(item) && typeof item.id === "string" ? item.id : undefined;
      const name = id && isRecord(item) ? (typeof item.name === "string" && item.name.trim()) || id : agent;
      configChoices(item, after[index], [...path, id ?? String(index)], out, moveKey, name);
    });
    return;
  }
  if (!isRecord(before) || !isRecord(after)) {
    if (typeof before === "string" && typeof after === "string") {
      push([before], [after]);
    }
    return;
  }
  const whole = new Set<string>();
  if (typeof before.primary === "string" || Array.isArray(before.fallbacks)) {
    const chain = (node: Record<string, unknown>) => [...strings(node.primary), ...strings(node.fallbacks)];
    push(chain(before), chain(after));
    whole.add("primary").add("fallbacks");
  }
  if (typeof before.provider === "string" && typeof before.model === "string") {
    push([`${before.provider}/${before.model}`], [`${String(after.provider)}/${String(after.model)}`]);
    whole.add("provider").add("model");
  }
  // A map keyed by model (`agents.defaults.models`) changes its keys; the key moved to may have been there already.
  const moved = Object.keys(before).filter((key) => !whole.has(key) && !(key in after));
  push(
    moved,
    moved.flatMap((key) => moveKey(key) ?? []),
  );
  for (const key of Object.keys(before)) {
    if (!whole.has(key) && key in after) {
      configChoices(before[key], after[key], [...path, key], out, moveKey, agent);
    }
  }
}

/** The saved choices `plan` is about to rewrite, in every store. Throws when one cannot be read. */
async function choicesToRewrite(params: {
  plan: MigratedModelRefPlan;
  profileMap: ReadonlyMap<string, string>;
  routing: RoutingReferenceRewrite;
}): Promise<RewrittenChoice[]> {
  const { plan, profileMap } = params;
  const out: RewrittenChoice[] = [];
  out.push(...(await routingChoices(params.routing)));
  for (const pool of listAccountPools()) {
    const before = pool.strategy.kind === "auto" ? (pool.strategy.models ?? []) : [];
    const after = rewriteMigratedModelChain(before, plan, profileMap);
    if (after) {
      out.push({ place: "pool", id: pool.id, name: pool.name, before, after });
    }
  }
  if (shouldSkipGlobalStoresInVitest()) {
    return out;
  }
  const agentNames = new Map<string, string>();
  const config: Record<string, unknown> = await readConfigWithAgents().catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return {}; // no settings file, so nothing in it to move
    }
    throw err;
  });
  for (const agent of isRecord(config.agents) && Array.isArray(config.agents.list) ? config.agents.list : []) {
    if (isRecord(agent) && typeof agent.id === "string" && typeof agent.name === "string" && agent.name.trim()) {
      agentNames.set(agent.id.toLowerCase(), agent.name.trim());
    }
  }
  configChoices(
    config,
    rewriteConfigSavedChoices(config, plan, profileMap).next,
    [],
    out,
    (key) => rewriteMigratedModelEntry(key, plan, profileMap, { bareOnly: true })?.[0],
  );
  const rows = listAgentHarnesses();
  const models = (row: AgentHarnessRow | undefined) => [...strings(row?.model), ...(row?.models ?? [])];
  await rewriteHarnessAgentsSavedChoices(plan, profileMap, {
    list: () => rows,
    set: async (next) => {
      const id = `harness.${next.agentId}`;
      const before = models(rows.find((row) => row.agentId === next.agentId));
      const name = agentNames.get(next.agentId.toLowerCase()) ?? next.agentId;
      out.push({ place: "agent", id, name, before, after: models(next) });
    },
  });
  return out;
}

/** What `choice` means for one router: undefined when it did not use that router's plain connection. */
function changeForRouter(
  choice: RewrittenChoice,
  store: AuthProfileStore,
  connectionProfileId: string,
): SwitchOffChange | undefined {
  const router = normalizeProviderIdForAuth(store.profiles[connectionProfileId]?.provider ?? "");
  const usedPlainConnection = choice.before.some((entry) => {
    const { model, profile } = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref);
    return providerOfModelRef(model) === router && (!profile || profile === connectionProfileId);
  });
  if (!usedPlainConnection) {
    return undefined;
  }
  const accounts = new Set<string>();
  const providers = new Set<string>();
  for (const entry of choice.after) {
    const { model, profile } = splitTrailingAuthProfile(splitTrailingThinkingLevel(entry).ref);
    const credential = profile ? store.profiles[profile] : undefined;
    if (
      profile &&
      isVirtualAccountCredential(credential) &&
      credential.via.connectionProfileId === connectionProfileId
    ) {
      accounts.add(profile);
    } else if (!profile && !choice.before.includes(entry)) {
      providers.add(providerOfModelRef(model) ?? "");
    }
  }
  providers.delete("");
  if (accounts.size === 0 && providers.size === 0) {
    return undefined;
  }
  const { place, id, name } = choice;
  return { place, id, name, accounts: [...accounts], ...(providers.size > 0 ? { providers: [...providers] } : {}) };
}

/** One router's changes, once per choice: a kind's rows, or a chat's route and its activation, read as one. */
function changesForRouter(
  choices: readonly RewrittenChoice[],
  store: AuthProfileStore,
  connectionProfileId: string,
): Map<string, SwitchOffChange> {
  const out = new Map<string, SwitchOffChange>();
  for (const choice of choices) {
    const change = changeForRouter(choice, store, connectionProfileId);
    if (!change) {
      continue;
    }
    const key = changeKey(change);
    const same = out.get(key);
    const providers = [...new Set([...(same?.providers ?? []), ...(change.providers ?? [])])];
    out.set(key, {
      ...change,
      accounts: [...new Set([...(same?.accounts ?? []), ...change.accounts])],
      ...(providers.length > 0 ? { providers } : {}),
    });
  }
  return out;
}

function changeKey(change: Pick<SwitchOffChange, "place" | "id">): string {
  return `${change.place}\u0000${change.id}`;
}

function parseNotice(value: unknown): RouterSwitchOffNotice | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.at !== "number" || !Array.isArray(value.changes)) {
    return undefined;
  }
  const changes = value.changes.filter(
    (change): change is SwitchOffChange =>
      isRecord(change) &&
      (SWITCH_OFF_PLACES as readonly unknown[]).includes(change.place) &&
      typeof change.id === "string" &&
      typeof change.name === "string" &&
      Array.isArray(change.accounts),
  );
  return changes.length > 0 ? { version: 1, at: value.at, changes } : undefined;
}

/** The notices still to ring, by the router's connection profile id. */
export function listRouterSwitchOffNotices(): Map<string, RouterSwitchOffNotice> {
  const out = new Map<string, RouterSwitchOffNotice>();
  for (const [connectionProfileId, value] of readRouterSwitchOffNotices()) {
    const notice = parseNotice(value);
    if (notice) {
      out.set(connectionProfileId, notice);
    }
  }
  return out;
}

/** Drops a router's notice: it has rung, or its connection was switched off anew and the list starts over. */
export function dropRouterSwitchOffNotice(connectionProfileId: string): void {
  writeRouterSwitchOffNotice(connectionProfileId, undefined);
}

/**
 * Saves what is about to change for each of these routers, added to what an earlier try saved. Call it right before the
 * rewrite, which waits for it: it throws when a store cannot be read or the list cannot be saved.
 */
export async function saveRouterSwitchOffChanges(params: {
  connectionProfileIds: readonly string[];
  store: AuthProfileStore;
  plan: MigratedModelRefPlan;
  profileMap: ReadonlyMap<string, string>;
  routing: RoutingReferenceRewrite;
  /** Asked right before the save: another sync may have finished this router, and rung, since the choices were read. */
  stillPending: (connectionProfileId: string) => boolean;
  now: number;
}): Promise<void> {
  const choices = await choicesToRewrite(params);
  for (const connectionProfileId of params.connectionProfileIds) {
    const found = changesForRouter(choices, params.store, connectionProfileId);
    if (found.size === 0 || !params.stillPending(connectionProfileId)) {
      continue;
    }
    const saved = listRouterSwitchOffNotices().get(connectionProfileId);
    const changes = new Map((saved?.changes ?? []).map((change) => [changeKey(change), change]));
    for (const [key, change] of found) {
      changes.set(key, change);
    }
    writeNotice(connectionProfileId, saved?.at ?? params.now, [...changes.values()]);
  }
}

/** Takes out of a router's list what has not moved, for one whose rewrite stops here. */
export async function dropUnmovedSwitchOffChanges(params: {
  connectionProfileId: string;
  store: AuthProfileStore;
  plan: MigratedModelRefPlan;
  profileMap: ReadonlyMap<string, string>;
  routing: RoutingReferenceRewrite;
}): Promise<void> {
  const saved = listRouterSwitchOffNotices().get(params.connectionProfileId);
  if (!saved) {
    return;
  }
  const unmoved = changesForRouter(await choicesToRewrite(params), params.store, params.connectionProfileId);
  writeNotice(
    params.connectionProfileId,
    saved.at,
    saved.changes.filter((change) => !unmoved.has(changeKey(change))),
  );
}

function writeNotice(connectionProfileId: string, at: number, changes: SwitchOffChange[]): void {
  const notice: RouterSwitchOffNotice | undefined = changes.length > 0 ? { version: 1, at, changes } : undefined;
  writeRouterSwitchOffNotice(connectionProfileId, notice);
}

let finishedListener: (() => void | Promise<void>) | undefined;

/** Set (or, with none, clear) who is told that a router's saved choices are all rewritten. The gateway sets it at boot. */
export function setRouterSwitchOffFinishedListener(listener?: () => void | Promise<void>): void {
  finishedListener = listener;
}

/** Tells the listener. Never throws: the notice is kept and rings at the next boot. */
export async function routerSwitchOffFinished(): Promise<void> {
  try {
    await finishedListener?.();
  } catch (err) {
    log.warn(`evt=router_switch_off_unannounced error=${formatErrorMessage(err)}`);
  }
}
