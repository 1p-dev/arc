import fs from "node:fs/promises";
import path from "node:path";

export type EnsureAcpSpawnCwdResult = { ok: true; cwd: string } | { ok: false; error: string };

const ENSURE_CWD_TIMEOUT_MS = 10_000;

class EnsureCwdError extends Error {}

/**
 * Bounded mkdir -p replacement. Node's own `fs.mkdir(..., { recursive: true })`
 * LIVELOCKS on filesystems that answer mkdir with ENOENT even though the parent
 * exists (procfs does exactly that: `mkdir /proc/nope` -> ENOENT), because the
 * mkdirp loop walks up on ENOENT, sees the parent exists, walks back down, and
 * gets ENOENT again forever. Verified live on mai (node v22, kernel 6.8):
 * `fs.mkdir("/proc/nope/x", { recursive: true })` never returns while plain
 * `mkdir -p` fails instantly. This walk performs at most one stat/mkdir per
 * path segment, so every pathological filesystem answer surfaces as an error.
 */
async function mkdirBounded(target: string): Promise<void> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      const stat = await fs.stat(current);
      if (!stat.isDirectory()) {
        throw new EnsureCwdError(`${current} exists and is not a directory`);
      }
      break;
    } catch (error) {
      if (error instanceof EnsureCwdError) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) {
      throw new EnsureCwdError(`no existing ancestor directory for ${target}`);
    }
    current = parent;
  }
  for (const dir of missing.toReversed()) {
    try {
      await fs.mkdir(dir);
    } catch (error) {
      // Tolerate a concurrent creation of the same segment.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
}

/**
 * Ensure the requested ACP spawn working directory exists BEFORE any session
 * state is created. Player One instances are the user's own computer, so a missing
 * directory is created (recursively) rather than rejected. A directory that
 * cannot be created returns a plain, actionable error; previously the missing
 * path leaked into runtime-principal provisioning and surfaced as a misleading
 * "ACP agent runtime isolation is unavailable (... workspace does not exist)"
 * failure. A hard timeout guarantees the spawn can never hang on a
 * pathological filesystem.
 */
export async function ensureAcpSpawnCwd(cwd: string): Promise<EnsureAcpSpawnCwdResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      mkdirBounded(cwd),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new EnsureCwdError(`timed out after ${ENSURE_CWD_TIMEOUT_MS}ms`)),
          ENSURE_CWD_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
    return { ok: true, cwd };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `cwd could not be created: ${cwd} (${reason})` };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
