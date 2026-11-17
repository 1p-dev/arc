import { useCallback, useEffect, useRef, useState } from "react";
import type { GatewayClient } from "./client";
import { useGateway, useGatewayStatus } from "./hooks";
import { isAutoPick, type RoutingRule, type RoutingTable } from "./routing";
import { useVisiblePolling } from "./useVisiblePolling";

/**
 * A coding harness's pool, for Admin > Harnesses: what `harnesses.pool.get` answers for one harness, and the rule the
 * page writes through the ordinary routing write. A copy of the wire contract in
 * runtime/src/gateway/harness-pool/view.ts, which the UI cannot import. The pool has no store of its own: the rule is
 * the routing table's rule for scope `harness:<name>`, the accounts are Admin > Accounts' placement, and a cooling
 * account is the runtime's cooldown. (The runtime's own names for it say resting, `restingUntil` and
 * `all-accounts-resting`; the page says Cooling, as Accounts does.)
 */

export const HARNESS_POOL_METHOD = "harnesses.pool.get";

/** What a harness does when its account reaches a limit (the rule's `onLimit`; absent reads as `fallover`). */
export type HarnessOnLimit = "fallover" | "wait";

export type HarnessPoolAccount = {
  profileId: string;
  /** The account's own name, as Admin > Accounts shows it. */
  label?: string;
  /** A key that can add to a bill; false for a plan or subscription. */
  canBill: boolean;
  /** Epoch ms, set while the account is cooling. */
  restingUntil?: number;
  /** Why it is cooling: "5h-limit", "weekly-limit", "rate-limit-burst", ... */
  reason?: string;
};

export type HarnessPoolProvider = { provider: string; accounts: HarnessPoolAccount[] };

export type HarnessSessionState = "idle" | "running" | "error";

export type HarnessPoolSession = {
  sessionKey: string;
  label?: string;
  state: HarnessSessionState;
  mode: "persistent" | "oneshot";
  /** A turn runs in this runtime now; `running` without one is a turn that was cut off. */
  liveTurn: boolean;
  halted?: true;
  lastActivityAt: number;
  /** The account each provider's pool has the session on; empty until its key is served and after a restart. */
  accounts: Array<{ provider: string; profileId: string }>;
  waiting?: { until: number; since: number; reason: "all-accounts-resting" };
};

export type HarnessPoolView = {
  harness: string;
  scope: string;
  rule: RoutingRule | null;
  onLimit: HarnessOnLimit;
  pools: HarnessPoolProvider[];
  sessions: HarnessPoolSession[];
  /** The runtime's clock when it was read. */
  now: number;
};

/** A harness name as the runtime accepts it (`harnesses.pool.get`, the `harness:<name>` scope). */
export const HARNESS_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The routing scope a harness's rule names. */
export function harnessScope(harness: string): string {
  return `harness:${harness}`;
}

/** The id a new harness rule takes. */
export function harnessRuleId(harness: string): string {
  return `harness-${harness}`;
}

/**
 * The harness names a routing table has rules for (`harness:<name>` in a rule's conditions), in table order. The page
 * offers a tab for each beside the two it always has, since the runtime keeps no list of harnesses to ask.
 */
export function harnessesInTable(table: RoutingTable | null | undefined): string[] {
  const names: string[] = [];
  for (const rule of table?.rules ?? []) {
    for (const when of rule.when) {
      const value = Array.isArray(when.value) ? when.value : [when.value];
      if (when.provider !== "scope" || when.op === "matches") continue;
      for (const entry of value) {
        const name = typeof entry === "string" && entry.startsWith("harness:") ? entry.slice("harness:".length) : "";
        // A name the runtime would refuse is no tab: its link would open another harness.
        if (HARNESS_NAME.test(name) && !names.includes(name)) names.push(name);
      }
    }
  }
  return names;
}

export type HarnessRulePatch = { onLimit?: HarnessOnLimit; models?: string[] };

/**
 * The table with the harness's rule changed. The rule is found by its id (`rule.id` from `harnesses.pool.get`) and
 * rebuilt from itself, so what the page does not touch (its conditions, its switch, its role, a limit option set
 * elsewhere) stays as it was: `withAgentRule` rebuilds field by field and would drop `onLimit`. With no such rule, a
 * new one is added after the others (a bare scope context matches only an explicit scope rule, so nothing shadows it),
 * under an id no rule has: the pool reads only enabled rules, so a rule of the usual id that is switched off is not
 * "the harness's rule", and writing into it would save to a rule that stays off. Returns a new table.
 */
export function withHarnessRule(
  table: RoutingTable,
  harness: string,
  ruleId: string | undefined,
  patch: HarnessRulePatch,
): RoutingTable {
  const rules = [...(table.rules ?? [])];
  const index = ruleId === undefined ? -1 : rules.findIndex((rule) => rule.id === ruleId);
  const base: RoutingRule =
    index >= 0
      ? rules[index]
      : { id: freeRuleId(rules, harness), enabled: true, when: [{ provider: "scope", value: harnessScope(harness) }], use: { models: [] } };
  const next: RoutingRule = { ...base };
  if (patch.onLimit) next.onLimit = patch.onLimit;
  if (patch.models) next.use = { models: patch.models };
  if (index >= 0) rules[index] = next;
  else rules.push(next);
  return { ...table, rules };
}

/** `harness-<name>`, or the first of `harness-<name>-2`, `-3` ... that no rule has. */
function freeRuleId(rules: readonly RoutingRule[], harness: string): string {
  const taken = new Set(rules.map((rule) => rule.id));
  const base = harnessRuleId(harness);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/**
 * The chain a rule names inline, when its `use` is one: the only shape the page edits. An Auto pick with models also
 * has a `models` field, but writing a chain back would turn it into a fixed one, so it is read and left to Advanced
 * Routing like a list, a role or a need.
 */
export function inlineChain(rule: RoutingRule | null): string[] | null {
  if (!rule) return [];
  return "models" in rule.use && !isAutoPick(rule.use) ? rule.use.models : null;
}

type PoolRead = { view: HarnessPoolView | null; error: string | null; skewMs: number };
/** What the hook holds: a read, and the harness it is a read of. */
type Held = PoolRead & { harness: string };

// A revisited harness paints from what it last read while the new read is out.
const LAST_VIEW = new Map<string, HarnessPoolView>();

/** Forget what each harness last read (a test's way to start from nothing). */
export function forgetHarnessPools(): void {
  LAST_VIEW.clear();
}

/** How often the page reads again while it is visible: no event says a session moved, and a cooldown ends by the clock. */
export const HARNESS_POOL_POLL_MS = 15_000;

async function readPool(gw: GatewayClient, harness: string): Promise<HarnessPoolView> {
  const res = await gw.request(HARNESS_POOL_METHOD, { harness });
  if (!res.ok) throw new Error((res.error as { message?: string } | undefined)?.message ?? "harnesses.pool.get failed");
  return res.payload as HarnessPoolView;
}

/**
 * One harness's pool, read on arrival, whenever an account cools or is cleared (`cooldowns.changed`), and on a slow
 * timer while the page is visible. A failed read keeps the last answer on screen and says so; `skewMs` is the
 * runtime's clock less this one's, so "back in 2 h" does not depend on the browser's clock.
 */
export function useHarnessPool(harness: string): PoolRead & { reload: () => Promise<void> } {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const connected = status === "connected";
  const fromCache = (name: string): Held => {
    const view = LAST_VIEW.get(name) ?? null;
    return { harness: name, view, error: null, skewMs: view ? view.now - Date.now() : 0 };
  };
  const [held, setHeld] = useState<Held>(() => fromCache(harness));
  // A new harness shows its own last answer in the same commit, not a frame of the old one's.
  if (held.harness !== harness) setHeld(fromCache(harness));
  const latest = useRef(0);

  const reload = useCallback((): Promise<void> => {
    if (!connected) return Promise.resolve();
    const id = ++latest.current;
    return readPool(gw, harness).then(
      (view) => {
        LAST_VIEW.set(harness, view);
        if (id !== latest.current) return;
        // An answer that lands after the page has moved on to another harness belongs to the one it asked about.
        setHeld((before) => (before.harness === harness ? { harness, view, error: null, skewMs: view.now - Date.now() } : before));
      },
      (error) => {
        if (id !== latest.current) return;
        setHeld((before) =>
          before.harness === harness ? { ...before, error: error instanceof Error ? error.message : String(error) } : before,
        );
      },
    );
  }, [gw, harness, connected]);

  useEffect(() => {
    reload();
  }, [reload]);
  useEffect(() => gw.on("cooldowns.changed", reload), [gw, reload]);
  useVisiblePolling(reload, connected, HARNESS_POOL_POLL_MS);

  const { harness: _of, ...read } = held.harness === harness ? held : fromCache(harness);
  return { ...read, reload };
}
