import { SIDEKICK_VAULT_SUBSTITUTE_CAP } from "../infra/sidekick-contract.js";
import { logInfo } from "../logger.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import {
  findVaultReferenceTokens,
  prepareAgentExecVaultReferenceSecrets,
  releaseAgentExecVaultUse,
  type VaultReferenceToken,
} from "../vault/agent-exec-use.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

/**
 * Vault references for a command that will run on someone's own computer.
 *
 * The gateway keeps every gate it already had -- the grant check, the use
 * binding, the audit record, the session that closes when the run settles. The
 * one thing that changes is where substitution happens: there is no `player-one-vault`
 * launcher on the computer, so the resolved values travel with the command and
 * the companion substitutes them immediately before spawn (ruling 3 of
 * `private-repo/1p/plans/sidekick/sections/05-full-access.md`).
 *
 * That is only allowed for a node that declares `vault.substitute`. A node that
 * does not is refused exactly as before, because a placeholder sent to a
 * computer that cannot resolve it runs the command with a credential-shaped
 * string that is not a credential.
 */

export const VAULT_SUBSTITUTE_CAP = SIDEKICK_VAULT_SUBSTITUTE_CAP;

export type NodeShellSecrets = {
  /** Item ids resolved, for the result text. Never values. */
  itemIds: string[];
  /** Literal reference token to value, as the `secrets` wire field. */
  substitutions: Record<string, string>;
  /** The values, for scrubbing the return path. */
  values: string[];
  /** Close the Vault use sessions this call opened. */
  release: () => Promise<void>;
  /** Drop the substitution map once it is on the wire. */
  forget: () => void;
};

/**
 * Why a command bound for a paired computer was refused before it went: it
 * asked for a way of using the Vault that runs only on this installation's own
 * machine. The sentence says what to write instead, since the agent's next
 * attempt is the fix (2026-11-18: an agent wrapped a harness in
 * `player-one-vault env` on a paired computer and the old refusal led with
 * "Connected tool use is local-only", which named nothing it had written).
 */
export function nodeVaultWrapperRefusal(usedLauncher: boolean): string {
  const instead =
    'write the reference straight into the command, or into an env value such as env: { OPENAI_API_KEY: "vault:{id}" }: the computer puts the value in just before the command starts and hides it in the output.';
  return usedLauncher
    ? `Not run: a paired computer has no player-one-vault launcher, so a command that starts with it cannot run there. Drop player-one-vault and ${instead}`
    : `Not run: vaultBinding, connectionRef and vaultImport work only on this installation's own machine, not on a paired computer. To use a secret on the computer, ${instead}`;
}

export function declaresVaultSubstitute(node: NodeListNode): boolean {
  return Array.isArray(node.caps) && node.caps.includes(VAULT_SUBSTITUTE_CAP);
}

function collectReferences(command: string, env?: Record<string, string>): VaultReferenceToken[] {
  const refs = [...findVaultReferenceTokens(command)];
  for (const value of Object.values(env ?? {})) {
    if (typeof value === "string") {
      refs.push(...findVaultReferenceTokens(value));
    }
  }
  return refs;
}

export async function prepareNodeShellSecrets(params: {
  node: NodeListNode;
  command: string;
  env?: Record<string, string>;
  agentId?: string;
  sessionKey?: string;
  workspaceRoot: string;
}): Promise<NodeShellSecrets | null> {
  const refs = collectReferences(params.command, params.env);
  if (refs.length === 0) {
    return null;
  }
  const computer = resolveShownDeviceName(params.node) ?? params.node.nodeId;
  if (!declaresVaultSubstitute(params.node)) {
    throw new PlatformRefusalError(
      `exec denied: ${computer} does not offer Vault substitution, so the reference would reach the command as literal text. ` +
        "Remote node commands need a separately trusted runtime; run the command on the gateway host with player-one-vault, or update Sidekick on that computer.",
    );
  }
  const agentId = params.agentId;
  if (!agentId) {
    throw new Error("Secure Vault command use requires an agent runtime identity.");
  }
  const itemIds = [...new Set(refs.map((ref) => ref.itemId))];
  // The identity the session is bound to. There is no isolated OS principal on
  // this path -- the computer is the runtime -- so it names the node, which is
  // what the audit record should show and what the release below must repeat.
  const runtimeIdentity = `sidekick-node:${params.node.nodeId}`;
  const prepared = await prepareAgentExecVaultReferenceSecrets({
    itemIds,
    agentId,
    sessionKey: params.sessionKey,
    workspaceRoot: params.workspaceRoot,
    runtimeIdentity,
  });

  const substitutions: Record<string, string> = {};
  for (const ref of refs) {
    const value = prepared.values.get(ref.itemId);
    if (value === undefined) {
      continue;
    }
    substitutions[ref.token] = value;
  }
  const values = [...new Set(prepared.values.values())];
  let released = false;
  return {
    itemIds,
    substitutions,
    values,
    forget: () => {
      for (const key of Object.keys(substitutions)) {
        delete substitutions[key];
      }
      prepared.values.clear();
    },
    release: async () => {
      if (released || prepared.sessionIds.length === 0) {
        return;
      }
      released = true;
      await releaseAgentExecVaultUse({
        sessionIds: prepared.sessionIds,
        agentId,
        sessionKey: params.sessionKey,
        workspaceRoot: params.workspaceRoot,
        workdir: params.workspaceRoot,
        runtimeIdentity,
      }).catch((error) => {
        logInfo(`exec: node shell Vault session cleanup failed (${String(error)})`);
      });
    },
  };
}
