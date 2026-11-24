/**
 * What an Arc app's connection may not call, whatever its scopes say. An app reaches the gateway as the person who
 * opened it (decision 1 of 21 Nov 2026: no method allow-list), so this is a short list of what only the person's own
 * hand does, and of what has no project scope (`unscoped-methods.ts`). Everything else is let through only by the
 * project fence (`project-fence.ts`): what the call names must be the app's own project's (the PR 195 review, P1;
 * D-eb4868af24c2: an app in project B never reaches project A).
 *
 * - The credential must still be live on every call, as a local runtime capability is: a revoked, expired or
 *   removed app's socket answers nothing even before it is closed.
 * - The approvals and pairing groups: answering an exec approval, pairing a device or a peer, revoking a token.
 *   Decision 5 makes these a separate app permission, off by default (layer 3, `access.ts`).
 * - The operator inbox's answers (`operator.ts`): answering a request on the person's behalf, its action lease, and
 *   where requests are sent.
 * - Minting or renewing an app credential: only the operator's page opens an app, so an app cannot open another, or
 *   keep itself alive.
 * - Other consents and lasting reach: approving or rejecting a job's plan, activating a flow provider (whose
 *   `overrideApproval` skips its checks), and a webhook, a public endpoint that would outlive the credential. The flow
 *   runtime's own verbs (`flow.runtime.*`) are a running flow's, never an app's: `injectIntoSession` queues a turn
 *   under the flow's provenance.
 * - Deferred work that runs as the owner or as another's verb: `wake` queues a system event the gateway stamps with
 *   the owner's run authority for the next sentry run; `voice.event` writes a runtime notice into any chat and is
 *   the voice bot's; `webhook.register` and `webhook.setEnabled`, like `webhook.create`, open a public endpoint.
 * - Any method nobody has classified: those default to the write scope (`method-scopes.ts`), so every plugin
 *   method would reach an app unreviewed (`voicecall.initiate` spends money). An app is deny-by-default for them.
 */

import { isApprovalMethod, isGatewayMethodClassified, isPairingMethod } from "../../gateway/method-scopes.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark, AppCredentialStore } from "../app-credential.js";
import { appHoldsFullAccess } from "./access.js";
import { APP_UNSCOPED_METHODS, APP_UNSCOPED_PREFIXES } from "./unscoped-methods.js";

/** Methods only the person's own connection calls. The approvals and pairing groups are refused by group. */
export const APP_REFUSED_METHODS: ReadonlySet<string> = new Set([
  "operator.respondToRequest",
  "operator.cancelRequest",
  "operator.claimAction",
  "operator.finaliseAction",
  "operator.releaseAction",
  "operator.setConfig",
  "apps.session.mint",
  "apps.session.renew",
  "job.approvePlan",
  "job.rejectPlan",
  "flow.providers.setState",
  "webhook.create",
  "webhook.register",
  "webhook.setEnabled",
  "wake",
  "voice.event",
]);

/** Method families an app never reaches. */
export const APP_REFUSED_PREFIXES: readonly string[] = ["flow.runtime."];

export const APP_SESSION_ENDED_CODE = "app_session_ended";
export const APP_METHOD_REFUSED_CODE = "app_not_permitted";

/** The one thing the fences ask the credential store: is this credential still live. A dep, so this stays a leaf. */
export type AppCredentialLiveness = Pick<AppCredentialStore, "isLive">;

/** The gate's answer for an app's call to this method, or null when the method is the app's to call. */
export function appMethodRefusal(
  method: string,
  app: AppConnectionMark,
  sessions: AppCredentialLiveness,
): ErrorShape | null {
  if (!sessions.isLive(app.credential)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, "this app's session has ended; the page opens it again", {
      details: { code: APP_SESSION_ENDED_CODE },
    });
  }
  const consentGroup = !appHoldsFullAccess(app) && (isApprovalMethod(method) || isPairingMethod(method));
  if (
    !isGatewayMethodClassified(method) ||
    APP_UNSCOPED_METHODS.has(method) ||
    APP_UNSCOPED_PREFIXES.some((prefix) => method.startsWith(prefix)) ||
    consentGroup ||
    APP_REFUSED_METHODS.has(method) ||
    APP_REFUSED_PREFIXES.some((prefix) => method.startsWith(prefix))
  ) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `method not permitted for an app: ${method}`, {
      details: { code: APP_METHOD_REFUSED_CODE },
    });
  }
  return null;
}
