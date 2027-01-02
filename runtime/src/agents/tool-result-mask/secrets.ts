import { type KnownCredential, knownCredentials } from "../../infra/exec-output-redaction.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MIN_MASKABLE_SECRET_LENGTH } from "../../vault/maskable-values.js";

/**
 * The exact secret values the tool-result mask looks for: every vault item's
 * maskable values (`vault/maskable-values.ts`), plaintext credentials and
 * synced CLI OAuth tokens from `auth-profiles.json` (`auth-profiles.runtime.ts`),
 * and the gateway's own credential environment (`infra/exec-output-redaction.ts`),
 * each named by its vault title, profile id, or variable name, never by its value.
 *
 * Built once and kept until the vault's generation moves (an item added,
 * rotated or removed) or `MAX_AGE_MS` passes, so a tool result costs one
 * number comparison, not a vault read. Auth-profile reads are cached separately
 * against the store generation/file stamp and `AUTH_PROFILES_MAX_AGE_MS`. A
 * locked or unreadable vault or auth store leaves the remaining sets in force
 * and is retried after `RETRY_MS`; it never fails a tool call. The mask never
 * opens the vault: until something else has (the gateway does at boot), only
 * auth profiles and the environment are masked.
 */

const log = createSubsystemLogger("tool-result-mask");

const MAX_AGE_MS = 10 * 60_000;
const AUTH_PROFILES_MAX_AGE_MS = 60_000;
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
  /** Plaintext auth-profile keys and synced CLI OAuth tokens; defaults to the read-only auth store. */
  authProfiles?: () => Promise<readonly KnownCredential[]> | readonly KnownCredential[];
  env?: () => readonly KnownCredential[];
};

type VaultCache = { generation: number; builtAt: number; entries: KnownCredential[] };
type AuthProfileCache = { stamp: string; builtAt: number; entries: KnownCredential[] };

let vaultCache: VaultCache | undefined;
let vaultBuilding: Promise<KnownCredential[]> | undefined;
let vaultFailedAt: number | undefined;

let authCache: AuthProfileCache | undefined;
let authFailedAt: number | undefined;

async function loadVaultService(): Promise<MaskSecretsVault | undefined> {
  const { getOpenVaultServiceForMasking } = await import("../../vault/runtime.js");
  return getOpenVaultServiceForMasking();
}

function filterByMinLength(list: readonly KnownCredential[]): KnownCredential[] {
  return list.filter((entry) => entry.value.length >= MIN_MASKABLE_SECRET_LENGTH);
}

function envSecrets(deps: MaskSecretsDeps): KnownCredential[] {
  return filterByMinLength((deps.env ?? knownCredentials)());
}

async function authProfileEntries(deps: MaskSecretsDeps, now: number): Promise<KnownCredential[]> {
  if (deps.authProfiles) {
    try {
      return filterByMinLength(await deps.authProfiles());
    } catch (error: unknown) {
      log.warn(`auth-profile store unavailable to the tool-result mask: ${String(error)}`, {
        evt: "tool-result-mask-auth-profiles-unavailable",
      });
      return [];
    }
  }
  if (authFailedAt !== undefined && now - authFailedAt < RETRY_MS) {
    return authCache?.entries ?? [];
  }
  try {
    const runtime = await import("./auth-profiles.runtime.js");
    const stamp = runtime.readAuthProfileMaskStamp(now);
    if (authCache && authCache.stamp === stamp && now - authCache.builtAt < AUTH_PROFILES_MAX_AGE_MS) {
      return authCache.entries;
    }
    const entries = filterByMinLength(runtime.loadAuthProfileMaskEntries());
    authCache = { stamp, builtAt: now, entries };
    authFailedAt = undefined;
    return entries;
  } catch (error: unknown) {
    authFailedAt = now;
    log.warn(`auth-profile store unavailable to the tool-result mask: ${String(error)}`, {
      evt: "tool-result-mask-auth-profiles-unavailable",
    });
    return authCache?.entries ?? [];
  }
}

/**
 * Longest first, so a value that contains another is masked whole; one name per
 * value. A value with a newline, a quote or a backslash is also matched as JSON
 * writes it, because a tool that answers in JSON prints a PEM key as `\n`. One of several lines is matched with either
 * line end: a terminal and a Windows computer print `\r\n`.
 */
function merge(lists: readonly (readonly KnownCredential[])[]): KnownCredential[] {
  const byValue = new Map<string, KnownCredential>();
  const add = (entry: KnownCredential) => {
    if (!byValue.has(entry.value)) {
      byValue.set(entry.value, entry);
    }
  };
  for (const list of lists) {
    for (const { name, value } of list) {
      const lines = value.replaceAll("\r\n", "\n");
      for (const form of [value, lines, lines.replaceAll("\n", "\r\n")]) {
        add({ name, value: form });
        add({ name, value: JSON.stringify(form).slice(1, -1) });
      }
    }
  }
  return [...byValue.values()].toSorted((a, b) => b.value.length - a.value.length);
}

async function rebuildVault(vault: MaskSecretsVault, now: number): Promise<KnownCredential[]> {
  const generation = vault.generation;
  const items = await vault.listMaskableSecrets();
  const entries = filterByMinLength(items.flatMap((item) => item.values.map((value) => ({ name: item.name, value }))));
  vaultCache = { generation, builtAt: now, entries };
  log.debug(`mask set rebuilt: ${entries.length} values from ${items.length} vault items`, {
    evt: "tool-result-mask-rebuilt",
    values: entries.length,
    vaultItems: items.length,
  });
  return entries;
}

async function fromVault(deps: MaskSecretsDeps, now: number): Promise<KnownCredential[]> {
  const vault = await (deps.loadVault ?? loadVaultService)();
  if (!vault) {
    return [];
  }
  if (vaultCache && vaultCache.generation === vault.generation && now - vaultCache.builtAt < MAX_AGE_MS) {
    return vaultCache.entries;
  }
  vaultBuilding ??= rebuildVault(vault, now).finally(() => {
    vaultBuilding = undefined;
  });
  return await vaultBuilding;
}

/**
 * The values to mask now. A tool call never waits on the vault for longer than
 * `REBUILD_WAIT_MS`, the module load included: past that it goes on with what
 * is already known (last vault set, auth profiles, and the environment), and
 * the build lands for the next call.
 */
export async function maskableSecrets(deps: MaskSecretsDeps = {}): Promise<readonly KnownCredential[]> {
  const now = (deps.now ?? Date.now)();
  const env = envSecrets(deps);
  const profiles = await authProfileEntries(deps, now);
  if (vaultFailedAt !== undefined && now - vaultFailedAt < RETRY_MS) {
    return merge([vaultCache?.entries ?? [], profiles, env]);
  }
  const lookup = fromVault(deps, now).then(
    (entries) => {
      vaultFailedAt = undefined;
      return entries;
    },
    (error: unknown) => {
      vaultFailedAt = now;
      log.warn(
        `vault unavailable to the tool-result mask; masking auth profiles and environment only: ${String(error)}`,
        {
          evt: "tool-result-mask-vault-unavailable",
        },
      );
      return vaultCache?.entries ?? [];
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), REBUILD_WAIT_MS);
    timer.unref?.();
  });
  try {
    const vaultEntries = (await Promise.race([lookup, waited])) ?? vaultCache?.entries ?? [];
    return merge([vaultEntries, profiles, env]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the Vault has given its latest values: no failure, and no newer list on its way. Else one may be missing. */
export function vaultAnswered(): boolean {
  return vaultCache !== undefined && vaultBuilding === undefined && vaultFailedAt === undefined;
}

export function resetMaskableSecretsForTests(): void {
  vaultCache = undefined;
  vaultBuilding = undefined;
  vaultFailedAt = undefined;
  authCache = undefined;
  authFailedAt = undefined;
}
