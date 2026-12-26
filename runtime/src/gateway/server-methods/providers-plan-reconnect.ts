import {
  clearModelsAllowedForUsesLeftOff,
  keepUsesOffOnPlan,
  usesOffNow,
} from "../../agents/auth-profiles/account-place.js";
import { savedPlanAnswer } from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";

/**
 * The operator connects an account again and says it is on a plan, where the saved answer was that it is not: a
 * correction as in the account's window (`confirmAccountPlaces`), so it starts nothing by itself. Judged on the locked
 * store, around the write that saves the new key and the answer.
 */
export function planCorrectionOnConnect(profileId: string) {
  let clearedAllowed: string[] = [];
  return {
    aroundWrite: (store: AuthProfileStore) => {
      const corrects = savedPlanAnswer(store, profileId) === false;
      const off = corrects ? usesOffNow(store, profileId) : [];
      return () => {
        if (corrects) {
          keepUsesOffOnPlan(store, profileId, off);
          clearedAllowed = clearModelsAllowedForUsesLeftOff(store, profileId, off);
        }
      };
    },
    /** The models allowed one by one that went off with a use left off. */
    clearedAllowed: () => clearedAllowed,
  };
}
