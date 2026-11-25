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
 * The harness is checked again at every turn, and while its session sits
 * idle, so a grant revoked later removes the file.
 */

export type HarnessStartKeys = (params: {
  keys: unknown;
  harness: string;
  starterKey: string;
  config: Parameters<typeof resolveVaultHarnessId>[0];
  /** The project the harness chat is filed under, when the start names one other than the starter's. */
  projectId?: string;
}) => Promise<{ ok: true; keys: HarnessKeyRef[] } | { ok: false; error: string }>;

const refuse = (error: string) => ({ ok: false as const, error: `${error} Nothing was started.` });

export const resolveHarnessStartKeys: HarnessStartKeys = async ({
  keys,
  harness,
  starterKey,
  config,
  projectId: named,
}) => {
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
  // The project the harness will work in: the named one, else the starter's.
  const projectId = named ?? getSessionProjectId(starterKey);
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
      // The Vault's own id for the item, which a redirect from an older id may differ from.
      granted.push({ itemId: answer.item.id, title: answer.item.title });
    } else {
      missing.push(itemId);
    }
  }
  if (missing.length > 0) {
    const project = getProject(projectId)?.name ?? projectId;
    return refuse(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not granted to the ${harnessId} harness in project ${project}, or does not exist. ` +
        `The operator grants it on a request: oc_vault action=access_request, ref the item's ref, access file, principalType harness, principalId ${harnessId} ` +
        "(if that is refused because you may not share the item, ask Main to make the request). Start the harness once it is approved.",
    );
  }
  return { ok: true, keys: assignHarnessKeyEnvNames(granted) };
};

/**
 * The durable audit row of each key a harness was started with: which harness,
 * which agent started it, and the folder it works in, the one place that folder
 * is recorded. Written once the harness has started, so a start that failed leaves
 * none.
 */
export type HarnessKeyStartRecord = (params: {
  keys: readonly HarnessKeyRef[];
  harness: string;
  cwd: string;
  starterKey: string;
  /** The project the harness chat is filed under, when the start names one other than the starter's. */
  projectId?: string;
}) => Promise<void>;

export const recordHarnessKeyStart: HarnessKeyStartRecord = async ({ keys, harness, cwd, starterKey, projectId }) => {
  const harnessId = resolveVaultHarnessId(undefined, harness);
  if (!harnessId) {
    return;
  }
  const context = createVaultHarnessContext({
    harnessId,
    sessionKey: starterKey,
    projectId: projectId ?? getSessionProjectId(starterKey),
    consumer: "harness-key-file",
    purpose: "record the keys a harness is started with",
  });
  const service = await getVaultService();
  const startedBy = resolveAgentIdFromSessionKey(starterKey);
  for (const { itemId } of keys) {
    service.recordHarnessKeyFile(context, { itemId, folder: cwd, startedBy });
  }
};
