/**
 * WHO MAY ACT ON A CODING HARNESS'S SESSION WITH /acp. One rule for every action that names a session (cancel, steer,
 * close, status, set-mode, set, cwd, permissions, timeout, model, reset-options), in two halves at the two places every
 * such action passes through:
 *
 * - `acpSessionActionScopeBlock`, asked by `commands-acp.ts` before any action runs: operator.admin on every channel,
 *   with client scopes counted only on the internal channel (`command-gates.ts`, `requireGatewayClientScope`). A
 *   contact `commands.allowFrom` lets send commands, and the operator on a messaging channel, are refused: a harness
 *   runs on the host with full access to its folder, and these actions change its permissions, approval policy,
 *   folder and model, or bring its runtime up (`manager.core.ts`, `ensureRuntimeHandle`, which runs none of
 *   `start.ts`'s guards) (Frank, 23 Nov 2026, for steer; T-591419145405 for the rest).
 * - `acpSessionTargetRefusal`, asked by `targets.ts` for every session an action resolves: the check a message to a
 *   harness meets at the send (`agents/harness-permissions/drive.ts`, `harnessTargetRefusal`), on the sending turn's
 *   origin, read as `dispatch-acp.ts` reads a message's. A session that is no harness is left to the other checks.
 */

import { harnessTargetRefusal } from "../../../agents/harness-permissions/index.js";
import { readTurnOrigin } from "../../../agents/turn-origin.js";
import { requireGatewayClientScope } from "../command-gates.js";
import type { CommandHandlerResult, HandleCommandsParams } from "../commands-types.js";
import type { AcpAction } from "./shared.js";

/** The actions that act on a session, and so on a harness when the session is one. */
export const ACP_SESSION_ACTIONS: ReadonlySet<AcpAction> = new Set<AcpAction>([
  "cancel",
  "steer",
  "close",
  "status",
  "set-mode",
  "set",
  "cwd",
  "permissions",
  "timeout",
  "model",
  "reset-options",
]);

/** How to fix a refusal, said first in it so a sender on any other channel knows where to go. */
const ACP_SESSION_FIX =
  "/acp session commands work from the dashboard: open it, sign in as the operator and send the command there.";

/** The refusal for a sender without operator.admin, or null when the action may go on to resolve its session. */
export function acpSessionActionScopeBlock(
  params: HandleCommandsParams,
  action: AcpAction,
): CommandHandlerResult | null {
  return requireGatewayClientScope(params, {
    label: `/acp ${action}`,
    allowedScopes: ["operator.admin"],
    missingText: `${ACP_SESSION_FIX} /acp ${action} acts on a coding harness, so it requires operator.admin, which no messaging channel carries.`,
  });
}

/** Why the turn that sent this command may not act on the session it names, or undefined when it may. */
export async function acpSessionTargetRefusal(
  params: HandleCommandsParams,
  targetSessionKey: string,
): Promise<string | undefined> {
  const origin = readTurnOrigin({
    sessionKey: params.sessionKey,
    inputProvenance: params.ctx.InputProvenance,
    senderIsOwner: params.command.senderIsOwner,
    ownerAuthoritySource: params.command.ownerAuthoritySource,
    messageChannel: params.ctx.OriginatingChannel ?? params.ctx.Surface ?? params.ctx.Provider,
  });
  return await harnessTargetRefusal({
    cfg: params.cfg,
    targetSessionKey,
    // Whether the sending session is sandboxed is read inside, from its key.
    sender: { sessionKey: params.sessionKey, sandboxed: false, origin },
  });
}
