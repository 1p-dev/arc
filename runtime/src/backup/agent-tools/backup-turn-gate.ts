/**
 * Shared inside-turn operator gate for sensitive agent backup actions:
 * - `backup_export` / `backup_export_discard` (step 4, D-1207)
 * - `import_pull` (step 5, D-1207: spends a single-claim move code and initiates
 *   an outbound fetch to an origin carried in a pasted code)
 *
 * Mirrors `trash-turn-gate.ts` (`agents/tools/sessions/trash-turn-gate.ts`) and adds
 * `turnAct: true` so `resolveOperatorDeviceDenial` reads only the live turn's origin
 * (never a stale session record) plus explicit `senderIsOwner`, local-principal, and
 * harness-agent checks so hosted-chat, remote, passed-on, channel-stranger, sandboxed
 * and coding-harness turns are all refused, failing closed when any fact is absent.
 */

import { agentHasLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import {
  describeOperatorDeviceDenial,
  resolveOperatorDeviceDenial,
  type OperatorDeviceTurn,
} from "../../agents/tools/policy/operator-devices.js";
import { resolveVaultHarnessId, type VaultToolContext } from "../../vault/access.js";

/** Server-side turn facts passed to sensitive backup tools from `core-tools-install.ts`. */
export type BackupTurnContext = {
  agentId?: unknown;
  sessionKey?: unknown;
  senderIsOwner?: unknown;
  operatorDeviceTurn?: OperatorDeviceTurn;
  vault?: VaultToolContext;
};

export type BackupTurnRefusal = {
  code: "caller_identity_required" | "sandboxed_agent" | "harness_refused" | "operator_only";
  message: string;
};

export type BackupTurnGateDeps = {
  hasLocalPrincipal?: (agentId: string) => boolean;
  resolveHarnessId?: (config: VaultToolContext["config"], agentId: string) => string | undefined;
  resolveDeviceDenial?: (turn: OperatorDeviceTurn) => ReturnType<typeof resolveOperatorDeviceDenial>;
};

export type BackupTurnAction = {
  /** Verb phrase for refusals, e.g. "start or discard a backup export". */
  verb: string;
  /** Noun phrase for refusals, e.g. "backup export" or "backup pull". */
  noun: string;
};

/**
 * Why this call may not run the sensitive backup action, or null when it may.
 * Fails closed on a missing caller, non-owner sender, harness agent, missing turn,
 * or any outside/hosted/passed-on/shared turn.
 */
export function backupTurnRefusal(
  ctx: BackupTurnContext,
  action: BackupTurnAction,
  deps: BackupTurnGateDeps = {},
): BackupTurnRefusal | null {
  const agentId = typeof ctx.agentId === "string" ? ctx.agentId.trim() : "";
  if (!agentId) {
    return {
      code: "caller_identity_required",
      message: `A caller agent identity is required to ${action.verb}.`,
    };
  }
  const hasLocalPrincipal = deps.hasLocalPrincipal ?? agentHasLocalResourcePrincipal;
  if (!hasLocalPrincipal(agentId)) {
    return {
      code: "sandboxed_agent",
      message: `A sandboxed or remote agent cannot ${action.verb}.`,
    };
  }
  const resolveHarness = deps.resolveHarnessId ?? resolveVaultHarnessId;
  if (resolveHarness(ctx.vault?.config, agentId)) {
    return {
      code: "harness_refused",
      message: `A coding harness session cannot ${action.verb}.`,
    };
  }
  if (ctx.senderIsOwner !== true) {
    return {
      code: "operator_only",
      message: `Only the operator in their own chat on this Arc may ${action.verb}.`,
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
      message: `A ${action.noun} must run from an operator chat turn; this call names none.`,
    };
  }
  const resolveDenial = deps.resolveDeviceDenial ?? resolveOperatorDeviceDenial;
  const denial = resolveDenial(baseTurn);
  if (denial) {
    const capitalized = action.noun.slice(0, 1).toUpperCase() + action.noun.slice(1);
    return {
      code: "operator_only",
      message: `${capitalized} is operator-only on this Arc, and ${describeOperatorDeviceDenial(denial)}.`,
    };
  }
  return null;
}

const PULL_TURN_ACTION: BackupTurnAction = {
  verb: "pull a backup by move code",
  noun: "backup pull",
};

/** Call-time inside-turn gate for `import_pull`. */
export function pullTurnRefusal(ctx: BackupTurnContext, deps: BackupTurnGateDeps = {}): BackupTurnRefusal | null {
  return backupTurnRefusal(ctx, PULL_TURN_ACTION, deps);
}
