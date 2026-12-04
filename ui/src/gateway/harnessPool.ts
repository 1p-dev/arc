import { useCallback, useEffect, useRef, useState } from "react";
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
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

/** The operator's yes, kept with an account that bills: when, where it was given (the page or a card), and how it billed then. */
export type HarnessPoolYes = { at: number; via: "page" | "card"; phrase: BillingPhrase };

/** One account of a harness's own list, as the edits answer it (`harnesses.pool.add`, `.remove`, `.order`). */
export type HarnessPoolListed = {
  profileId: string;
  /** The account's provider ("anthropic", "openai-codex", "openai", ...). */
  provider: string;
  phrase: BillingPhrase;
  /** `pay_per_use` or `plan_can_cost_extra`: the account can add to a bill. */
  canBill: boolean;
  /** A plan account of the harness's own family: in the list by itself, until someone takes it out. */
  family: boolean;
  yes?: HarnessPoolYes;
  /** It can bill and no yes holds for how it bills now: listed, never used until the operator says yes. */
  needsOk?: true;
  /** Opaque, for the card that asks; never shown. */
  fingerprint?: string;
};

/** Router-derived account facts carried on `harnesses.pool.get` entries (runtime/src/gateway/harness-pool/view-list.ts). */
export type HarnessPoolRouterAccount = {
  prefix: string;
  type?: string;
  plan?: string;
  email?: string;
  routerLabel?: string;
  disabledInRouter?: true;
  notServing?: true;
  routerDown?: true;
};

export type HarnessPoolEntryState = "ready" | "cooling" | "parked" | "signed-out" | "needs-ok";

/** One account of the list as the page draws it: the listed account and where it stands now. */
export type HarnessPoolListEntry = HarnessPoolListed & {
  label?: string;
  /** Enriched from onboard.status (`row.account.planLabel`) for router accounts when available. */
  planLabel?: string;
  /** The harness's models come from this account's provider; false: it serves nothing until a model of it is chosen. */
  served: boolean;
  state: HarnessPoolEntryState;
  /** Epoch ms, with `cooling`. */
  restingUntil?: number;
  /** A usage limit's reason, with `cooling`. */
  reason?: string;
  routerAccount?: HarnessPoolRouterAccount;
};

/** An account that could be added: any provider's that serves chat. */
export type HarnessPoolAddable = {
  profileId: string;
  provider: string;
  label?: string;
  /** Enriched from onboard.status (`row.account.planLabel`) for router accounts when available. */
  planLabel?: string;
  phrase: BillingPhrase;
  canBill: boolean;
  served: boolean;
  fingerprint?: string;
  routerAccount?: HarnessPoolRouterAccount;
};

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

/** Where a setting's value came from (runtime/src/gateway/harness-pool/reporting.ts). */
export type HarnessSettingSource = "chosen" | "default";
export type HarnessSettingChoice = "on" | "off";
export type HarnessSettingView = { on: boolean; source: HarnessSettingSource; choice?: HarnessSettingChoice };

/** Whether a harness's sessions report to its maker, and load its maker's connectors: both off unless turned on. */
export type HarnessSettingsView = {
  maker: string;
  reporting?: HarnessSettingView & { switches: string; alsoStops?: string; note?: string; sources: string[] };
  noReporting?: string;
  /** `doc`: where the switch is documented. */
  connectors?: HarnessSettingView & { service: string; switches: string; doc: string };
};

export type HarnessPoolView = {
  harness: string;
  scope: string;
  rule: RoutingRule | null;
  onLimit: HarnessOnLimit;
  /** The harness's built-in routing profile, which its rule is: its model and option at a limit are saved on it. */
  profile?: string;
  /** The harness's own list, in the order it tries the accounts (it tries a cooling one last, wherever it stands here). */
  list: HarnessPoolListEntry[];
  /** The accounts not in the list that could be added. */
  addable: HarnessPoolAddable[];
  pools: HarnessPoolProvider[];
  sessions: HarnessPoolSession[];
  /** Its reporting and connectors settings; absent for a harness Arc does not define (or an older runtime). */
  settings?: HarnessSettingsView;
  /** The runtime's clock when it was read. */
  now: number;
};

/** A harness name as the runtime accepts it (`harnesses.pool.get`, the `harness:<name>` scope). */
export const HARNESS_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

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

/**
 * The chain a rule names inline, when its `use` is one: the only shape the page edits. An Auto pick with models also
 * has a `models` field, but writing a chain back would turn it into a fixed one, so it is read and left to Advanced
 * Routing like a list, a role or a need.
 */
export function inlineChain(rule: RoutingRule | null): string[] | null {
  if (!rule) return [];
  return "models" in rule.use && !isAutoPick(rule.use) ? rule.use.models : null;
}


// ── The list's three edits ──────────────────────────────────────────────────

const ADD_METHOD = "harnesses.pool.add";
const REMOVE_METHOD = "harnesses.pool.remove";
const ORDER_METHOD = "harnesses.pool.order";

/** Why the runtime refused an edit (its `payload.code`): see runtime/src/gateway/harness-pool/edits.ts. */
export type HarnessPoolEditCode = "unknown_account" | "needs_yes" | "changed" | "invalid";

/**
 * An edit the runtime refused, or one that never got an answer. `code` is the runtime's reason when it gave one:
 * `changed` means the account bills another way than the dialog said (read again and ask again), `unknown_account`
 * that it is gone. The page's own add never meets `needs_yes`: it is the operator's yes, so it opens the dialog first.
 */
export class HarnessPoolEditError extends Error {
  readonly code?: HarnessPoolEditCode;
  readonly phrase?: BillingPhrase;
  constructor(message: string, code?: HarnessPoolEditCode, phrase?: BillingPhrase) {
    super(message);
    this.name = "HarnessPoolEditError";
    this.code = code;
    this.phrase = phrase;
  }
}

/** What an edit answers: whether anything changed, and the list as it stands now (ids and billing, no standing). */
export type HarnessPoolEdited = { harness: string; changed: boolean; list: HarnessPoolListed[] };

const EDIT_CODES: readonly string[] = ["unknown_account", "needs_yes", "changed", "invalid"];

async function editPool(gw: GatewayClient, method: string, params: Record<string, unknown>): Promise<HarnessPoolEdited> {
  const res = await gw.request(method, params);
  // The gateway answers a refused edit with an error frame rather than rejecting, and puts the reason in the payload.
  if (!res || !res.ok) {
    const refusal = res?.payload as { code?: unknown; phrase?: unknown } | undefined;
    const code = typeof refusal?.code === "string" && EDIT_CODES.includes(refusal.code) ? (refusal.code as HarnessPoolEditCode) : undefined;
    const phrase = billingPhraseFromWire(refusal?.phrase);
    throw new HarnessPoolEditError((res?.error as { message?: string } | undefined)?.message ?? `${method} failed`, code, phrase);
  }
  return res.payload as HarnessPoolEdited;
}

/**
 * Put an account in a harness's list: at `position` (from 0), or the end when left out; one already listed stays where it
 * is. For an account that can bill, this call IS the operator's yes (the runtime records it as given on the page), so
 * the page asks first and calls it only on the dialog's confirm. Send `phrase`, how the dialog showed it billing: the
 * runtime refuses with `changed` when the account bills another way by then.
 */
export function addToHarnessPool(
  gw: GatewayClient,
  harness: string,
  profileId: string,
  options: { position?: number; phrase?: BillingPhrase } = {},
): Promise<HarnessPoolEdited> {
  return editPool(gw, ADD_METHOD, {
    harness,
    profileId,
    ...(options.position !== undefined ? { position: options.position } : {}),
    ...(options.phrase ? { phrase: options.phrase } : {}),
  });
}

/** Take an account out: it stays out, a plan account of the harness's own family included, until it is added again. */
export function removeFromHarnessPool(gw: GatewayClient, harness: string, profileId: string): Promise<HarnessPoolEdited> {
  return editPool(gw, REMOVE_METHOD, { harness, profileId });
}

/** Set the try order: the whole list's ids in their new order, as the runtime keeps those named first and the rest after. */
export function orderHarnessPool(gw: GatewayClient, harness: string, order: readonly string[]): Promise<HarnessPoolEdited> {
  return editPool(gw, ORDER_METHOD, { harness, order: [...order] });
}

const SETTING_METHOD = "harnesses.settings.set";

/**
 * Set one of a harness's settings: on, off, or back to its default (`default`). It reaches a running session at its next
 * turn, which reopens it with the new setting.
 */
export async function setHarnessSetting(
  gw: GatewayClient,
  harness: string,
  setting: "reporting" | "connectors",
  value: HarnessSettingChoice | "default",
): Promise<void> {
  const res = await gw.request(SETTING_METHOD, { harness, setting, value });
  if (!res || !res.ok) {
    throw new Error((res?.error as { message?: string } | undefined)?.message ?? `${SETTING_METHOD} failed`);
  }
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
export function useHarnessPool(harness: string): PoolRead & { reload: () => Promise<boolean> } {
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
  // The newest read asked of each harness: a read of one never makes another's answer stale (a write finishing on the
  // tab the page has left reads that tab's pool again, and must not drop the first read of the tab it is on now).
  const latest = useRef(new Map<string, number>());

  /** Reads the pool again; resolves true when the runtime answered, false when it did not or the page is not connected. */
  const reload = useCallback((): Promise<boolean> => {
    if (!connected) return Promise.resolve(false);
    const id = (latest.current.get(harness) ?? 0) + 1;
    latest.current.set(harness, id);
    return readPool(gw, harness).then(
      (view) => {
        LAST_VIEW.set(harness, view);
        if (id !== latest.current.get(harness)) return true;
        // An answer that lands after the page has moved on to another harness belongs to the one it asked about.
        setHeld((before) => (before.harness === harness ? { harness, view, error: null, skewMs: view.now - Date.now() } : before));
        return true;
      },
      (error) => {
        if (id !== latest.current.get(harness)) return false;
        setHeld((before) =>
          before.harness === harness ? { ...before, error: error instanceof Error ? error.message : String(error) } : before,
        );
        return false;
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
