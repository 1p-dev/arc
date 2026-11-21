/**
 * What an app holds: its credential's scopes, and whether it acts as the owner.
 *
 * Layer 3's "full access" permission (decision 5 of 21 Nov 2026) is not built. When it is, `appHoldsFullAccess` is
 * where it is read, and three things follow from it together: the app's requests act as the owner (`appActsAsOwner`,
 * which every owner judgement derives from), it reaches the approvals and pairing groups and hears their events
 * (`method-fence.ts`, `event-fence.ts`), and its credential is minted with admin beside read and write (here).
 */

import { READ_SCOPE, WRITE_SCOPE } from "../../gateway/method-scopes.js";
import type { AppConnectionMark } from "../app-credential.js";

/**
 * The scopes every app credential is minted with (`app-credential.ts`), whatever its connect frame asks for. Never
 * admin, which passes every scope check and makes a chat message the owner's (the design review of 21 Nov 2026).
 */
export const APP_CREDENTIAL_SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;

/** Layer 3's full-access permission. No app holds it in layer 1. */
export function appHoldsFullAccess(_app: AppConnectionMark): boolean {
  return false;
}

/**
 * May this app's request act as the owner: the session's sticky owner stamp, the owner-only tools, `/approve`,
 * `/config` and `/exec`, a steer into a running turn that may be the owner's? False in layer 1, for every app.
 */
export function appActsAsOwner(app: AppConnectionMark): boolean {
  return appHoldsFullAccess(app);
}
