import type { NotRoutableReason } from "../../canon/account-routability.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { providerRoutability } from "../auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isTurnedOff, type KindRow, type ListedKind, type KindStoredLists } from "./kind-resolver.js";
import { readKindLists, readOperatorIgnoredModelKeys, readRoutingTable } from "./store.js";

/**
 * What a kind's row builder reads besides the rows (routable model lists plan,
 * phase 5): what the operator placed in the kind's lists, the operator's
 * provider order and the models the operator ignored. A caller hands these in
 * as values, so a test, a page and a call all ask the resolver the same
 * question; production reads the routing store.
 */
export type KindSources = {
  stored: () => KindStoredLists;
  providerOrder: () => readonly string[];
  ignored: () => ReadonlySet<string>;
};

export function productionKindSources(kind: ListedKind): KindSources {
  return {
    stored: () => readKindLists(kind),
    providerOrder: () => {
      try {
        return readRoutingTable().providerOrder ?? [];
      } catch {
        // No routing store (embedded and test contexts): no operator order.
        return [];
      }
    },
    ignored: readOperatorIgnoredModelKeys,
  };
}

/**
 * Whether the operator turned `key` off for `kind` (its "off" switch): the one
 * question every path that runs a row named on purpose asks before it runs it,
 * so a call, an agent's own voice or the operator's pick is refused there with
 * `turnedOffRefusal`. A store that cannot be read turns nothing off.
 */
export function isTurnedOffForKind(kind: ListedKind, key: string, sources?: Pick<KindSources, "stored">): boolean {
  return isTurnedOff((sources ?? productionKindSources(kind)).stored(), key);
}

/** A stored key as `provider` and `model`, or undefined when it has no model part. */
export function splitKindKey(key: string): { provider: string; model: string } | undefined {
  const slash = key.indexOf("/");
  return slash > 0 && slash < key.length - 1
    ? { provider: key.slice(0, slash), model: key.slice(slash + 1) }
    : undefined;
}

/**
 * A kind's catalogue `rows` with the rows the operator wrote by hand after
 * them: a model the catalogue does not list, on a provider that serves the
 * kind (a custom connection, Ollama). Every key the operator set makes one, the
 * order's and each switch's alike, so a key held only by its switch (turned
 * off, then left out by a later order write) is still a row: drawn under
 * Turned off with Turn back on, and refused when a call names it.
 * `providerOf` answers the row's provider for a key's provider part, or
 * undefined when that provider does not serve the kind.
 */
export function withHandWrittenRows(
  rows: readonly KindRow[],
  stored: KindStoredLists,
  providerOf: (provider: string) => string | undefined,
): KindRow[] {
  const all = [...rows];
  const known = new Set(rows.map((row) => row.key));
  for (const key of [...stored.routable, ...stored.notRoutable, ...(stored.allowed ?? []), ...(stored.off ?? [])]) {
    const parts = splitKindKey(key);
    const provider = parts ? providerOf(parts.provider) : undefined;
    if (provider && !known.has(key)) {
      known.add(key);
      all.push({ key, provider, tier: 9, offeredOnly: true });
    }
  }
  return all;
}

/**
 * THE account level of every kind's rows (routing experience, lane 3): whether
 * the row's provider has an account Player One may use by itself for `kind`,
 * from the place stored for that kind (`providerRoutability`, the one reader).
 * A kind's file never computes the verdict itself: it hands this to the kind
 * resolver as `accountReason`, and an allowed model is lifted above it there.
 *
 * A provider with no stored account (a keyless endpoint, the platform's own
 * transcriber, the voice that needs no key) has nothing to keep out. A store
 * that cannot be read keeps nothing out either, so a read error never strips
 * an instance of its providers: the provider access seam still refuses the
 * call. Read once for each provider and call.
 */
export function kindAccountReason(params: {
  kind: RoutingKind;
  /** The credential store in hand. Absent: the agent's own, read when first asked. */
  authStore?: AuthProfileStore;
  agentDir?: string;
}): (row: Pick<KindRow, "provider">) => NotRoutableReason | undefined {
  let store: AuthProfileStore | null | undefined = params.authStore;
  const readStore = (): AuthProfileStore | undefined => {
    if (store === undefined) {
      try {
        store = ensureAuthProfileStore(params.agentDir ?? resolvePlayerOneCodingAgentDir(), {
          allowKeychainPrompt: false,
        });
      } catch {
        store = null;
      }
    }
    return store ?? undefined;
  };
  const verdicts = new Map<string, NotRoutableReason | undefined>();
  return (row) => {
    if (!verdicts.has(row.provider)) {
      const accounts = readStore();
      const answer = accounts
        ? providerRoutability({ store: accounts, provider: row.provider, kind: params.kind })
        : undefined;
      verdicts.set(row.provider, answer && !answer.routable ? answer.reason : undefined);
    }
    return verdicts.get(row.provider);
  };
}
