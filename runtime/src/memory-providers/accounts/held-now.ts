/**
 * What a connect keeps of what the account holds on a space (section 06,
 * "What this instance may do on one space now"): the level and payer its
 * provider's listing says now, never one it said before.
 */

import type { StoredMemorySpace } from "../../memory-space-registry/store.js";
import { heldOf, type SpaceHeld } from "../space-facts.js";
import { listAccountServerSpaces } from "./open.js";
import type { StoredMemoryAccount } from "./store.js";
import { requireAddableProvider } from "./views.js";

/**
 * What the account holds on the space now, from its provider's listing, for a
 * provider whose listing says it (absent for one that says nothing). A listing
 * that fails, or does not say a level, keeps no level: an old one could pass
 * the access cap after the provider took it away. What is kept then is when
 * the level was last known. The connect's own probe of the space refuses a
 * space the provider does not have, with its reason.
 */
export async function heldNow(
  account: StoredMemoryAccount,
  space: string,
  before: StoredMemorySpace | null,
  now: number,
): Promise<SpaceHeld | null | undefined> {
  if (!requireAddableProvider(account.provider).spaces.reportsHeld) {
    return undefined;
  }
  const listed = await listAccountServerSpaces(account.id, account).catch(() => null);
  const found = listed?.find((entry) => entry.id.toLowerCase() === space.toLowerCase());
  const said = found ? heldOf(found) : {};
  if (said.level) {
    return { ...said, levelKnownAt: now };
  }
  const lastKnown = before?.held?.levelKnownAt ?? (before?.held?.level ? before.updatedAt : undefined);
  // What the listing says now, with the level unknown since it was last said.
  const unknown: SpaceHeld = { ...said, ...(lastKnown ? { levelKnownAt: lastKnown } : {}) };
  return Object.keys(unknown).length > 0 ? unknown : null;
}
