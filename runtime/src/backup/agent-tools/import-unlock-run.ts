// Unlocking an agent's encrypted import with the code the user gave: typed in
// chat, or better, as a Vault item the agent names (decision D-1207: "give the
// unlock code if needed"; plan arc-arc plans/agent-backup-move/03-unlock.md).
//
// The page's own unlock does the work (`unlockImport`: the same wrong-code
// limit, header check, 24-hour hold and forget on discard), so there is one
// unlock path. A Vault item is resolved here, in the gateway, as the calling
// agent: it needs `use` on the item, as for any reference it runs. The value
// goes to the unlock and nowhere else: never into the answer, a log or the
// import's audit, which records only where the code came from.

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createVaultAgentContext, resolveVaultHarnessId, type VaultToolContext } from "../../vault/access.js";
import { getVaultService } from "../../vault/runtime.js";
import type { UnlockRefusalCode } from "../full-contracts.js";
import { unlockImport, UNLOCK_REFUSAL_MESSAGES, type UnlockSource } from "../import-unlock.js";
import { getImport } from "../registry.js";
import { patchRestoreState } from "../restore-state.js";
import { VAULT_COMMAND_REF, type AgentUnlockInput } from "./import-unlock-input.js";

const log = createSubsystemLogger("backup");

export type AgentUnlockRefusal =
  | UnlockRefusalCode
  | "not_found"
  | "unlock_invalid"
  | "vault_ref_invalid"
  | "vault_ref_refused"
  | "unlock_failed";

export type AgentUnlockOutcome =
  | { ok: true; source: UnlockSource["kind"] }
  | { ok: false; refusal: AgentUnlockRefusal; message: string };

export type AgentUnlockDeps = {
  /** The Vault value for the calling agent, or a throw when it may not have it. */
  resolveVaultItem?: (vault: VaultToolContext, itemId: string) => Promise<Buffer>;
};

/**
 * The caller as the Vault must see it. A harness agent (a coding harness,
 * whichever door its call came through) is the harness, as itself, holding
 * only grants made to it: never an agent principal, which project and
 * trusted-agent shares would reach (vault/access.ts, harnessSessionVaultTool).
 */
export function vaultCallerFor(vault: VaultToolContext, harnessOf?: (agentId: string) => string): VaultToolContext {
  const agentId = typeof vault.agentId === "string" ? vault.agentId.trim() : "";
  // Whether the agent is a harness agent at all, allowed or not: a harness the
  // operator does not allow is still the harness, and createVaultAgentContext
  // then refuses it, rather than letting it fall back to an agent principal.
  const recipientId = agentId ? resolveVaultHarnessId(undefined, agentId, harnessOf) : undefined;
  return recipientId ? { ...vault, harness: { recipientId } } : vault;
}

async function resolveVaultItem(vault: VaultToolContext, itemId: string): Promise<Buffer> {
  const context = createVaultAgentContext(vaultCallerFor(vault), {
    consumer: "backup-unlock",
    purpose: "unlock an encrypted backup import",
  });
  return await (await getVaultService()).resolveForBackupUnlock(context, itemId);
}

/** Unlocks one import with what the agent was given. The value never leaves this function but into `unlockImport`. */
export async function unlockForAgent(
  params: { importId: string; unlock: AgentUnlockInput; vault: VaultToolContext; actor: string },
  deps: AgentUnlockDeps = {},
): Promise<AgentUnlockOutcome> {
  const { importId, unlock, actor } = params;
  if (!getImport(importId)) {
    return { ok: false, refusal: "not_found", message: `No import ${importId}.` };
  }
  let passphrase: string;
  let source: UnlockSource;
  if ("vaultRef" in unlock) {
    const itemId = VAULT_COMMAND_REF.exec(unlock.vaultRef)?.[1];
    if (!itemId) {
      return { ok: false, refusal: "vault_ref_invalid", message: "vaultRef must be vault:{id}." };
    }
    let material: Buffer;
    try {
      material = await (deps.resolveVaultItem ?? resolveVaultItem)(params.vault, itemId);
    } catch {
      // The Vault's own refusal is audited there; the agent learns only that
      // this item is not one it may use (missing, or not granted to it).
      log.warn(`evt=backup_unlock_vault_refused import=${importId} item=${itemId}`);
      return {
        ok: false,
        refusal: "vault_ref_refused",
        message: `Vault item ${itemId} is not one this agent may use: it does not exist, or this agent holds no use grant on it.`,
      };
    }
    passphrase = material.toString("utf8");
    material.fill(0);
    source = { kind: "vault", itemId };
  } else {
    passphrase = unlock.code;
    source = { kind: "typed" };
  }
  try {
    const outcome = await unlockImport({ importId, passphrase, actor, source, ownHeaderOnly: true });
    if (outcome.ok) {
      // Record the exact Vault item id only after it genuinely unlocked this
      // import's own parts, so the fresh check can exempt this one item and no other.
      patchRestoreState(importId, { unlockVaultItemId: source.kind === "vault" ? source.itemId : null });
      return { ok: true, source: source.kind };
    }
    return { ok: false, refusal: outcome.refusal, message: UNLOCK_REFUSAL_MESSAGES[outcome.refusal] };
  } catch {
    return { ok: false, refusal: "unlock_failed", message: "The unlock code could not be checked." };
  }
}
