/**
 * What an Arc app's connection may not call, whatever its scopes say, asked before the role and scope checks in
 * `authorizeGatewayMethod` (`server-methods.ts`). An app reaches the whole gateway as the person (decision 1 of
 * 21 Nov 2026: no method allow-list), so this is a short list of what only the person's own hand does:
 *
 * - The credential must still be live on every call, as a local runtime capability is: a revoked, expired or
 *   removed app's socket answers nothing even before it is closed.
 * - The approvals and pairing groups: answering an exec approval, pairing a device or a peer, revoking a token.
 *   Decision 5 makes these a separate app permission, off by default (layer 3); until then no app reaches them.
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
 *
 * The rest of the fence is in the predicates the handlers already ask (`isOperatorCaller`, `isAgentConfigWriter`,
 * `isOperatorChatConnection`, `personDrivenConnection`, the session owner resolver), each of which answers for an app
 * client, and in the scopes an app credential carries (read and write: no admin, so `permission.request.*`,
 * `exec.approvals.*`, `apikeys.*`, `secrets.resolve` and `config.*` are refused by scope).
 */

import { getAppCredentialStore, type AppConnectionMark, type AppCredentialStore } from "../apps/app-credential.js";
import { isApprovalMethod, isGatewayMethodClassified, isPairingMethod } from "./method-scopes.js";
import { ErrorCodes, errorShape, type ErrorShape } from "./protocol/index.js";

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

export function appClientMethodRefusal(
  method: string,
  app: AppConnectionMark,
  sessions: AppCredentialStore = getAppCredentialStore(),
): ErrorShape | null {
  if (!sessions.isLive(app.credential)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, "this app's session has ended; the page opens it again", {
      details: { code: APP_SESSION_ENDED_CODE },
    });
  }
  if (
    !isGatewayMethodClassified(method) ||
    isApprovalMethod(method) ||
    isPairingMethod(method) ||
    APP_REFUSED_METHODS.has(method) ||
    APP_REFUSED_PREFIXES.some((prefix) => method.startsWith(prefix))
  ) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `method not permitted for an app: ${method}`, {
      details: { code: APP_METHOD_REFUSED_CODE },
    });
  }
  return null;
}
