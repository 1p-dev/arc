import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";

export function loadJsonFile(pathname: string): unknown {
  try {
    if (!fs.existsSync(pathname)) {
      return undefined;
    }
    const raw = fs.readFileSync(pathname, "utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function saveJsonFile(pathname: string, data: unknown) {
  const dir = path.dirname(pathname);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(pathname, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.chmodSync(pathname, 0o600);
}

let atomicWriteCounter = 0;

/**
 * Crash-safe JSON write: serialise to a temp file in the SAME directory, fsync
 * it, then atomically rename over the target. A crash or power loss mid-write
 * leaves the previous file intact rather than a truncated/empty one. The plain
 * `saveJsonFile` above does an in-place truncate-then-write, so a crash between
 * truncate and flush can leave a zero-byte file -- fine for caches, fatal for
 * the auth-profile store (an empty one means every agent loses every credential
 * at once). Use this for any file whose emptiness wedges what reads it.
 */
export function saveJsonFileAtomic(pathname: string, data: unknown) {
  writeTextFileAtomicSync(pathname, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The crash-safe write behind `saveJsonFileAtomic`, for a body already
 * serialised. A failure at any step leaves the target as it was and takes the
 * temp file with it.
 */
export function writeTextFileAtomicSync(pathname: string, body: string, options: { mode?: number } = {}) {
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(pathname);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${pathname}.tmp-${process.pid}-${atomicWriteCounter++}`;
  try {
    const fd = fs.openSync(tmp, "w", mode);
    try {
      fs.writeFileSync(fd, body, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, pathname);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort temp cleanup; surface the original error
    }
    throw err;
  }
  try {
    fs.chmodSync(pathname, mode);
  } catch {
    // best effort on platforms without chmod
  }
  // Best-effort directory fsync so the rename entry itself survives a power
  // loss. Opening a directory for fsync is not supported everywhere (e.g.
  // Windows), so failures here are non-fatal.
  try {
    const dirFd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // best effort
  }
}

/**
 * Off-loop equivalent of `saveJsonFileAtomic`: runs file write, fsync, atomic
 * rename, and best-effort directory fsync through `node:fs/promises` so slow
 * disk syncs do not block the event loop.
 */
export async function saveJsonFileAtomicAsync(pathname: string, data: unknown): Promise<void> {
  await writeTextFileAtomicAsync(pathname, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Async crash-safe write behind `saveJsonFileAtomicAsync`, preserving the same
 * temp-file + fsync + atomic-rename + directory-fsync contract as
 * `writeTextFileAtomicSync` without holding the event loop during disk I/O.
 */
export async function writeTextFileAtomicAsync(
  pathname: string,
  body: string,
  options: { mode?: number } = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(pathname);
  await fsPromises.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${pathname}.tmp-${process.pid}-${atomicWriteCounter++}`;
  try {
    const handle = await fsPromises.open(tmp, "w", mode);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsPromises.rename(tmp, pathname);
  } catch (err) {
    try {
      await fsPromises.rm(tmp, { force: true });
    } catch {
      // best-effort temp cleanup; surface the original error
    }
    throw err;
  }
  try {
    await fsPromises.chmod(pathname, mode);
  } catch {
    // best effort on platforms without chmod
  }
  try {
    const dirHandle = await fsPromises.open(dir, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // best effort
  }
}
