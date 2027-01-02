/**
 * Where a run-notice URL is handed over: a file of its own, written by the
 * runtime, so the URL reaches the run without the model ever seeing it.
 *
 * `run_notice` mints the endpoint (`mint.ts`), writes its URL here and returns
 * only the path. The run's launcher reads the path from its environment
 * (`RUN_ON_NOTIFY_URL_FILE` and the like), so the URL is never in a tool
 * result, a transcript, a command line or the model's context, and the result
 * is the same whether it is read live or reloaded from history.
 *
 * One file per minted endpoint, `<state dir>/run-notices/<endpoint id>.url`,
 * never a fixed path, so two notices never share or overwrite a file. The
 * folder is 0700 and each file 0600, owned by the gateway's user; the file is
 * created exclusively and never through a symlink. It is removed when its
 * endpoint is revoked (the one post delivered, a cancel, a halt), and the
 * sweep (`sweepRunNoticeUrlFiles`, at gateway start and on every expiry pass)
 * removes any file whose endpoint is gone, revoked or expired. Backups leave
 * the folder behind (`backup/census.ts`).
 */

import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../canon/config-path.js";
import {
  RUN_NOTICE_ENDPOINT_ID_RE,
  removeRemoteRunNoticeUrlFileBestEffort,
  sweepRemoteRunNoticeUrlFiles,
} from "./remote-url-file.js";

export const RUN_NOTICE_URL_DIRNAME = "run-notices";
const URL_FILE_SUFFIX = ".url";
/** Endpoint ids are `whk_` and hex (`infra/webhook-endpoints.ts`); anything else never becomes a file name. */
const ENDPOINT_ID_RE = RUN_NOTICE_ENDPOINT_ID_RE;

export function runNoticeUrlDir(stateDir: string = resolveStateDir()): string {
  return path.join(stateDir, RUN_NOTICE_URL_DIRNAME);
}

export function runNoticeUrlFilePath(id: string, stateDir: string = resolveStateDir()): string {
  if (!ENDPOINT_ID_RE.test(id)) {
    throw new Error("run-notice: not an endpoint id");
  }
  return path.join(runNoticeUrlDir(stateDir), `${id}${URL_FILE_SUFFIX}`);
}

function ownUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * The folder, made 0700 when missing. Refuses a symlink, a non-folder or a
 * folder another user owns; tightens the mode of one this user owns.
 */
function ensurePrivateDir(dir: string): void {
  // The state dir itself, on an installation that has not written to it yet.
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("run-notice: the notice folder is not a plain folder");
  }
  const uid = ownUid();
  if (uid !== undefined && stat.uid !== uid) {
    throw new Error("run-notice: the notice folder belongs to another user");
  }
  if ((stat.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
  }
}

/** Writes the URL to its endpoint's own file, mode 0600, and returns the file's path. Throws when it cannot. */
export function writeRunNoticeUrlFile(id: string, url: string, stateDir: string = resolveStateDir()): string {
  if (!/^https?:\/\/[^\s]+$/.test(url)) {
    throw new Error("run-notice: not a notice URL");
  }
  const file = runNoticeUrlFilePath(id, stateDir);
  ensurePrivateDir(path.dirname(file));
  const fd = fs.openSync(
    file,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${url}\n`);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  return file;
}

/** Removes an endpoint's local and/or remote URL file. Never throws: a file left behind is removed by the next sweep. */
export function removeRunNoticeUrlFile(id: string, stateDir?: string): boolean {
  if (!ENDPOINT_ID_RE.test(id)) {
    return false;
  }
  const remoteRemoved = removeRemoteRunNoticeUrlFileBestEffort(id);
  let localRemoved = false;
  try {
    fs.unlinkSync(runNoticeUrlFilePath(id, stateDir));
    localRemoved = true;
  } catch {
    localRemoved = false;
  }
  return localRemoved || remoteRemoved;
}

/**
 * Removes every endpoint file in the folder (and any tracked remote notice file
 * on a paired computer) whose endpoint `isActive` says is no longer usable.
 * Only names of the `<endpoint id>.url` shape are touched, and nothing when
 * the folder is a symlink or another user's, so the sweep never deletes outside
 * its own files. Reads one small folder: it holds only the notices still
 * outstanding.
 */
export function sweepRunNoticeUrlFiles(isActive: (id: string) => boolean, stateDir?: string): number {
  let removed = sweepRemoteRunNoticeUrlFiles(isActive);
  const dir = runNoticeUrlDir(stateDir);
  let names: string[];
  try {
    const stat = fs.lstatSync(dir);
    const uid = ownUid();
    if (stat.isSymbolicLink() || !stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) {
      return removed;
    }
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const id = name.endsWith(URL_FILE_SUFFIX) ? name.slice(0, -URL_FILE_SUFFIX.length) : "";
    if (!ENDPOINT_ID_RE.test(id)) {
      continue;
    }
    let keep: boolean;
    try {
      keep = isActive(id);
    } catch {
      keep = true; // The registry could not say: try again next pass rather than break a live notice.
    }
    if (!keep && removeRunNoticeUrlFile(id, stateDir)) {
      removed += 1;
    }
  }
  return removed;
}
