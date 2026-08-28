import os from "node:os";
import path from "node:path";
import { easyConfigHomeUnder } from "../canon/paths.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { resolveOAuthDir, resolveStateDir } from "./paths.js";

export type CredentialLayout = {
  /** Gateway state-owned credentials, used by channels and integrations. */
  stateCredentialsDir: string;
  /** OAuth/pairing root, which may be explicitly overridden. */
  oauthDir: string;
  /**
   * Historical home root used by legacy user-prompt credentials. Follows
   * OPENCLAW_HOME when the run is scoped, like every other path here (#553):
   * a scoped run reads and writes inside its scope, so it will not find
   * pre-migration credentials sitting in the real home. That is what scoped
   * means, and it is deliberate -- do not restore a direct `env.HOME` read
   * here believing it fixes a regression.
   */
  legacyHomeCredentialsDir: string;
  /** Historical plaintext user-prompt namespace below the legacy home root. */
  legacyUserPromptCredentialsDir: string;
  /** Unique credential roots that lifecycle tooling must inspect. */
  allCredentialDirs: string[];
};

function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of paths) {
    const resolved = path.resolve(candidate);
    const identity = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(identity)) continue;
    seen.add(identity);
    unique.push(resolved);
  }
  return unique;
}

/**
 * Resolve every supported credential root without pretending they are one
 * interchangeable directory. Managed installations can split state, OAuth and
 * historical HOME credentials across different mounts; callers must choose the
 * named namespace or inspect `allCredentialDirs` for lifecycle operations.
 */
export function resolveCredentialLayout(
  params: {
    env?: NodeJS.ProcessEnv;
    stateDir?: string;
    legacyHomeDir?: string;
  } = {},
): CredentialLayout {
  const env = params.env ?? process.env;
  const stateDir = path.resolve(params.stateDir ?? resolveStateDir(env));
  // The shared resolver, not a direct `env.HOME` read: it is the only place
  // OPENCLAW_HOME is given precedence, and reading HOME here made the legacy
  // credentials dir the one path in this layout a scoped run could not move
  // (#553). `allCredentialDirs` is a MUTATION list -- `security audit --fix`
  // chmods every entry -- so a run scoped to a scratch home reached into the
  // operator's real one.
  const legacyHomeDir = path.resolve(
    params.legacyHomeDir ?? resolveRequiredHomeDir(env, os.homedir),
  );
  const stateCredentialsDir = path.join(stateDir, "credentials");
  const oauthDir = path.resolve(resolveOAuthDir(env, stateDir));
  const legacyHomeCredentialsDir = path.join(easyConfigHomeUnder(legacyHomeDir, env), "credentials");

  return {
    stateCredentialsDir,
    oauthDir,
    legacyHomeCredentialsDir,
    legacyUserPromptCredentialsDir: path.join(legacyHomeCredentialsDir, "user-prompt"),
    allCredentialDirs: uniquePaths([
      stateCredentialsDir,
      oauthDir,
      legacyHomeCredentialsDir,
    ]),
  };
}
