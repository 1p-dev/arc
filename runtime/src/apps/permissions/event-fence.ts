/**
 * Which broadcast events an Arc app's connection hears (`gateway/server-broadcast.ts`): nothing once its credential
 * has ended, in the moments before the sweep closes its socket. This installation's apps then hear what their scopes
 * allow, approvals and pairing included, as the operator's page does; any other app never hears an approval or a
 * pairing, whatever scopes it holds (a separate permission, off by default, `access.ts`). Every event goes through the
 * ordinary role and scope checks.
 */

import { APPROVALS_SCOPE, PAIRING_SCOPE } from "../../gateway/method-scopes.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHoldsFullAccess, appIsThisInstallations } from "./access.js";
import type { AppCredentialLiveness } from "./method-fence.js";

export function appHearsEvent(
  app: AppConnectionMark,
  requiredScopes: readonly string[] | undefined,
  sessions: AppCredentialLiveness,
): boolean {
  if (!sessions.isLive(app.credential)) {
    return false;
  }
  // This installation's apps are the operator, like the UI: an approval or a pairing reaches them when their scopes,
  // their minting device's, allow it (Frank, 24 Nov 2026, 23:00-23:03).
  if (!requiredScopes || appHoldsFullAccess(app) || appIsThisInstallations(app)) {
    return true;
  }
  return !requiredScopes.includes(APPROVALS_SCOPE) && !requiredScopes.includes(PAIRING_SCOPE);
}
