/**
 * What an Arc app's connection may not call, whatever its scopes say. An app reaches the gateway as the person who
 * opened it (decision 1 of 21 Nov 2026: no method allow-list), bound to the project each call carries, so there is no
 * list of what it may call. The method registry says what each method is (`gateway/method-project-scope.ts`): the
 * project fence holds a project method to the call's project (`project-fence.ts`). This installation's own apps are
 * the operator (Frank, 24 Nov 2026, 23:00-23:03), so an instance-wide method, or one that declares no project scope,
 * reaches them as it reaches the operator's page; only an app that is not this installation's (a downloaded app,
 * none yet) is refused them. Beside that, a short list of what only the person's own hand does:
 *
 * - The credential must still be live on every call, as a local runtime capability is: a revoked, expired or
 *   removed app's socket answers nothing even before it is closed.
 * - The approvals and pairing groups: answering an exec approval, pairing a device or a peer, revoking a token.
 *   Decision 5 makes these a separate app permission, off by default (layer 3, `access.ts`). An app never gets more
 *   than the device that opened it, and admin stays off its credential.
 * - Where operator requests are sent (`operator.setConfig`).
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
 *
 * The operator inbox's answers (`APP_OWNER_ANSWER_METHODS`) reach an app that acts as the owner (`appActsAsOwner`):
 * an answer from the org map is the operator's own, marked as from that app (Frank, 23 Nov 2026, 21:40-21:41;
 * `appAnswerer` in `sender.ts`). The paired computer, its browser and the Trash's writes (`node.invoke`,
 * `browser.request`, `node.pending.enqueue`, `trash.*`) are not on the list either: an app is written by the operator
 * or the operator's own agents, so it is the operator, as their page is (Frank, 24 Nov 2026, 23:02). Downloaded
 * third-party apps will be outside by default, with per-app permissions for these; that is not built.
 */

import { isProjectScopedMethod } from "../../gateway/method-project-scope.js";
import { isApprovalMethod, isGatewayMethodClassified, isPairingMethod } from "../../gateway/method-scopes.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark, AppCredentialStore } from "../app-credential.js";
import { appActsAsOwner, appHoldsFullAccess, appIsThisInstallations } from "./access.js";

/** Methods only the person's own connection calls. The approvals and pairing groups are refused by group. */
export const APP_REFUSED_METHODS: ReadonlySet<string> = new Set([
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

/** The operator inbox's answers and their action lease: an app that acts as the owner answers as the operator. */
export const APP_OWNER_ANSWER_METHODS: ReadonlySet<string> = new Set([
  "operator.respondToRequest",
  "operator.cancelRequest",
  "operator.claimAction",
  "operator.finaliseAction",
  "operator.releaseAction",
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
    (!isProjectScopedMethod(method) && !appIsThisInstallations(app)) ||
    (APP_OWNER_ANSWER_METHODS.has(method) && !appActsAsOwner(app)) ||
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
