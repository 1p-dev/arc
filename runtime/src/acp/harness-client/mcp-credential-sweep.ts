/**
 * The temp folders that carry harness sessions' Arc MCP credentials (a Codex or Kimi bridge's socket,
 * `mcp-credential-socket.ts`; a Pi session's header file, `mcp-credential-file.ts`), and the sweep at gateway start of
 * those a gateway left behind when it stopped without closing them (a crash, a kill). What they hold was revoked with
 * that gateway, since credentials live in its memory only; the sweep keeps them from piling up where any process of
 * the gateway's user could read them (security review of lane G, L4).
 *
 * Each folder is named for the process that made it, `p1mcp-<pid>-<random>`, so the sweep takes only those whose
 * process has gone and never a running gateway's, this one or another on the same machine and user. A folder named
 * the older way, `p1mcp-<random>`, cannot be told apart, so it is taken once it is a day old. Only a folder of this
 * user's own, and never a link, is taken, and through the held walk (`workspaces/pinned-tree.ts`): what is inside is
 * removed as itself, a link included, and never followed.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTreeAt } from "../../workspaces/pinned-tree.js";

const FOLDER = /^p1mcp-(?:(\d{1,10})-)?[A-Za-z0-9]{6}$/u;

/** A folder named the older way is taken once it is this old. */
const UNNAMED_FOLDER_AGE_MS = 24 * 60 * 60 * 1000;

/** The prefix `mkdtemp` makes a credential folder with: this process's own. */
export function harnessMcpFolderPrefix(): string {
  return `p1mcp-${process.pid}-`;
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

/** Removes the credential folders of gateways that have gone; answers how many. Never throws. */
export async function sweepStaleHarnessMcpFolders(
  deps: { tmpDir?: () => string; alive?: (pid: number) => boolean; now?: () => number } = {},
): Promise<number> {
  const tmp = (deps.tmpDir ?? os.tmpdir)();
  const alive = deps.alive ?? processIsAlive;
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
    const match = FOLDER.exec(name);
    if (!match) {
      continue;
    }
    const pid = match[1] === undefined ? undefined : Number(match[1]);
    const folder = path.join(tmp, name);
    const stat = await fs.lstat(folder).catch(() => undefined);
    // A link is not a folder by its own look, so one in a folder's place is left as it is, and so is another user's.
    if (!stat?.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      continue;
    }
    const live = pid === undefined ? now - stat.mtimeMs < UNNAMED_FOLDER_AGE_MS : pid === process.pid || alive(pid);
    if (live) {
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
