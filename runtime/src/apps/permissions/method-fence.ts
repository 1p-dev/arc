/**
 * What an Arc app's connection may not call, whatever its scopes say.
 *
 * - The credential must still be live on every call, as a local runtime capability is: a revoked, expired or
 *   removed app's socket answers nothing even before it is closed.
 * - No app mints or renews an app credential (`APP_SESSION_METHODS`): only the operator's own page opens an app.
 * - This installation's own apps, Arc's and its projects' (`appIsThisInstallations`), are the operator, like the UI
 *   (Frank, 24 Nov 2026, 23:00-23:03: "No fence and no setting"). Nothing else here refuses them: the ordinary role and
 *   scope checks hold them to the scopes their minting device gave them (`appScopesAtMint`, R7-1: never more than
 *   that device), so an owner's page gives its app admin, approvals and pairing. The project fence still holds their
 *   project methods to the project they name, as context (`project-fence.ts`), and the gateway marks what they send,
 *   answer and approve with the app it came from (`sender.ts`, `param-rules.ts`).
 * - Any other app (a downloaded one; none exist) is refused, until per-app permissions exist: an instance-wide or
 *   undeclared method (`gateway/method-project-scope.ts`), the approvals and pairing groups, the methods below (the
 *   operator inbox's answers and where requests are sent, minting or renewing an app credential, a job's plan, a flow
 *   provider, webhooks, `wake` and `voice.event`), the flow runtime's own verbs (`flow.runtime.*`), and any method
 *   nobody has classified, which would otherwise default to the write scope.
 */

import { isProjectScopedMethod } from "../../gateway/method-project-scope.js";
import { isApprovalMethod, isGatewayMethodClassified, isPairingMethod } from "../../gateway/method-scopes.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark, AppCredentialStore } from "../app-credential.js";
import { appHoldsFullAccess, appIsThisInstallations } from "./access.js";

/** Methods only the person's own connection calls. The approvals and pairing groups are refused by group. */
export const APP_REFUSED_METHODS: ReadonlySet<string> = new Set([
  "connections.bindCustomOAuthClient",
  "connections.vaultClients",
  "operator.setConfig",
  "job.approvePlan",
  "job.rejectPlan",
  "flow.providers.setState",
  "webhook.create",
  "webhook.register",
  "webhook.setEnabled",
  "wake",
  "voice.event",
]);

/**
 * Project-scoped operator inbox reads and file-signing helpers. This installation's own apps (Live arc, project apps)
 * reach them pinned to their project (including inside a pretend project), because `PROJECT_SCOPED_METHODS` pins
 * `projectId`; a downloaded app is refused them here as well as inside the handlers.
 */
export const APP_OPERATOR_PROJECT_METHODS: ReadonlySet<string> = new Set([
  "operator.inboxList",
  "operator.inboxThread",
  "workspace.files.signUrl",
]);

/**
 * The operator inbox's answers, their "Explain more" and their action lease. This installation's apps answer as the
 * operator, marked as from that app (`appAnswerer`, `sender.ts`): "an answer from the org map app is Frank's own
 * answer, marked 'from the org app'" (Frank, 23 Nov 2026, 21:40-21:41; the Arc lead, 25 Nov 2026, 11:33). "Explain
 * more" (Frank, 26 Nov 2026) is a press on the same card that writes a turn into the asking chat, so it is classed
 * with the answers. Any other app (a downloaded one, none yet) is refused them.
 */
export const APP_ANSWER_METHODS: ReadonlySet<string> = new Set([
  "operator.respondToRequest",
  "operator.replyToRequest",
  "operator.retryHeldReply",
  "operator.discardHeldReply",
  "operator.dismissRequest",
  "operator.undoDismiss",
  "operator.markNoticesRead",
  "operator.explainRequest",
  "operator.cancelRequest",
  "operator.claimAction",
  "operator.finaliseAction",
  "operator.releaseAction",
]);

/**
 * Minting or renewing an app credential: no app's connection does either, this installation's included. Only the
 * operator's own page opens an app (`apps/app-session-rpc.ts`), so an app cannot open another or keep itself alive;
 * the UI's relay refuses them too, and this holds them in the runtime whatever the edge does (the review of #206,
 * 25 Nov 2026, P3 1).
 */
export const APP_SESSION_METHODS: ReadonlySet<string> = new Set(["apps.session.mint", "apps.session.renew"]);

/**
 * Answering a failed message card: no app's connection may press a no-answer card, this installation's included. Only
 * the owner's own paired chat page may press it (`gateway/answer-failed/press.ts`).
 */
export const APP_ANSWER_FAILED_METHOD = "chat.answerFailed";

/**
 * Recording one-time whole-site app confirmation: no app's connection may confirm itself or another app, this
 * installation's included. Only the operator's own paired device confirms (`apps/site-wide-rpc.ts`).
 */
export const APP_SITE_WIDE_CONFIRM_METHOD = "apps.siteWide.confirm";

/**
 * Configurable page writes: no app's connection may create, update, delete, or reset pages, this installation's
 * included. `apps.session.mint` grants whole-site reach from stored `scope: "site"` items in `apps.pages`, so
 * letting an app call `apps.pages.create` or `apps.pages.update` would let an app make itself whole-site.
 */
export const APP_PAGE_WRITE_METHODS: ReadonlySet<string> = new Set([
  "apps.pages.create",
  "apps.pages.update",
  "apps.pages.delete",
  "apps.pages.reset",
]);

/**
 * The app rail's two methods: no app's connection calls either, this installation's included. The rail is the person's
 * way around Arc, and a change to it also pins projects and sets pages on the menu.
 */
export const APP_RAIL_METHODS: ReadonlySet<string> = new Set(["apps.rail.get", "apps.rail.update"]);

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
  if (
    APP_SESSION_METHODS.has(method) ||
    method === APP_SITE_WIDE_CONFIRM_METHOD ||
    method === APP_ANSWER_FAILED_METHOD ||
    APP_PAGE_WRITE_METHODS.has(method) ||
    APP_RAIL_METHODS.has(method)
  ) {
    return refused(method);
  }
  // This installation's apps are the operator, like the UI (Frank, 24 Nov 2026, 23:00-23:03): nothing else here
  // refuses them, and the ordinary scope checks hold them to the scopes their minting device gave them
  // (`appScopesAtMint`).
  if (appIsThisInstallations(app)) {
    return null;
  }
  const consentGroup = !appHoldsFullAccess(app) && (isApprovalMethod(method) || isPairingMethod(method));
  if (
    !isGatewayMethodClassified(method) ||
    !isProjectScopedMethod(method) ||
    consentGroup ||
    APP_ANSWER_METHODS.has(method) ||
    APP_OPERATOR_PROJECT_METHODS.has(method) ||
    APP_REFUSED_METHODS.has(method) ||
    APP_REFUSED_PREFIXES.some((prefix) => method.startsWith(prefix))
  ) {
    return refused(method);
  }
  return null;
}

function refused(method: string): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, `method not permitted for an app: ${method}`, {
    details: { code: APP_METHOD_REFUSED_CODE },
  });
}
