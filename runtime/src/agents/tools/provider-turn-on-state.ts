/**
 * Whether what an approval card asked to turn back on (`provider-turn-on-card.ts`) is on now. Read before the card says
 * that it stays off: the operator may have turned it on while the card waited, or an undo may not have held.
 */
import { isOperatorDisableActive } from "../../canon/availability.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { providerRowsOf } from "../providers/provider-switch.js";
import { providersStoreAvailable } from "../providers/store.js";

type Row = { id: string; enabled: boolean };

export type TurnOnStateNow =
  | { is: "on"; store: AuthProfileStore }
  | { is: "off" }
  /** Disconnected meanwhile. */
  | { is: "gone" }
  /** It couldn't be read, or only a part of it is on. */
  | { is: "unknown" };

/** The provider's rows. Throws where the store can't be read, which would otherwise look like no rows. */
export function readProviderRowsStrict(providerId: string): Row[] {
  if (!providersStoreAvailable()) {
    throw new Error("providers store unavailable");
  }
  return providerRowsOf(providerId);
}

/** The accounts. Throws where they can't be read, which would otherwise look like none. */
export function readAccountsStrict(): AuthProfileStore {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  const failed = getAuthStoreLoadError(agentDir);
  if (failed) {
    throw new Error(`auth profile store unavailable: ${failed.message}`);
  }
  return store;
}

function providerState(rows: readonly Row[], offWhenAsked: readonly string[], connected: boolean) {
  if (rows.length === 0) {
    // A provider without a row of its own is on while it has an account.
    return connected ? "on" : "gone";
  }
  if (rows.every((row) => row.enabled)) {
    return "on";
  }
  return rows.some((row) => row.enabled && offWhenAsked.includes(row.id)) ? "unknown" : "off";
}

export function readTurnOnState(params: {
  target: { profileId: string; providerStayedOff: boolean; accountStayedOff: boolean };
  /** The provider's rows that were off when the card was raised. */
  offWhenAsked: readonly string[];
  readRows: () => readonly Row[];
  readStore: () => AuthProfileStore;
  hasAccounts: (store: AuthProfileStore) => boolean;
  now: number;
}): TurnOnStateNow {
  const { target, now } = params;
  try {
    const store = params.readStore();
    const parts = new Set<"on" | "off" | "gone" | "unknown">();
    if (target.providerStayedOff) {
      parts.add(providerState(params.readRows(), params.offWhenAsked, params.hasAccounts(store)));
    }
    if (target.accountStayedOff) {
      const off = isOperatorDisableActive(store.operatorDisabled?.[target.profileId], now);
      parts.add(!store.profiles[target.profileId] ? "gone" : off ? "off" : "on");
    }
    if (parts.has("gone")) {
      return { is: "gone" };
    }
    if (parts.size !== 1 || parts.has("unknown")) {
      return { is: "unknown" };
    }
    return parts.has("on") ? { is: "on", store } : { is: "off" };
  } catch {
    return { is: "unknown" };
  }
}
