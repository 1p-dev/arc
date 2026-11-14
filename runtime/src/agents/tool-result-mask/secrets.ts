import { type KnownCredential, knownCredentials } from "../../infra/exec-output-redaction.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MIN_MASKABLE_SECRET_LENGTH } from "../../vault/maskable-values.js";

/**
 * The exact secret values the tool-result mask looks for: every vault item's
 * maskable values (`vault/maskable-values.ts`) and the gateway's own credential
 * environment (`infra/exec-output-redaction.ts`), each named by its vault title
 * or variable name, never by its value.
 *
 * Built once and kept until the vault's generation moves (an item added,
 * rotated or removed) or `MAX_AGE_MS` passes, so a tool result costs one
 * number comparison, not a vault read. A locked or unreadable vault leaves the
 * environment set in force and is retried after `RETRY_MS`; it never fails a
 * tool call. The mask never opens the vault: until something else has (the
 * gateway does at boot), only the environment is masked.
 */

const log = createSubsystemLogger("tool-result-mask");

const MAX_AGE_MS = 10 * 60_000;
const RETRY_MS = 60_000;
/** A rebuild slower than this is not waited for: the tool call goes on with what is known. */
const REBUILD_WAIT_MS = 2_000;

export type MaskSecretsVault = {
  readonly generation: number;
  listMaskableSecrets(): Promise<Array<{ name: string; values: string[] }>>;
};

export type MaskSecretsDeps = {
  now?: () => number;
  /** The vault if this process has it open; undefined when it has not (the mask never opens it). */
  loadVault?: () => Promise<MaskSecretsVault | undefined>;
  env?: () => readonly KnownCredential[];
};

type Cache = { generation: number; builtAt: number; entries: KnownCredential[] };

let cache: Cache | undefined;
let building: Promise<KnownCredential[]> | undefined;
let vaultFailedAt: number | undefined;

async function loadVaultService(): Promise<MaskSecretsVault | undefined> {
  const { getOpenVaultServiceForMasking } = await import("../../vault/runtime.js");
  return getOpenVaultServiceForMasking();
}

function envSecrets(deps: MaskSecretsDeps): KnownCredential[] {
  return (deps.env ?? knownCredentials)().filter((secret) => secret.value.length >= MIN_MASKABLE_SECRET_LENGTH);
}

/**
 * Longest first, so a value that contains another is masked whole; one name per
 * value. A value with a newline, a quote or a backslash is also matched as JSON
 * writes it, because a tool that answers in JSON prints a PEM key as `\n`.
 */
function merge(lists: readonly (readonly KnownCredential[])[]): KnownCredential[] {
  const byValue = new Map<string, KnownCredential>();
  const add = (entry: KnownCredential) => {
    if (!byValue.has(entry.value)) {
      byValue.set(entry.value, entry);
    }
  };
  for (const list of lists) {
    for (const entry of list) {
      add(entry);
      const escaped = JSON.stringify(entry.value).slice(1, -1);
      if (escaped !== entry.value) {
        add({ name: entry.name, value: escaped });
      }
    }
  }
  return [...byValue.values()].toSorted((a, b) => b.value.length - a.value.length);
}

async function rebuild(vault: MaskSecretsVault, env: KnownCredential[], now: number): Promise<KnownCredential[]> {
  const generation = vault.generation;
  const items = await vault.listMaskableSecrets();
  const fromVault = items.flatMap((item) => item.values.map((value) => ({ name: item.name, value })));
  const entries = merge([fromVault, env]);
  cache = { generation, builtAt: now, entries };
  log.debug(`mask set rebuilt: ${entries.length} values from ${items.length} vault items and the environment`, {
    evt: "tool-result-mask-rebuilt",
    values: entries.length,
    vaultItems: items.length,
  });
  return entries;
}

async function fromVault(deps: MaskSecretsDeps, env: KnownCredential[], now: number): Promise<KnownCredential[]> {
  const vault = await (deps.loadVault ?? loadVaultService)();
  if (!vault) {
    return env;
  }
  if (cache && cache.generation === vault.generation && now - cache.builtAt < MAX_AGE_MS) {
    return cache.entries;
  }
  building ??= rebuild(vault, env, now).finally(() => {
    building = undefined;
  });
  return await building;
}

/**
 * The values to mask now. A tool call never waits on the vault for longer than
 * `REBUILD_WAIT_MS`, the module load included: past that it goes on with the
 * last set built, or the environment, and the build lands for the next call.
 */
export async function maskableSecrets(deps: MaskSecretsDeps = {}): Promise<readonly KnownCredential[]> {
  const now = (deps.now ?? Date.now)();
  const env = envSecrets(deps);
  if (vaultFailedAt !== undefined && now - vaultFailedAt < RETRY_MS) {
    return cache?.entries ?? env;
  }
  const lookup = fromVault(deps, env, now).then(
    (entries) => {
      vaultFailedAt = undefined;
      return entries;
    },
    (error: unknown) => {
      vaultFailedAt = now;
      log.warn(`vault unavailable to the tool-result mask; masking the environment only: ${String(error)}`, {
        evt: "tool-result-mask-vault-unavailable",
      });
      return cache?.entries ?? env;
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), REBUILD_WAIT_MS);
    timer.unref?.();
  });
  try {
    return (await Promise.race([lookup, waited])) ?? cache?.entries ?? env;
  } finally {
    clearTimeout(timer);
  }
}

export function resetMaskableSecretsForTests(): void {
  cache = undefined;
  building = undefined;
  vaultFailedAt = undefined;
}
