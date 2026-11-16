/**
 * Where ssh records a machine's host key: one file for each machine in one
 * folder under Player One's state directory, resolved the one way every tenant
 * path is (`canon/paths.ts`), never the operator's `~/.ssh/known_hosts`.
 *
 * The folder and the file are returned apart, and the connection command
 * (`connect.ts`) enters the folder and gives ssh the file as `./<name>`. The
 * state directory can hold a space or a `%` (`/data/my state`, `C:\Users\John
 * Smith`), and ssh splits `UserKnownHostsFile` on whitespace and expands `%` and
 * `~` in it, so a path inside that option could name a different file than the
 * one meant. The file name is a validated slug, which holds neither. Nothing
 * here touches the disk.
 */

import { playerOneStatePath } from "../canon/paths.js";
import { readMachineName } from "./validate.js";

export const KNOWN_HOSTS_DIRNAME = "known_hosts";

export type MachineKnownHosts = {
  /** The folder every machine's file is in; made, and made owner-only, by the command. */
  dir: string;
  /** The machine's file in it: its slug, with nothing in it ssh would split or expand. */
  file: string;
};

export function machineKnownHosts(name: string): MachineKnownHosts {
  const slug = readMachineName(name);
  if (typeof slug !== "string" || slug !== name) {
    throw new Error("a known_hosts file is named for a machine's slug");
  }
  return { dir: playerOneStatePath("machines", KNOWN_HOSTS_DIRNAME), file: slug };
}
