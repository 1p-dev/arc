/**
 * An agent's own harness homes on the paired computer it runs on, deleted with the agent (lane T, 22 Nov 2026): Arc's
 * folder for a harness there (`~/.player-one/harnesses/<harness>/arc-endpoint`, `remote-folder.ts`) holds one folder
 * per agent for a harness that keeps a home per agent (Gemini CLI's `agentHome`), with what the harness kept there
 * (its memory, extensions and sessions). Left behind, a new agent of the id on that computer would be handed it.
 *
 * Not the agent's own folder there (`~/.player-one/agents/<id>`, `remote-home.ts`): that is where its work is, as its
 * workspace is on this installation, and a delete does not take a person's work from their own computer.
 *
 * A short Node process on the computer does it, its command line a fixed script and checked names only. Every folder
 * on the way must be a folder this account owns and no link, as the script that writes these folders requires
 * (`remote-folder.ts`); a home that is a folder must be the account's own too. A link in the home's place is removed
 * as a link.
 *
 * Accepted, and why: the delete is a check by path then an act by path (`lstat`, then `rmSync` recursive), so a process
 * that swaps a folder in the home for a link between the two, or while `rmSync` walks it, can steer the delete. Node
 * offers a script no held-descriptor walk (no `openat` or `unlinkat` on a folder it holds), so the gateway side's
 * `pinned-tree.ts` cannot be used there. And the only process that can make the swap runs as this same account, the
 * one Sidekick and the harness run as, which can already delete anything the delete could be steered to: there is no
 * boundary on that computer for the race to cross. The ownership checks keep the delete out of folders another
 * account owns.
 */

import { posixHostOver } from "./place/posix.js";
import type { PlaceHelperHost } from "./place/types.js";
import { REMOTE_HARNESSES_FOLDER } from "./remote-folder.js";
import { HarnessRequestError } from "./request-error.js";
import { REMOTE_ENDPOINT_FOLDER } from "./session-facts.js";
import type { AcpTransport } from "./transport.js";

const HARNESS = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_ANSWER_BYTES = 4096;

/**
 * Removes `<home>/.player-one/harnesses/<harness>/arc-endpoint/<folder>` for each pair it is given, and prints the
 * harnesses whose home it removed as JSON. A folder on the way that is a link, not a folder, or another account's, and
 * a home folder that is another account's, refuse.
 */
const SCRIPT = [
  "const path = require('node:path');",
  "const fs = require('node:fs');",
  "const home = require('node:os').homedir();",
  "const pairs = process.argv.slice(1);",
  "const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;",
  "const mine = (st) => uid === undefined || st.uid === uid;",
  "const removed = [];",
  "for (let i = 0; i + 1 < pairs.length; i += 2) {",
  "  const harness = pairs[i];",
  "  const folder = pairs[i + 1];",
  `  const parts = [${REMOTE_HARNESSES_FOLDER.map((part) => JSON.stringify(part)).join(", ")}, harness, ${JSON.stringify(REMOTE_ENDPOINT_FOLDER)}];`,
  "  let at = home;",
  "  let there = true;",
  "  for (const part of parts) {",
  "    at = path.join(at, part);",
  "    let st;",
  "    try { st = fs.lstatSync(at); } catch (error) { if (error.code === 'ENOENT') { there = false; break; } throw error; }",
  "    if (!st.isDirectory() || st.isSymbolicLink() || !mine(st)) throw new Error('not a folder of this account: ' + part);",
  "  }",
  "  if (!there) continue;",
  "  const target = path.join(at, folder);",
  "  let st;",
  "  try { st = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }",
  "  if (st.isDirectory() && !st.isSymbolicLink()) {",
  "    if (!mine(st)) throw new Error('not a folder of this account: ' + folder);",
  "    fs.rmSync(target, { recursive: true, force: true });",
  "  } else fs.unlinkSync(target);",
  "  removed.push(harness);",
  "}",
  "process.stdout.write(JSON.stringify(removed));",
].join("\n");

export type RemoteAgentHome = { harness: string; folder: string };

/** Deletes the homes on the computer `transport` reaches; answers the harnesses whose home was there and went. */
export async function removeRemoteHarnessAgentHomes(params: {
  transport: AcpTransport;
  /** The computer's place, whose run is used; a POSIX one over `transport` when left out. */
  place?: PlaceHelperHost;
  homes: readonly RemoteAgentHome[];
  timeoutMs?: number;
}): Promise<string[]> {
  if (params.homes.length === 0) {
    return [];
  }
  for (const home of params.homes) {
    if (!HARNESS.test(home.harness) || !FOLDER.test(home.folder) || home.folder.includes("..")) {
      throw new Error(`${JSON.stringify(home.folder)} is not one folder of ${JSON.stringify(home.harness)}'s homes.`);
    }
  }
  const { code, answer, stderr } = await (params.place ?? posixHostOver(params.transport)).run(
    { script: SCRIPT, args: params.homes.flatMap((home) => [home.harness, home.folder]) },
    { maxAnswerBytes: MAX_ANSWER_BYTES, ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}) },
  );
  let removed: unknown;
  try {
    removed = JSON.parse(answer);
  } catch {
    removed = undefined;
  }
  if (code !== 0 || !Array.isArray(removed) || !removed.every((entry) => typeof entry === "string")) {
    throw new HarnessRequestError(
      `The agent's harness homes on that computer could not be removed (exit ${code ?? "none"}).`,
      { cause: undefined, ...(stderr ? { stderr } : {}) },
    );
  }
  return removed;
}
