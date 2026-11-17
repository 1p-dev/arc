/**
 * The operator said Allow on a `harness-pool` card (canon `permission-requests-harness-pool.ts`): the account goes into
 * the harness's list where the card said, as the Admin Harnesses page adds it, with the card as their yes. Asked again
 * at Allow: an account that is gone, or that bills another way than the card said, changes nothing, and the card says
 * why.
 */

import type { HarnessPoolRequestChange } from "../../canon/permission-requests-harness-pool.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { defaultHarnessPoolEditDeps, editHarnessPool, type HarnessPoolEditDeps } from "./edits.js";

const log = createSubsystemLogger("gateway/harness-pool");

export function applyHarnessPoolRequest(change: HarnessPoolRequestChange, deps?: HarnessPoolEditDeps): void {
  const outcome = editHarnessPool({
    harness: change.harness,
    edit: {
      action: "add",
      profileId: change.profileId,
      ...(change.position !== undefined ? { position: change.position } : {}),
    },
    // The card's account as it was shown: billing another way, or holding another key under the same id, it is asked again.
    yes: { via: "card", phrase: change.phrase, fingerprint: change.fingerprint },
    deps: deps ?? defaultHarnessPoolEditDeps(loadConfig()),
  });
  if (!outcome.ok) {
    throw new Error(
      outcome.code === "unknown_account"
        ? `Nothing was changed: the account ${change.label} is no longer connected.`
        : outcome.code === "changed"
          ? `Nothing was changed: ${change.label} bills another way, or holds another key, since this was asked. Ask again.`
          : `Nothing was changed: ${outcome.message}`,
    );
  }
  log.info(`evt=harness-pool-edited harness=${change.harness} action=add profile=${change.profileId} by=card`);
}
