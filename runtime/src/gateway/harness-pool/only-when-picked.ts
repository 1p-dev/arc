/**
 * Whether an account of a harness's list is kept for a person's pick: one the operator uses "only when picked" for
 * chat, while another account of its provider is on for chat. It is the ordinary chat's rule, asked of the one decider
 * (`agents/auth-profiles/routability.ts`, `onlyWhenPickedRefusal`), so a harness and a chat leave the same accounts
 * alone. An account that bills is not judged here: it is in a list only when it is on for chat, or with the operator's
 * yes for that harness.
 */

import { onlyWhenPickedRefusal, storedProfileCanBill } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

export function keptForPick(store: AuthProfileStore, profileId: string): boolean {
  const cred = store.profiles[profileId];
  if (!cred || cred.type === "machine" || storedProfileCanBill(store, profileId)) {
    return false;
  }
  return onlyWhenPickedRefusal({ store, provider: cred.provider, kind: "chat", keptOut: [profileId] }) !== undefined;
}
