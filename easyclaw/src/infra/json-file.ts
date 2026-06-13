import fs from "node:fs";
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
  const dir = path.dirname(pathname);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const body = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${pathname}.tmp-${process.pid}-${atomicWriteCounter++}`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, body, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, pathname);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort temp cleanup; surface the original rename error
    }
    throw err;
  }
  fs.chmodSync(pathname, 0o600);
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
