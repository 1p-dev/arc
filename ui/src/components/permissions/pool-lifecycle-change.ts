/**
 * The pool lifecycle kinds of a `pool-assign` change (create, update or delete a pool, or unassign an agent's own):
 * read strictly off the wire, and laid out as the card's rows, so the card shows everything approval writes
 * (`runtime/src/canon/permission-requests-pool-assign.ts`).
 */

import { parseAccountPoolPlacement, type AccountPoolPlacement } from "@/gateway/accountPools";
import { poolHarnessLabel, summarizePoolPlacement } from "@/lib/accountPoolDisplay";
import { isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";

export const POOL_LIFECYCLE_KINDS = ["pool-create", "pool-update", "pool-delete", "agent-unassign"] as const;
export type PoolLifecycleKind = (typeof POOL_LIFECYCLE_KINDS)[number];

export function isPoolLifecycleKind(value: unknown): value is PoolLifecycleKind {
  return typeof value === "string" && (POOL_LIFECYCLE_KINDS as readonly string[]).includes(value);
}

/** One pool the agent's work pays from next, and the projects it is for. */
export interface PoolAssignNextPool {
  poolName: string;
  payerSummary: string;
  projects: string[];
  /** Which of a harness agent's chats it pays for; absent for all of them. */
  chats?: "harness" | "arc";
}

const NEXT_POOL_CHATS_WORDS = {
  harness: " for chats on a coding harness",
  arc: " for chats and tasks on Arc",
} as const;

export type PoolLifecycleStrategy =
  | { kind: "inherit" }
  | { kind: "profile"; profileId: string }
  | { kind: "auto"; models?: string[] };

export interface PoolLifecycleFields {
  /** Pool-update: the pool's new name. */
  nextPoolName?: string;
  /** Pool-create / pool-update: the whole account list, in order. Pool-delete: the accounts in the pool. */
  accountOrder?: string[];
  previousAccountOrder?: string[];
  /** Pool-create / pool-update: the other pools an account being added is already in. */
  accountOtherPools?: Record<string, string[]>;
  /** Pool-update: each account's name, by id. */
  accountNames?: Record<string, string>;
  /** Pool-create / pool-update: every capability that is off (`[]`: none). */
  disabledKinds?: RoutingKind[];
  previousDisabledKinds?: RoutingKind[];
  strategy?: PoolLifecycleStrategy;
  /** `null` goes back to the install setting. */
  placement?: AccountPoolPlacement | null;
  /** Pool-create: the harness sign-ins added. Pool-delete: those that go with the pool. By label, else by id. */
  signInLabels?: string[];
  allowedHarnesses?: string[] | null;
  affectedProjects?: string[];
  affectedAgents?: string[];
  boundApiKeyCount?: number;
  /** Pool-delete: the pool's stored sign-in list can't be read. */
  signInsUnreadable?: true;
  /** Agent-unassign. */
  agentName?: string;
  nextPools?: PoolAssignNextPool[];
}

/** Thrown inside this module only, when a field isn't one this build can draw: the whole card is then unreadable. */
class UnreadableField extends Error {}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new UnreadableField();
  return value.trim();
}

function texts(value: unknown): string[] {
  if (!Array.isArray(value)) throw new UnreadableField();
  return [...new Set(value.map(text))];
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new UnreadableField();
  return value;
}

function kinds(value: unknown): RoutingKind[] {
  if (value === null) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableField();
  return Object.entries(value).map(([kind, off]) => {
    if (!isRoutingKind(kind) || off !== true) throw new UnreadableField();
    return kind;
  });
}

function strategy(value: unknown): PoolLifecycleStrategy {
  if (!value || typeof value !== "object") throw new UnreadableField();
  const raw = value as Record<string, unknown>;
  if (raw.kind === "inherit") return { kind: "inherit" };
  if (raw.kind === "profile") return { kind: "profile", profileId: text(raw.profileId) };
  if (raw.kind === "auto") return { kind: "auto", ...(raw.models === undefined ? {} : { models: texts(raw.models) }) };
  throw new UnreadableField();
}

function placement(value: unknown): AccountPoolPlacement | null {
  if (value === null) return null;
  const parsed = parseAccountPoolPlacement(value);
  if (!parsed) throw new UnreadableField();
  return parsed;
}

function signInLabels(refs: unknown, added: unknown): string[] {
  const labels = new Map<string, string>();
  for (const entry of added === undefined ? [] : Array.isArray(added) ? added : [undefined]) {
    if (!entry || typeof entry !== "object") throw new UnreadableField();
    const raw = entry as Record<string, unknown>;
    const place = `${text(raw.harnessName)} on ${text(raw.computerName)}, ${raw.home === undefined ? "default home" : `~/${text(raw.home)}`}`;
    const name = raw.displayName === undefined ? place : `${text(raw.displayName)} (${place})`;
    const otherPools = raw.otherPools === undefined ? [] : texts(raw.otherPools);
    labels.set(text(raw.profileId), otherPools.length > 0 ? `${name}. Also in: ${otherPools.join(", ")}` : name);
  }
  return texts(refs).map((ref) => labels.get(ref) ?? ref);
}

function poolsByAccount(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableField();
  return Object.fromEntries(Object.entries(value).map(([id, pools]) => [text(id), texts(pools)]));
}

function namesByAccount(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableField();
  return Object.fromEntries(Object.entries(value).map(([id, name]) => [text(id), text(name)]));
}

function nextPools(value: unknown): PoolAssignNextPool[] {
  if (!Array.isArray(value) || value.length === 0) throw new UnreadableField();
  return value.map((entry) => {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const projects = texts(raw.projects);
    if (projects.length === 0) throw new UnreadableField();
    const chats = raw.chats === "harness" || raw.chats === "arc" ? raw.chats : undefined;
    if (raw.chats !== undefined && !chats) throw new UnreadableField();
    return {
      poolName: text(raw.poolName),
      payerSummary: text(raw.payerSummary),
      projects,
      ...(chats ? { chats } : {}),
    };
  });
}

/** Runs `read` only for a field the change carries. */
function field<K extends keyof PoolLifecycleFields>(
  raw: Record<string, unknown>,
  key: K,
  read: (value: unknown) => PoolLifecycleFields[K],
): Partial<PoolLifecycleFields> {
  return raw[key] === undefined ? {} : { [key]: read(raw[key]) };
}

function readFields(kind: PoolLifecycleKind, raw: Record<string, unknown>): PoolLifecycleFields {
  if (kind === "agent-unassign") {
    return { nextPools: nextPools(raw.nextPools), ...field(raw, "agentName", text) };
  }
  if (text(raw.targetId).toLowerCase() !== text(raw.poolId).toLowerCase()) throw new UnreadableField();
  if (kind === "pool-delete") {
    const refs = raw.previousHarnessSignInRefs === null ? [] : texts(raw.previousHarnessSignInRefs);
    const labels = (raw.removedHarnessSignInLabels ?? {}) as Record<string, unknown>;
    return {
      ...field(raw, "accountOrder", texts),
      signInLabels: refs.map((ref) => (labels[ref] === undefined ? ref : text(labels[ref]))),
      ...(raw.previousHarnessSignInRefsInvalid === true ? { signInsUnreadable: true } : {}),
    };
  }
  const written = {
    ...field(raw, "accountOrder", texts),
    ...field(raw, "disabledKinds", kinds),
    ...field(raw, "strategy", strategy),
    ...field(raw, "placement", placement),
  };
  if (kind === "pool-create") {
    return {
      ...written,
      ...(raw.harnessSignInRefs === undefined || raw.harnessSignInRefs === null
        ? {}
        : { signInLabels: signInLabels(raw.harnessSignInRefs, raw.addedHarnessSignIns) }),
      ...field(raw, "allowedHarnesses", (value) => (value === null ? null : texts(value))),
      ...field(raw, "accountOtherPools", poolsByAccount),
    };
  }
  const change = { ...written, ...field(raw, "nextPoolName", text) };
  if (Object.keys(change).length === 0) throw new UnreadableField();
  return {
    ...change,
    ...(change.accountOrder ? { previousAccountOrder: texts(raw.previousAccountOrder) } : {}),
    ...(change.disabledKinds ? { previousDisabledKinds: kinds(raw.previousDisabledKinds) } : {}),
    ...field(raw, "accountOtherPools", poolsByAccount),
    ...field(raw, "accountNames", namesByAccount),
    ...field(raw, "affectedProjects", texts),
    ...field(raw, "affectedAgents", texts),
    ...field(raw, "boundApiKeyCount", count),
  };
}

/** A lifecycle change's own fields, or undefined when one of them can't be drawn. */
export function readPoolLifecycleFields(
  kind: PoolLifecycleKind,
  raw: Record<string, unknown>,
): PoolLifecycleFields | undefined {
  try {
    return readFields(kind, raw);
  } catch (error) {
    if (error instanceof UnreadableField) return undefined;
    throw error;
  }
}

export interface PoolLifecycleRow {
  id: string;
  term: string;
  lines: string[];
}

const kindWords = (list: readonly RoutingKind[]) => list.map((kind) => ROUTING_KIND_LABELS[kind]).join(", ");

function strategyWords(value: PoolLifecycleStrategy): string {
  if (value.kind === "inherit") return "Inherit routing";
  if (value.kind === "profile") return `Profile ${value.profileId}`;
  return value.models && value.models.length > 0 ? `Auto (${value.models.join(", ")})` : "Auto";
}

/** The card's rows under the pool and its payer: everything the change writes, then the work it affects. */
export function poolLifecycleRows(
  change: PoolLifecycleFields & { targetKind: string; targetId: string },
): PoolLifecycleRow[] {
  const rows: PoolLifecycleRow[] = [];
  const add = (id: string, term: string, lines: readonly string[]) => {
    if (lines.length > 0) rows.push({ id, term, lines: [...lines] });
  };
  if (change.targetKind === "agent-unassign") {
    add("agent", "Agent", [change.agentName ?? change.targetId]);
    add(
      "next-pools",
      "Paid by next",
      (change.nextPools ?? []).map(
        (next) =>
          `${next.payerSummary} in ${next.projects.join(", ")}${next.chats ? NEXT_POOL_CHATS_WORDS[next.chats] : ""}`,
      ),
    );
    add("elsewhere", "Other projects", ["Chats in any other project pay by that project's settings."]);
    return rows;
  }
  if (change.targetKind === "pool-delete") {
    add("deletes", "Deletes", ["This pool. Its accounts stay in their other pools."]);
    add("accounts", "Accounts", change.accountOrder?.length ? change.accountOrder : ["None"]);
    const signIns = change.signInsUnreadable ? ["The stored list can't be read."] : (change.signInLabels ?? []);
    if (signIns.length > 0) add("sign-ins", "Harness sign-ins", [...signIns, "Computers stay signed in."]);
    return rows;
  }

  const updating = change.targetKind === "pool-update";
  if (change.nextPoolName) add("new-name", "New name", [change.nextPoolName]);
  if (change.accountOrder) {
    const order = change.accountOrder;
    const before = change.previousAccountOrder ?? [];
    const names = change.accountNames ?? {};
    // Two accounts of one name are told apart by their ids, as the question does.
    const named = (id: string) => {
      const name = names[id];
      if (!name) return id;
      return Object.entries(names).some(([other, otherName]) => other !== id && otherName === name)
        ? `${name} (${id})`
        : name;
    };
    const withOtherPools = (id: string) => {
      const pools = change.accountOtherPools?.[id];
      return pools ? `${named(id)}. Also in: ${pools.join(", ")}` : named(id);
    };
    if (updating) {
      add("accounts-added", "Adding", order.filter((id) => !before.includes(id)).map(withOtherPools));
      add("accounts-removed", "Removing", before.filter((id) => !order.includes(id)).map(named));
    }
    const lines = order.map(updating ? named : withOtherPools);
    add("accounts", updating ? "Accounts, in order" : "Accounts", lines.length > 0 ? lines : ["None"]);
  }
  if (change.disabledKinds) {
    const off = change.disabledKinds;
    if (updating) {
      const before = change.previousDisabledKinds ?? [];
      const turnedOn = before.filter((kind) => !off.includes(kind));
      const turnedOff = off.filter((kind) => !before.includes(kind));
      if (turnedOn.length > 0) add("kinds-on", "Turning on", [kindWords(turnedOn)]);
      if (turnedOff.length > 0) add("kinds-off", "Turning off", [kindWords(turnedOff)]);
    } else if (off.length > 0) {
      add("kinds-off", "Turned off", [kindWords(off)]);
    }
  }
  if (change.strategy) add("strategy", "Models", [strategyWords(change.strategy)]);
  if (change.placement !== undefined) {
    add("placement", "Placement", [summarizePoolPlacement(change.placement ?? undefined)]);
  }
  if (change.signInLabels) {
    add("sign-ins", "Harness sign-ins", change.signInLabels.length > 0 ? change.signInLabels : ["None"]);
  }
  if (change.allowedHarnesses) {
    add("allowed-harnesses", "Allowed harnesses", [change.allowedHarnesses.map(poolHarnessLabel).join(", ")]);
  }
  add("affected-projects", "Used by projects", change.affectedProjects ?? []);
  add("affected-agents", "Used by agents", change.affectedAgents ?? []);
  if (change.boundApiKeyCount) add("affected-keys", "API keys", [`${change.boundApiKeyCount} use this pool`]);
  return rows;
}
