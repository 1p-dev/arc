import { getProject, getSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { createVaultHarnessContext, isVaultAgentSurfaceAllowed, resolveVaultHarnessId } from "../../vault/access.js";
import { assignHarnessKeyEnvNames, parseHarnessKeyRefs, type HarnessKeyRef } from "../../vault/harness-key-refs.js";
import { getVaultService } from "../../vault/runtime.js";
import { VaultAccessDeniedError } from "../../vault/service.js";

/**
 * The `keys` of a `teammate` start with `harness`: the Vault items the harness
 * reads as files, checked before anything is started.
 *
 * The starter names items and holds no value and no grant for them. The check
 * is the harness's: each item must be granted to this harness, in the project
 * it will work in, as a file (`oc_vault` `access_request`, `access: "file"`).
 * An item that is not says so in the words that ask for it, and nothing starts.
 * The harness is checked again at every turn, so a grant revoked later stops
 * the file with the next turn.
 */

export type HarnessStartKeys = (params: {
  keys: unknown;
  harness: string;
  starterKey: string;
  config: Parameters<typeof resolveVaultHarnessId>[0];
}) => Promise<{ ok: true; keys: HarnessKeyRef[] } | { ok: false; error: string }>;

const refuse = (error: string) => ({ ok: false as const, error: `${error} Nothing was started.` });

export const resolveHarnessStartKeys: HarnessStartKeys = async ({ keys, harness, starterKey, config }) => {
  const parsed = parseHarnessKeyRefs(keys);
  if (!parsed.ok) {
    return refuse(parsed.error);
  }
  if (parsed.itemIds.length === 0) {
    return { ok: true, keys: [] };
  }
  if (!isVaultAgentSurfaceAllowed({ agentId: resolveAgentIdFromSessionKey(starterKey) })) {
    return refuse("keys are for a full local agent to hand on: this session has no Vault surface.");
  }
  const harnessId = resolveVaultHarnessId(config, harness);
  if (!harnessId) {
    return refuse(`The ${harness} harness cannot be given keys: it is not one the operator allows.`);
  }
  const projectId = getSessionProjectId(starterKey);
  const context = createVaultHarnessContext({
    harnessId,
    sessionKey: starterKey,
    projectId,
    consumer: "harness-key-file",
    purpose: "check the keys a harness is started with",
  });
  const service = await getVaultService();
  const granted: Array<{ itemId: string; title: string }> = [];
  const missing: string[] = [];
  for (const itemId of parsed.itemIds) {
    const answer = await service.checkItemAccess(context, { itemId, mode: "use" }).catch((error: unknown) => {
      if (error instanceof VaultAccessDeniedError) {
        return undefined;
      }
      throw error;
    });
    if (answer?.allowed) {
      granted.push({ itemId, title: answer.item.title });
    } else {
      missing.push(itemId);
    }
  }
  if (missing.length > 0) {
    const project = getProject(projectId)?.name ?? projectId;
    return refuse(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not granted to the ${harnessId} harness in project ${project}, or does not exist. ` +
        `The operator grants it with a request you make: oc_vault action=access_request, ref the item's ref, access file, principalType harness, principalId ${harnessId}. Start the harness once it is approved.`,
    );
  }
  return { ok: true, keys: assignHarnessKeyEnvNames(granted) };
};
