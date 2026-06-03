import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";

/**
 * Atomically persist the gateway config (openclaw.json).
 *
 * The boot-time config writers (`injectCuratedModels`, `checkAndFixModelRouting`,
 * `ensureEasyModelsTrust`) run as concurrent fire-and-forget tasks from the
 * plugin's boot sequence. A plain `fs.writeFile` truncates the target to 0 bytes
 * before writing its content, so while one writer is mid-write a *second* writer
 * -- or the gateway's own config loader / watcher -- can read an empty or partial
 * `openclaw.json` and crash-loop the whole tenant
 * ("JSON5 parse failed: invalid end of input at 1:1"). That was the root cause of
 * a tenant stuck in an endless failed-upgrade loop: its config tripped all three
 * writers into rewriting at once, and the race exposed a 0-byte window.
 *
 * Writing to a unique temp file and `rename`-ing it into place makes every write
 * all-or-nothing: `rename(2)` is atomic on the same filesystem, so the live
 * config is always a complete document (old or new), never 0 bytes or partial.
 * Concurrent atomic writes degrade to last-write-wins (a lost update that the
 * next boot re-applies), never to a crash.
 *
 * The realpath is resolved first so that if `configPath` happens to be a symlink
 * (e.g. the legacy home-tree `openclaw.json` pointing at the state-dir file) the
 * real target is replaced rather than the symlink itself.
 */
export async function writeConfigAtomic(configPath: string, config: unknown): Promise<void> {
  let target = configPath;
  try {
    target = await fs.realpath(configPath);
  } catch {
    /* file doesn't exist yet -- write the given path directly */
  }
  // pid + timestamp keeps the temp unique across the concurrent writers so they
  // never collide on the same temp file.
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  try {
    await fs.rename(tmp, target);
  } catch {
    // Same-filesystem rename never hits this; keep a copy+unlink fallback only
    // for the cross-device edge case.
    await fs.copyFile(tmp, target);
    await fs.rm(tmp, { force: true });
  }
}

/**
 * Synchronous twin of {@link writeConfigAtomic} for the few config writers that
 * run in a synchronous context (e.g. onboarding, channel reconcile, backup
 * apply). Same temp-file + atomic-rename guarantee; never leaves the live config
 * at 0 bytes.
 */
export function writeConfigAtomicSync(configPath: string, config: unknown): void {
  let target = configPath;
  try {
    target = fsSync.realpathSync(configPath);
  } catch {
    /* file doesn't exist yet -- write the given path directly */
  }
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  try {
    fsSync.renameSync(tmp, target);
  } catch {
    fsSync.copyFileSync(tmp, target);
    try {
      fsSync.rmSync(tmp, { force: true });
    } catch {
      /* best effort temp cleanup */
    }
  }
}
