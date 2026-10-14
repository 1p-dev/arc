/**
 * The copy of an approval request that may leave the gateway (#687).
 *
 * Deliberately NOT in `exec-approval-command-display.ts`: that module is
 * re-exported wholesale by the `player-one/plugin-sdk/infra-runtime` seam, and this
 * is the gateway's own rule about what it publishes, not something a plugin
 * calls. Keeping it here leaves the seam surface and its budget alone.
 */

import { renderExecApprovalCommandText, sanitizeExecApprovalDisplayText } from "./exec-approval-command-display.js";
import type { ExecApprovalRequestPayload } from "./exec-approvals.js";
import { redactCommandText } from "./redact-command-text.js";

/**
 * One argv token, rendered. No hash: the hash names a whole command line, and
 * one per token would be noise on a field nothing displays.
 */
function renderExecApprovalCommandToken(token: string): string {
  return sanitizeExecApprovalDisplayText(redactCommandText(token).text);
}

/**
 * The copy of an approval request that may leave the gateway (#687).
 *
 * `request.command` is rendered where the record is created, and #682 made
 * every renderer read that field -- but the record also carries the material
 * the gateway needs to EXECUTE the approved command later, and on the node-host
 * path that material is the command itself:
 *
 *  - `systemRunPlan.commandText`, the formatted argv the node's prepare step
 *    returned. Named by the issue.
 *  - `systemRunPlan.commandPreview`, the shell payload -- the operator's own
 *    command line, verbatim -- which the Discord and Telegram cards render
 *    directly, because `request.commandPreview` is deliberately absent for
 *    host=node and `resolveExecApprovalCommandDisplay` falls through to it.
 *  - `systemRunPlan.argv` and `systemRunBinding.argv`, where a `sh -lc` wrapper
 *    keeps the whole command in one element. `commandArgv` is already withheld
 *    for host=node for exactly this reason; these two were missed.
 *
 * So this is not "redact commandText": it is one rendered copy for everything
 * that publishes -- the `exec.approval.requested` and `.resolved` broadcasts,
 * `exec.approval.list`, and the channel forwarder, whose per-channel payload
 * builders are handed the request object whole.
 *
 * The stored record is untouched, and must be: `node-invoke-system-run-
 * approval.ts` reads `snapshot.request.systemRunPlan` back and writes its
 * `commandText` into the node.invoke params as `rawCommand`, where the node
 * rejects anything that does not match the argv it was given
 * (`validateSystemRunCommandConsistency`). Redacting in place would refuse
 * every approved node run.
 */
export function renderExecApprovalRequestForClients(request: ExecApprovalRequestPayload): ExecApprovalRequestPayload {
  const plan = request.systemRunPlan;
  const binding = request.systemRunBinding;
  return {
    ...request,
    // Already rendered at record creation; rendering again would nest a second
    // hash inside the first.
    ...(request.commandArgv ? { commandArgv: request.commandArgv.map(renderExecApprovalCommandToken) } : {}),
    ...(plan
      ? {
          systemRunPlan: {
            ...plan,
            argv: plan.argv.map(renderExecApprovalCommandToken),
            commandText: renderExecApprovalCommandText(plan.commandText),
            commandPreview: plan.commandPreview
              ? renderExecApprovalCommandText(plan.commandPreview)
              : plan.commandPreview,
          },
        }
      : {}),
    ...(binding ? { systemRunBinding: { ...binding, argv: binding.argv.map(renderExecApprovalCommandToken) } } : {}),
  };
}
