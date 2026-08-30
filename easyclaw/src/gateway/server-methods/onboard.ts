import { resolveEasyStateDir } from "../../canon/paths.js";
import { backfillAccountProfiles } from "../../agents/auth-profiles/account-identity.js";
import { checkOnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
import type { GatewayRequestHandlers } from "./types.js";

/** Above this, a status read is worth telling the operator about. */
const SLOW_STATUS_MS = 500;

export const onboardHandlers: GatewayRequestHandlers = {
  /**
   * Has any provider been onboarded yet, and who is signed in behind each one.
   *
   * Plugin-registered until chunk 11 unit 3. The handler shape is the
   * plugin's: a thrown read becomes an `onboard_status_error` response rather
   * than a rejected promise, because this is the first-run path and the UI
   * shows the code.
   *
   * The backfill call is the reason this handler could not move before the
   * account-identity closure did. It fills in email/plan/org for OAuth
   * providers connected before account capture existed, and it is
   * cooldown-guarded inside, so once captured (or recently attempted) it is a
   * cheap no-op rather than a provider round-trip on every status read.
   */
  "onboard.status": async ({ respond, context }) => {
    const startedAt = Date.now();
    try {
      const stateDir = resolveEasyStateDir();
      const result = checkOnboardStatus(stateDir);
      await backfillAccountProfiles(stateDir, result, context.logGateway);
      const elapsed = Date.now() - startedAt;
      if (elapsed > SLOW_STATUS_MS) {
        context.logGateway.warn(
          `[onboard.status] slow: ${elapsed}ms hasCredentials=${result?.hasCredentials} sources=${result?.sources?.length ?? 0}`,
        );
      }
      respond(true, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      context.logGateway.error(
        `[onboard.status] failed after ${Date.now() - startedAt}ms: ${message}`,
      );
      respond(false, undefined, { code: "onboard_status_error", message });
    }
  },
};
