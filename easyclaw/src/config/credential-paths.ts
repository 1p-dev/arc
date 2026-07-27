import os from "node:os";
import path from "node:path";
import { resolveOAuthDir, resolveStateDir } from "./paths.js";

export type CredentialLayout = {
  /** Gateway state-owned credentials, used by channels and integrations. */
  stateCredentialsDir: string;
  /** OAuth/pairing root, which may be explicitly overridden. */
  oauthDir: string;
  /** Historical OS-home root used by legacy user-prompt credentials. */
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
  const legacyHomeDir = path.resolve(
    params.legacyHomeDir ?? (env.HOME?.trim() || os.homedir()),
  );
  const stateCredentialsDir = path.join(stateDir, "credentials");
  const oauthDir = path.resolve(resolveOAuthDir(env, stateDir));
  const legacyHomeCredentialsDir = path.join(legacyHomeDir, ".openclaw", "credentials");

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
