import fs from "node:fs/promises";

export type EnsureAcpSpawnCwdResult = { ok: true; cwd: string } | { ok: false; error: string };

/**
 * Ensure the requested ACP spawn working directory exists BEFORE any session
 * state is created. Easy instances are the user's own computer, so a missing
 * directory is created (recursively) rather than rejected. A directory that
 * cannot be created returns a plain, actionable error; previously the missing
 * path leaked into runtime-principal provisioning and surfaced as a misleading
 * "ACP agent runtime isolation is unavailable (... workspace does not exist)"
 * failure.
 */
export async function ensureAcpSpawnCwd(cwd: string): Promise<EnsureAcpSpawnCwdResult> {
  try {
    await fs.mkdir(cwd, { recursive: true });
    return { ok: true, cwd };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `cwd could not be created: ${cwd} (${reason})` };
  }
}
