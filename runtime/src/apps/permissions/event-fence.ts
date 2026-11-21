/**
 * Which broadcast events an Arc app's connection hears (`gateway/server-broadcast.ts`): nothing once its credential
 * has ended, in the moments before the sweep closes its socket, and never an approval or a pairing, whatever scopes
 * it holds, because answering them is a separate app permission, off by default (`access.ts`). Every other event
 * goes through the ordinary role and scope checks.
 */

import { APPROVALS_SCOPE, PAIRING_SCOPE } from "../../gateway/method-scopes.js";
import type { AppConnectionMark } from "../app-credential.js";
import { appHoldsFullAccess } from "./access.js";
import type { AppCredentialLiveness } from "./method-fence.js";

export function appHearsEvent(
  app: AppConnectionMark,
  requiredScopes: readonly string[] | undefined,
  sessions: AppCredentialLiveness,
): boolean {
  if (!sessions.isLive(app.credential)) {
    return false;
  }
  if (!requiredScopes || appHoldsFullAccess(app)) {
    return true;
  }
  return !requiredScopes.includes(APPROVALS_SCOPE) && !requiredScopes.includes(PAIRING_SCOPE);
}
