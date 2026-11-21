import { getSessionProjectId } from "../projects/store.js";
import { readHarnessKeys, writeHarnessKeys } from "../sessions/harness-keys-store.js";
import { createVaultHarnessContext } from "./access.js";
import { ensureHarnessKeyFiles } from "./harness-key-files.js";
import { assignHarnessKeyEnvNames, type HarnessKeyRef, MAX_HARNESS_KEYS } from "./harness-key-refs.js";
import { getVaultService } from "./runtime.js";
import { VaultAccessDeniedError } from "./service.js";

/**
 * A key file written for a coding harness in the middle of its session: Vault
 * "use" for a harness (harness agents plan, decision 14). A harness runs its
 * commands in its own shell, not Arc's `exec`, so using a key means having it
 * as a file, as the keys it was started with already are
 * (`harness-key-files.ts`); the answer is the file's path, never the value.
 *
 * The harness is the recipient (`harness` principal), checked here for `use`
 * in its session's project, exactly as a start's keys are checked
 * (`agents/team-chat/start-harness-keys.ts`). The item joins the session's
 * keys (`harnessKeys` on its row, at most `MAX_HARNESS_KEYS`), so every later
 * turn checks it again and keeps or removes its file like the others, and the
 * file itself is written by the one writer, `ensureHarnessKeyFiles`, with its
 * order, its launcher, its audit row and its minute-by-minute check.
 */

export type HarnessKeyFileNowInput = {
  /** The harness session (`agent:claude:acp:<uuid>`). */
  sessionKey: string;
  /** The Vault recipient (`claude`, `codex`). */
  harness: string;
  /** The folder the session works in, for the audit row only. */
  workdir: string;
  itemId: string;
};

export type HarnessKeyFileNow =
  | { ok: true; key: HarnessKeyRef; path: string }
  | { ok: false; reason: "not_granted" | "too_many_keys"; message: string };

type Deps = {
  getService?: typeof getVaultService;
  readKeys?: (sessionKey: string) => HarnessKeyRef[];
  writeKeys?: typeof writeHarnessKeys;
  projectOf?: (sessionKey: string) => string;
  ensureFiles?: typeof ensureHarnessKeyFiles;
};

export async function provideHarnessKeyFileNow(
  input: HarnessKeyFileNowInput,
  deps: Deps = {},
): Promise<HarnessKeyFileNow> {
  const harness = input.harness.trim().toLowerCase();
  const context = createVaultHarnessContext({
    harnessId: harness,
    sessionKey: input.sessionKey,
    projectId: (deps.projectOf ?? getSessionProjectId)(input.sessionKey),
    consumer: "harness-key-file",
    purpose: "a key file a harness asked for in its session",
  });
  const service = await (deps.getService ?? getVaultService)();
  const access = await service
    .checkItemAccess(context, { itemId: input.itemId, mode: "use" })
    .catch((error: unknown) => {
      if (error instanceof VaultAccessDeniedError) {
        return undefined;
      }
      throw error;
    });
  if (!access?.allowed) {
    return {
      ok: false,
      reason: "not_granted",
      message:
        "That key is not granted to you as a file in this project, or it does not exist. Ask whoever started you (manager_respond) to have it granted: oc_vault access_request with access file. Nothing was written.",
    };
  }
  // The Vault's own id for the item, which a redirect from an older id may differ from.
  const itemId = access.item.id;
  const keys = (deps.readKeys ?? readHarnessKeys)(input.sessionKey);
  let key = keys.find((entry) => entry.itemId === itemId);
  if (!key) {
    if (keys.length >= MAX_HARNESS_KEYS) {
      return {
        ok: false,
        reason: "too_many_keys",
        message: `This session already holds ${MAX_HARNESS_KEYS} keys, the most one session holds. Nothing was written.`,
      };
    }
    key = freshKeyRef(keys, itemId, access.item.title);
    await (deps.writeKeys ?? writeHarnessKeys)({ sessionKey: input.sessionKey, keys: [...keys, key] });
  }
  const files = await (deps.ensureFiles ?? ensureHarnessKeyFiles)({
    sessionKey: input.sessionKey,
    harness,
    workdir: input.workdir,
  });
  const path = files?.environment[key.env];
  if (!path) {
    // Granted a moment ago and gone by the write: the grant was withdrawn between the two.
    return {
      ok: false,
      reason: "not_granted",
      message: "That key was withdrawn as its file was being written. Nothing was written.",
    };
  }
  return { ok: true, key, path };
}

/** A new key's variable, never one the session already uses, so the names of its other files stay as they are. */
function freshKeyRef(keys: readonly HarnessKeyRef[], itemId: string, title: string): HarnessKeyRef {
  const taken = new Set(keys.map((entry) => entry.env));
  const [candidate] = assignHarnessKeyEnvNames([{ itemId, title }]);
  let env = candidate.env;
  for (let n = 2; taken.has(env); n += 1) {
    env = `${candidate.env}_${n}`;
  }
  return { ...candidate, env };
}
