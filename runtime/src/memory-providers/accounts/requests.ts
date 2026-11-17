/**
 * The memory providers' cards (section 08, "Billing choices are cards"): what
 * a card names, built from what the account's provider declares, and what an
 * approved card writes, through the same runtime methods the pages use. The
 * `memory_accounts` tool raises them; the permission requests host applies an
 * approved one here.
 */

import type { MemoryRequestChange } from "../../canon/permission-requests-memory.js";
import { addableProvider } from "../registry.js";
import type { AddableProvider, MemoryMeter } from "../types.js";
import { setMemoryAccountPlace } from "./service.js";
import { readStoredMemoryAccount, type StoredMemoryAccount } from "./store.js";
import { hostOf } from "./views.js";

const METER_WORDS: Readonly<Record<MemoryMeter, string>> = {
  search: "searches",
  read: "reads",
  save: "saves",
  index: "indexing",
  sleep: "sleep",
  storage: "storage",
};

function list(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Where the account's memories are kept, as a card names the destination. */
function keptAt(provider: AddableProvider, account: StoredMemoryAccount): string {
  return provider.added.selfRun ? `your ${provider.name} server at ${hostOf(account.url)}` : provider.name;
}

/** The card for using an account automatically: what it is then used for, how it bills and what leaves. */
export function memoryPlaceChange(
  account: StoredMemoryAccount,
  provider: AddableProvider,
  connected: number,
): MemoryRequestChange {
  const noun = connected === 1 ? provider.spaces.noun.one : provider.spaces.noun.many;
  const meters = provider.declares.meters.map((meter) => METER_WORDS[meter]);
  const uses =
    connected === 0
      ? `The ${provider.spaces.noun.many} you connect from it are then searched in every search of the projects they are connected to, and offered for saves where connected as Use and update.`
      : `Its ${connected} connected ${noun} are then searched in every search of the projects they are connected to, and offered for saves where connected as Use and update.`;
  const counts = meters.length > 0 ? ` ${provider.name} counts ${list(meters)} on its bill, in its own units.` : "";
  return {
    kind: "memory",
    action: "place",
    account: account.id,
    label: account.name,
    phrase: provider.added.bills,
    uses,
    sends: `The words of each such search, and each note saved there, leave this instance for ${keptAt(provider, account)}.${counts}`,
  };
}

/** Writes what an approved card asked for, as the page writes it, or says why nothing was changed. */
export async function applyMemoryRequest(change: MemoryRequestChange): Promise<void> {
  const account = readStoredMemoryAccount(change.account);
  const provider = account ? addableProvider(account.provider) : null;
  if (!account || !provider) {
    throw new Error(`Nothing was changed: the memory account ${change.label} is no longer connected.`);
  }
  if (provider.added.bills !== change.phrase) {
    throw new Error(`Nothing was changed: ${change.label} changed since this was asked. Ask again.`);
  }
  // As the last step of adding the account writes it: used automatically, and the step answered.
  await setMemoryAccountPlace(account.id, "automatic", { confirm: true });
}
