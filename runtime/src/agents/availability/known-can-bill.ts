/**
 * Whether the accounts behind a model may add to a bill, for the sentences that warn an agent about a model used only
 * when picked: true when any stored account of its provider can, or is a plan and nothing says whether usage past it
 * bills (`storedProfileBill`); false when none can (a plan known to bill nothing more, an included or a free account);
 * undefined when no account is stored to tell by, which those sentences say as "may bill per use".
 */

import type { RoutingKind } from "../../canon/routing-kinds.js";
import { storedProfileBill } from "../auth-profiles/may-bill.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import { evaluateAvailability, type EvaluateAvailabilityDeps } from "./evaluate.js";

export function knownCanBill(
  kind: RoutingKind,
  modelRef: { provider: string; model: string },
  deps?: EvaluateAvailabilityDeps,
): boolean | undefined {
  const { accounts } = evaluateAvailability({ kind, modelRef, caller: "agent" }, deps);
  if (accounts.length === 0) {
    return undefined;
  }
  const store = deps?.store ?? ensureAuthProfileStore(deps?.agentDir, { allowKeychainPrompt: false });
  return accounts.some(
    (account) =>
      account.canBill ||
      storedProfileBill(store, account.profileId, modelRef.model, modelRef.provider) !== "cannot_bill",
  );
}
