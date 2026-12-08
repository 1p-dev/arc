/**
 * Who may start or discard an agent backup export (`backup_export`, `backup_export_discard`):
 * the call-time gate beside `ownerOnly: true` (Mai's 7 Dec 16:14 ruling, D-1207:
 * "runs only on the user's own ask in that Arc's chat; an old Arc acting on another
 * Arc's request stays out").
 *
 * Mirrors `trash-turn-gate.ts` (`agents/tools/sessions/trash-turn-gate.ts`) and adds
 * `turnAct: true` so `resolveOperatorDeviceDenial` reads only the live turn's origin
 * (never a stale session record) plus an explicit `senderIsOwner` and harness-agent
 * check so hosted-chat, remote, passed-on, channel-stranger, sandboxed and harness
 * turns are all refused, failing closed when any fact is absent.
 */

import { agentHasLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "../../agents/tools/policy/operator-devices.js";
import { resolveVaultHarnessId, type VaultToolContext } from "../../vault/access.js";

/** Server-side turn facts passed to the export tools from `core-tools-install.ts`. */
export type ExportTurnContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  senderIsOwner?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
  vault?: VaultToolContext;
};

export type ExportTurnRefusal = {
  code: "caller_identity_required" | "sandboxed_agent" | "harness_refused" | "operator_only";
  message: string;
};

export type ExportTurnGateDeps = {
  hasLocalPrincipal?: (agentId: string) => boolean;
  resolveHarnessId?: (config: VaultToolContext["config"], agentId: string) => string | undefined;
  resolveDeviceDenial?: (turn: OperatorDeviceTurn) => ReturnType<typeof resolveOperatorDeviceDenial>;
};

/**
 * Why this call may not start or discard a backup export, or null when it may.
 * Fails closed on a missing caller, non-owner sender, harness agent, missing turn
 * or any outside/hosted/passed-on/shared turn.
 */
export function exportTurnRefusal(ctx: ExportTurnContext, deps: ExportTurnGateDeps = {}): ExportTurnRefusal | null {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  if (!agentId) {
    return {
      code: "caller_identity_required",
      message: "A caller agent identity is required to run a backup export.",
    };
  }
  const hasLocalPrincipal = deps.hasLocalPrincipal ?? agentHasLocalResourcePrincipal;
  if (!hasLocalPrincipal(agentId)) {
    return {
      code: "sandboxed_agent",
      message: "A sandboxed or remote agent cannot start or discard a backup export.",
    };
  }
  const resolveHarness = deps.resolveHarnessId ?? resolveVaultHarnessId;
  if (resolveHarness(ctx.vault?.config, agentId)) {
    return {
      code: "harness_refused",
      message: "A coding harness session cannot start or discard a backup export.",
    };
  }
  if (ctx.senderIsOwner !== true) {
    return {
      code: "operator_only",
      message: "Only the operator in their own chat on this Arc may start or discard a backup export.",
    };
  }
  const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey.trim() : undefined;
  const baseTurn: OperatorDeviceTurn = ctx.operatorDeviceTurn
    ? {
        ...ctx.operatorDeviceTurn,
        sessionKey: ctx.operatorDeviceTurn.sessionKey ?? sessionKey,
        agentId: ctx.operatorDeviceTurn.agentId ?? agentId,
        turnAct: true,
      }
    : { sessionKey, agentId, turnAct: true };

  if (!baseTurn.sessionKey?.trim() && !baseTurn.runId?.trim() && !baseTurn.origin) {
    return {
      code: "operator_only",
      message: "A backup export must run from an operator chat turn; this call names none.",
    };
  }
  const resolveDenial = deps.resolveDeviceDenial ?? resolveOperatorDeviceDenial;
  const denial = resolveDenial(baseTurn);
  if (denial) {
    return {
      code: "operator_only",
      message: `Backup export is operator-only on this Arc, and ${describeOperatorDeviceDenial(denial)}.`,
    };
  }
  return null;
}
