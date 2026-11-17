import path from "node:path";

/**
 * The key-file directories `player-one-vault file` makes under its `$TMPDIR`.
 *
 * The Go helper owns the name (`vaultMaterialsDirectoryPrefix` in
 * `services/vault/internal/app/helper_data.go`) and this is the other half:
 * `<prefix><launcher pid>-<random>`. A launcher that is killed leaves its
 * directory behind, and the pid in the name is how the sweep tells that from
 * one whose launcher is still running. A directory a helper built before the pid
 * went into the name has only the random part.
 */
export const VAULT_MATERIALS_DIRECTORY_PREFIX = ".player-one-vault-materials-";

const PID_NAMED = /^\.player-one-vault-materials-(\d{1,7})-(\d{1,10})$/;
const PRE_PID_NAMED = /^\.player-one-vault-materials-(\d{1,10})$/;

/** The kernel's highest pid (`pid_max`, 2^22 on a 64-bit Linux). */
const PID_MAX = 4_194_304;

export type VaultMaterialDirName = { kind: "launcher-pid"; pid: number } | { kind: "pre-pid" };

/** What a directory name says about its owner, or undefined when it is not one of the helper's. */
export function parseVaultMaterialDirName(name: string): VaultMaterialDirName | undefined {
  const named = PID_NAMED.exec(name);
  if (named) {
    const pid = Number(named[1]);
    // 0 and 1 are never a launcher, and `kill(0, 0)` would address a whole process group.
    return pid > 1 && pid <= PID_MAX ? { kind: "launcher-pid", pid } : undefined;
  }
  return PRE_PID_NAMED.test(name) ? { kind: "pre-pid" } : undefined;
}

/**
 * The directories the helper's `os.MkdirTemp("", ...)` can have used: its
 * `$TMPDIR`, or `/tmp` when that is unset. The gateway's own `TMPDIR` is what an
 * agent's exec and a harness's environment inherit (it is on the exec allowlist),
 * and `/tmp` is where a command that cleared it lands.
 */
export function vaultMaterialSweepRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = new Set<string>();
  const configured = env.TMPDIR?.trim();
  if (configured && path.isAbsolute(configured)) {
    roots.add(path.resolve(configured));
  }
  roots.add("/tmp");
  return [...roots];
}
