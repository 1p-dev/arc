/**
 * What an Arc app's connection may not call, whatever its scopes say. An app reaches the whole gateway as the person
 * (decision 1 of 21 Nov 2026: no method allow-list), so this is a short list of what only the person's own hand does:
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
 * - The paired computer and its browser: `node.invoke` runs a command on a node (Sidekick's exec, screen, camera,
 *   files), `browser.request` drives a node's browser, and `node.pending.enqueue` wakes a node and asks it for its
 *   status or location. Only the operator, the installation's own agents and the jobs they wrote reach these, and an
 *   app is none of them (Frank's inside rule, 24 Nov 2026). The agent's own path goes through the `nodes` and
 *   `browser` tools, which judge the turn.
 * - The Trash's writes: `trash.move`, `trash.restore`, `trash.purge` and `trash.cleanupAbsent` move, bring back and
 *   remove any chat, a running harness's included, which ends its turn. They are the operator's own, from the Trash
 *   page or a chat's Delete; an agent's path is the `trash` tool, which judges the turn. The Trash's reads stay open.
 * - Any method nobody has classified: those default to the write scope (`method-scopes.ts`), so every plugin
 *   method would reach an app unreviewed (`voicecall.initiate` spends money). An app is deny-by-default for them.
 */

import { isApprovalMethod, isGatewayMethodClassified, isPairingMethod } from "../../gateway/method-scopes.js";
import { ErrorCodes, errorShape } from "../../gateway/protocol/schema/error-codes.js";
import type { ErrorShape } from "../../gateway/protocol/schema/types.js";
import type { AppConnectionMark, AppCredentialStore } from "../app-credential.js";
import { appHoldsFullAccess } from "./access.js";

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
  "node.invoke",
  "node.pending.enqueue",
  "browser.request",
  "trash.move",
  "trash.restore",
  "trash.purge",
  "trash.cleanupAbsent",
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
