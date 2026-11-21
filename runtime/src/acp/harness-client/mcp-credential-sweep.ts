/**
 * The temp folders that carry harness sessions' Arc MCP credentials (a Codex or Kimi bridge's socket,
 * `mcp-credential-socket.ts`; a Pi session's header file, `mcp-credential-file.ts`), and the sweep at gateway start of
 * those a gateway left behind when it stopped without closing them (a crash, a kill). What they hold was revoked with
 * that gateway, since credentials live in its memory only; the sweep keeps them from piling up where any process of
 * the gateway's user could read them (security review of lane G, L4).
 *
 * Each folder is named for the process that made it: `p1mcp-<pid namespace>-<pid>-<start time>-<random>`, the start
 * time being the kernel's (`/proc/<pid>/stat`). So the sweep takes a folder only when its process has gone: no process
 * with that pid, or one with another start time (a pid reused since, which a restarted container gateway can get
 * again). A pid means nothing in another pid namespace (a container beside a gateway on the host, sharing one temp
 * folder and user), so a folder made in another namespace is left to that namespace's own gateway to sweep (review
 * N2). Where there is no `/proc`, the namespace and start time are 0 and the pid alone is asked. A folder named an
 * older way (`p1mcp-<pid>-<random>`, `p1mcp-<random>`) is taken once it is a day old. Only a folder of this user's
 * own, and never a link, is taken, and through the held walk (`workspaces/pinned-tree.ts`): what is inside is removed
 * as itself, a link included, and never followed.
 */

import { readFileSync, readlinkSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTreeAt } from "../../workspaces/pinned-tree.js";

const NAMED_FOLDER = /^p1mcp-(\d{1,20})-(\d{1,10})-(\d{1,20})-[A-Za-z0-9]{6}$/u;
const OLDER_FOLDER = /^p1mcp-(?:\d{1,10}-)?[A-Za-z0-9]{6}$/u;

/** A folder named an older way is taken once it is this old. */
const OLDER_FOLDER_AGE_MS = 24 * 60 * 60 * 1000;

/** What tells one process from another on this machine: its pid namespace, and a pid's start time in it. */
export type ProcessIdentity = {
  /** This process's pid namespace, as the kernel numbers it; "0" where that cannot be read. */
  namespace: () => string;
  /** A process's start time in clock ticks since boot; "0" where that cannot be read, undefined when it is not there. */
  startOf: (pid: number) => string | undefined;
};

function readNamespace(): string {
  try {
    return /\[(\d+)\]/u.exec(readlinkSync("/proc/self/ns/pid"))?.[1] ?? "0";
  } catch {
    return "0";
  }
}

function readStart(pid: number): string | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return "0";
    }
    if (process.platform === "linux") {
      return undefined;
    }
    return processIsAlive(pid) ? "0" : undefined;
  }
  // The command name, in parentheses, may hold spaces; the start time is the 20th field after it.
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "0";
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const KERNEL: ProcessIdentity = { namespace: readNamespace, startOf: readStart };

/** The prefix `mkdtemp` makes a credential folder with: this process's own. */
export function harnessMcpFolderPrefix(identity: ProcessIdentity = KERNEL): string {
  return `p1mcp-${identity.namespace()}-${process.pid}-${identity.startOf(process.pid) ?? "0"}-`;
}

/** Whether the folder's process may still hold it: left alone when this process cannot tell. */
function stillHeld(name: string, mtimeMs: number, now: number, identity: ProcessIdentity): boolean {
  const named = NAMED_FOLDER.exec(name);
  if (!named) {
    return now - mtimeMs < OLDER_FOLDER_AGE_MS;
  }
  const [, namespace, pid, start] = named;
  if (namespace !== identity.namespace()) {
    return true;
  }
  const running = identity.startOf(Number(pid));
  return running !== undefined && (running === start || running === "0" || start === "0");
}

/** Removes the credential folders of gateways that have gone; answers how many. Never throws. */
export async function sweepStaleHarnessMcpFolders(
  deps: { tmpDir?: () => string; identity?: ProcessIdentity; now?: () => number } = {},
): Promise<number> {
  const tmp = (deps.tmpDir ?? os.tmpdir)();
  const identity = deps.identity ?? KERNEL;
  const now = (deps.now ?? Date.now)();
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let names: string[];
  try {
    names = await fs.readdir(tmp);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!NAMED_FOLDER.test(name) && !OLDER_FOLDER.test(name)) {
      continue;
    }
    const folder = path.join(tmp, name);
    const stat = await fs.lstat(folder).catch(() => undefined);
    // A link is not a folder by its own look, so one in a folder's place is left as it is, and so is another user's.
    if (!stat?.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      continue;
    }
    if (stillHeld(name, stat.mtimeMs, now, identity)) {
      continue;
    }
    try {
      if ((await removeTreeAt(folder, tmp)).removed) {
        removed += 1;
      }
    } catch {
      // Changed while it was taken: left for the next start.
    }
  }
  return removed;
}
