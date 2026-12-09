// Pulling a backup from another Arc by move code (typed or Vault ref) for an
// agent (decision D-1207; plan arc-arc plans/agent-backup-move/06-pull-and-stage.md).
//
// Security invariants:
// - The tool layer (`import-tools.ts`) enforces `ownerOnly: true` plus the
//   inside-turn operator gate (`pullTurnRefusal`), refusing hosted/remote,
//   passed-on, sandboxed, and coding-harness turns before reaching here.
// - A Vault move code is resolved in process via `VaultService.resolveForBackupMoveCode`
//   as the calling agent (never an operator context), audited as `"backup_move_code"`.
//   The Buffer is zeroed immediately in `finally`.
// - Neither the move code, the unlock code, nor any resolved Vault material is
//   ever echoed in tool results, errors, logs, or audit rows.
// - Any refusal before the pull import exists (invalid_code, own_code,
//   unreachable, already_claimed, vault_ref_refused) leaves no import row and
//   no staging directory behind.
// - Once the import exists in `awaitingConfirmation`, any hard preflight
//   blocker or confirm failure cleans up immediately through `discardImport`.
// - On `passphrase_required` (no `unlock` given) or a recoverable unlock
//   refusal (wrong_passphrase, vault_ref_refused, too_many_attempts, no_part)
//   when no hard blockers exist, the import stays in `awaitingConfirmation`
//   (zero parts fetched) so the spent single-claim move code is not wasted;
//   `import_unlock` then unlocks and confirms it, or `import_cancel` discards it.

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createVaultAgentContext, type VaultToolContext } from "../../vault/access.js";
import { getVaultService } from "../../vault/runtime.js";
import {
  MOVE_CODE_MAX_LENGTH,
  type ManifestSummaryV7,
  type MoveRefusalDetail,
  type PreviewBlocker,
  type PullState,
} from "../full-contracts.js";
import { discardImport } from "../import-discard.js";
import { backupMove } from "../move/consumer.js";
import { getPull } from "../move/store.js";
import { MovePullError, type MovePuller } from "../move/target.js";
import { getImport } from "../registry.js";
import { patchRestoreState } from "../restore-state.js";
import { VAULT_COMMAND_REF, type AgentUnlockInput } from "./import-unlock-input.js";
import { unlockForAgent, vaultCallerFor, type AgentUnlockOutcome } from "./import-unlock-run.js";

const log = createSubsystemLogger("backup");

/** What the agent passes to `import_pull`: a pasted move code or a Vault item ref, strictly one. */
export type AgentMoveCodeInput = { code: string } | { codeRef: string };

export type MoveCodeParseError = {
  refusal: "move_code_invalid" | "vault_ref_invalid";
  message: string;
};

/**
 * Strictly parses `code` vs `codeRef` from tool params. Never echoes any input.
 */
export function parseAgentMoveCode(params: Record<string, unknown>): AgentMoveCodeInput | MoveCodeParseError {
  const hasCode = params.code !== undefined && params.code !== null;
  const hasRef = params.codeRef !== undefined && params.codeRef !== null;
  if (hasCode === hasRef) {
    return {
      refusal: "move_code_invalid",
      message: "Provide exactly one of code (a move code pasted by the user) or codeRef (vault:{id}).",
    };
  }
  if (hasRef) {
    if (typeof params.codeRef !== "string" || !VAULT_COMMAND_REF.test(params.codeRef.trim())) {
      return {
        refusal: "vault_ref_invalid",
        message: "codeRef must be a Vault item's reference, as vault:{id} (oc_vault gives it as commandRef).",
      };
    }
    return { codeRef: params.codeRef.trim() };
  }
  if (typeof params.code !== "string") {
    return {
      refusal: "move_code_invalid",
      message: "code must be a move code pasted by the user.",
    };
  }
  const trimmed = params.code.trim();
  if (trimmed.length === 0 || trimmed.length > MOVE_CODE_MAX_LENGTH) {
    return {
      refusal: "move_code_invalid",
      message: "code must be a move code pasted by the user.",
    };
  }
  return { code: trimmed };
}

export type AgentPullSuccess =
  | {
      ok: true;
      awaitingUnlock: false;
      importId: string;
      sourceHost: string;
      summary: ManifestSummaryV7;
      encrypted: boolean;
      pullState: PullState;
      codeSource: "vault" | "typed";
      unlock?: AgentUnlockOutcome;
    }
  | {
      ok: true;
      awaitingUnlock: true;
      importId: string;
      sourceHost: string;
      summary: ManifestSummaryV7;
      encrypted: true;
      codeSource: "vault" | "typed";
      unlock?: AgentUnlockOutcome;
    };

export type AgentPullFailure = {
  ok: false;
  kind: "policy" | "unsupported";
  code: string;
  message: string;
  remedy: string;
  detail?: MoveRefusalDetail | null;
  blockers?: PreviewBlocker[];
  discarded?: boolean;
};

export type AgentPullResult = AgentPullSuccess | AgentPullFailure;

export type AgentPullDeps = {
  resolveMoveCode?: (vault: VaultToolContext, itemId: string) => Promise<Buffer>;
  puller?: Pick<MovePuller, "startForActor" | "preflight" | "confirm" | "status">;
  getPullRecord?: typeof getPull;
  unlockAgent?: typeof unlockForAgent;
  discard?: typeof discardImport;
};

async function defaultResolveMoveCode(vault: VaultToolContext, itemId: string): Promise<Buffer> {
  const context = createVaultAgentContext(vaultCallerFor(vault), {
    consumer: "backup-move-code",
    purpose: "pull a backup by move code",
  });
  return await (await getVaultService()).resolveForBackupMoveCode(context, itemId);
}

const NEW_MOVE_CODE_STEP =
  "ask the user for a new move code from the old Arc (run backup_export with for: 'move' there), then call import_pull again.";

/** Tool-only remedy for a pull refusal (never names a page). */
export function pullRemedy(code: string, options?: { discarded?: boolean }): string {
  const discarded = options?.discarded === true;
  switch (code) {
    case "move_code_invalid":
    case "vault_ref_invalid":
      return 'Provide exactly one of code (the pasted move code) or codeRef ("vault:{id}"), and call import_pull again.';
    case "vault_ref_refused":
      return "Ask the user to grant this agent use of the Vault item, or paste the move code, then call import_pull again.";
    case "invalid_code":
      return "Ask the user to check the move code or generate a new one on the old Arc, then call import_pull again.";
    case "expired":
    case "revoked":
    case "already_claimed":
      return "Ask the user for a new move code from the old Arc (run backup_export with for: 'move' there), then call import_pull again.";
    case "own_code":
      return "That move code belongs to this Arc: run import_pull on the destination Arc instead.";
    case "unreachable":
      return discarded
        ? `Check that the old Arc is running and reachable at its public address, ${NEW_MOVE_CODE_STEP}`
        : "Check that the old Arc is running and reachable at its public address, then call import_pull again.";
    case "part_too_large":
      return "A part is larger than move transfer allows: export the backup with for: 'file' on the old Arc and stage it with import_archive.";
    case "too_new":
      return `Update this Arc to at least the old Arc's version, ${NEW_MOVE_CODE_STEP}`;
    case "wont_fit":
      return `Free disk space on this Arc or export a smaller selection on the old Arc, ${NEW_MOVE_CODE_STEP}`;
    case "check_failed":
      return `Resolve the reported preflight issue on this Arc, ${NEW_MOVE_CODE_STEP}`;
    case "not_fresh":
      return "This archive holds only instance settings with nothing to merge into an Arc in use; restore it on a fresh Arc instead.";
    case "passphrase_required":
      return "Ask the user for the backup's unlock code (best saved as a Vault item) and call import_unlock with this importId. If you give up and call import_cancel, the old Arc will need a new move code because this code's claim stays spent there.";
    default:
      return discarded
        ? `Resolve the reported issue (check backup_status), ${NEW_MOVE_CODE_STEP}`
        : "Check backup_status and resolve the reported issue before trying again.";
  }
}

function hardBlockerMessage(code: PreviewBlocker["code"]): string {
  switch (code) {
    case "too_new":
      return "This backup is from a newer version of Arc. Update this instance first.";
    case "wont_fit":
      return "This instance does not have enough free disk space to stage and restore this backup.";
    case "not_fresh":
      return "This archive contains only instance settings and nothing to merge, so it requires a fresh Arc.";
    case "check_failed":
      return "Arc could not verify that this instance can accept this backup. Try again in a moment.";
    default:
      return `This backup cannot be pulled here (${code}).`;
  }
}

/**
 * Resolves a move code (typed or Vault ref), claims it on the old Arc, checks
 * merge-aware preflight, unlocks if encrypted and given `unlock`, and confirms
 * the pull so parts stage into this Arc. Cleans up through `discardImport` on
 * any hard refusal or error after the import record exists.
 */
export async function runAgentPull(
  params: {
    codeInput: AgentMoveCodeInput;
    unlock?: AgentUnlockInput;
    actor: string;
    sessionKey?: string;
    vault: VaultToolContext;
  },
  deps: AgentPullDeps = {},
): Promise<AgentPullResult> {
  let moveCode: string;
  let codeSource: "vault" | "typed";
  let moveCodeVaultItemId: string | null = null;
  if ("codeRef" in params.codeInput) {
    const itemId = VAULT_COMMAND_REF.exec(params.codeInput.codeRef)?.[1];
    if (!itemId) {
      return {
        ok: false,
        kind: "unsupported",
        code: "vault_ref_invalid",
        message: "codeRef must be vault:{id}.",
        remedy: pullRemedy("vault_ref_invalid"),
      };
    }
    let material: Buffer | null = null;
    try {
      material = await (deps.resolveMoveCode ?? defaultResolveMoveCode)(params.vault, itemId);
      moveCode = material.toString("utf8").trim();
    } catch {
      log.warn(`evt=backup_pull_vault_refused item=${itemId}`);
      return {
        ok: false,
        kind: "policy",
        code: "vault_ref_refused",
        message: `Vault item ${itemId} is not one this agent may use: it does not exist, or this agent holds no use grant on it.`,
        remedy: pullRemedy("vault_ref_refused"),
      };
    } finally {
      material?.fill(0);
    }
    codeSource = "vault";
    moveCodeVaultItemId = itemId;
  } else {
    moveCode = params.codeInput.code;
    codeSource = "typed";
  }

  const puller = deps.puller ?? backupMove().puller;
  const getPullRecord = deps.getPullRecord ?? getPull;
  const unlockAgent = deps.unlockAgent ?? unlockForAgent;
  const discard = deps.discard ?? discardImport;

  let started: Awaited<ReturnType<MovePuller["startForActor"]>>;
  try {
    started = await puller.startForActor({
      code: moveCode,
      actor: params.actor,
      ...(params.sessionKey ? { startedBySessionKey: params.sessionKey } : {}),
    });
  } catch (error) {
    if (error instanceof MovePullError) {
      return {
        ok: false,
        kind: "unsupported",
        code: error.code,
        message: error.message,
        detail: error.detail,
        remedy: pullRemedy(error.code),
      };
    }
    return {
      ok: false,
      kind: "unsupported",
      code: "pull_failed",
      message: "The backup pull could not be started.",
      remedy: pullRemedy("pull_failed"),
    };
  }

  const { importId } = started;
  // Record the exact move-code Vault item id server-side only after startForActor
  // created the import row, and only when the move code actually came from Vault.
  if (moveCodeVaultItemId && getImport(importId)) {
    patchRestoreState(importId, { moveCodeVaultItemId });
  }
  const cleanup = async (): Promise<void> => {
    await discard({
      importId,
      actor: params.actor,
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
    }).catch(() => undefined);
  };

  try {
    const pull = getPullRecord(importId);
    const preflight = pull ? await puller.preflight(pull, { allowMerge: true }) : { fresh: null, blockers: [] };
    const hardBlockers = preflight.blockers.filter((blocker) => blocker.code !== "passphrase_required");
    if (hardBlockers.length > 0) {
      await cleanup();
      const [first] = hardBlockers;
      return {
        ok: false,
        kind: "unsupported",
        code: first.code,
        message: hardBlockerMessage(first.code),
        blockers: hardBlockers,
        discarded: true,
        remedy: pullRemedy(first.code, { discarded: true }),
      };
    }

    let unlockOutcome: AgentUnlockOutcome | undefined;
    if (started.encrypted) {
      if (!params.unlock) {
        return {
          ok: true,
          awaitingUnlock: true,
          importId,
          sourceHost: started.sourceHost,
          summary: started.summary,
          encrypted: true,
          codeSource,
        };
      }
      unlockOutcome = await unlockAgent({
        importId,
        unlock: params.unlock,
        vault: params.vault,
        actor: params.actor,
      });
      if (!unlockOutcome.ok) {
        return {
          ok: true,
          awaitingUnlock: true,
          importId,
          sourceHost: started.sourceHost,
          summary: started.summary,
          encrypted: true,
          codeSource,
          unlock: unlockOutcome,
        };
      }
    }

    try {
      await puller.confirm(importId, { allowMerge: true });
    } catch (error) {
      if (error instanceof MovePullError && error.code === "passphrase_required" && started.encrypted) {
        return {
          ok: true,
          awaitingUnlock: true,
          importId,
          sourceHost: started.sourceHost,
          summary: started.summary,
          encrypted: true,
          codeSource,
        };
      }
      await cleanup();
      if (error instanceof MovePullError) {
        return {
          ok: false,
          kind: "unsupported",
          code: error.code,
          message: error.message,
          detail: error.detail,
          blockers: error.blockers,
          discarded: true,
          remedy: pullRemedy(error.code, { discarded: true }),
        };
      }
      return {
        ok: false,
        kind: "unsupported",
        code: "pull_failed",
        message: "The backup pull could not be confirmed and was discarded.",
        discarded: true,
        remedy: pullRemedy("pull_failed", { discarded: true }),
      };
    }

    return {
      ok: true,
      awaitingUnlock: false,
      importId,
      sourceHost: started.sourceHost,
      summary: started.summary,
      encrypted: started.encrypted,
      pullState: puller.status(importId)?.state ?? "waitingForParts",
      codeSource,
      ...(unlockOutcome ? { unlock: unlockOutcome } : {}),
    };
  } catch {
    await cleanup();
    return {
      ok: false,
      kind: "unsupported",
      code: "pull_failed",
      message: "The backup pull failed unexpectedly and was discarded.",
      discarded: true,
      remedy: pullRemedy("pull_failed", { discarded: true }),
    };
  }
}
