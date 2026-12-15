/**
 * Files of Arc's for a harness on a paired computer, written there before its session starts (lane L): the settings
 * home a session routed through Arc's endpoint reads (Codex's `CODEX_HOME`, Kimi Code's `KIMI_CODE_HOME`), the same
 * files Arc writes for it on this installation. They go in `~/.player-one/harnesses/<harness>/<folder>` in
 * the home of the account Sidekick runs as, a folder of Arc's beside the agents' own folders (`remote-home.ts`); the
 * person's own harness homes are never written.
 *
 * No file holds a secret: a session's endpoint key is in its process's environment, which the files name. A short
 * Node process on the computer writes them (`computer-node-script.ts`): its command line holds a fixed script, the
 * harness's id and the folder's name, each checked here first; the files go on its stdin. On the computer each folder
 * is made owner-only and refused when it is a link or another account's, and each file is written to a fresh name and
 * renamed over its target, so a link left at the target is replaced, not followed. A harness that runs there as the
 * same account could still swap a folder between the check and the write; it would gain nothing it cannot already do
 * as that account (every harness that reads these runs without a sandbox there), which the comment on
 * `checkHarnessComputer` covers.
 */

import { posixHostOver } from "./place/posix.js";
import type { PlaceHelperHost } from "./place/types.js";
import { HarnessRequestError } from "./request-error.js";
import type { AcpTransport } from "./transport.js";

/** Where, under the account's home, Arc's folders for harnesses are. */
export const REMOTE_HARNESSES_FOLDER = [".player-one", "harnesses"] as const;

const HARNESS = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
/** One to three plain names: `arc-mcp`, `arc-endpoint`, `arc-endpoint/openai`. */
const FOLDER = /^[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63}){0,2}$/u;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_FILES = 16;
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_ANSWER_BYTES = 4096;

/**
 * Reads `[{ name, content }]` from stdin, writes each into `<home>/.player-one/harnesses/<harness>/<folder>`,
 * and prints that folder's real path. Every folder on the way is the account's own, owner-only, and no link.
 */
const SCRIPT = [
  "const path = require('node:path');",
  "const fs = require('node:fs');",
  "const crypto = require('node:crypto');",
  "const [harness, folder] = process.argv.slice(1);",
  "const files = JSON.parse(fs.readFileSync(0, 'utf8'));",
  `const dir = path.join(require('node:os').homedir(), ${REMOTE_HARNESSES_FOLDER.map((part) => JSON.stringify(part)).join(", ")}, harness, ...folder.split('/'));`,
  "const parts = path.relative(require('node:os').homedir(), dir).split(path.sep);",
  "let at = require('node:os').homedir();",
  "for (const part of parts) {",
  "  at = path.join(at, part);",
  "  try { fs.mkdirSync(at, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }",
  "  const st = fs.lstatSync(at);",
  "  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()) throw new Error('not a folder of this account: ' + part);",
  "  fs.chmodSync(at, 0o700);",
  "}",
  "for (const file of files) {",
  "  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(file.name)) throw new Error('a file is named by itself');",
  "  const target = path.join(dir, file.name);",
  "  const draft = path.join(dir, '.' + file.name + '.' + crypto.randomUUID());",
  "  fs.writeFileSync(draft, file.content, { mode: 0o600, flag: 'wx' });",
  "  fs.renameSync(draft, target);",
  "}",
  "process.stdout.write(fs.realpathSync(dir));",
].join("\n");

/** Writes `files` into Arc's folder `folder` for `harness` on the computer `transport` reaches; answers its path there. */
export async function writeRemoteHarnessFolder(params: {
  transport: AcpTransport;
  /** The computer's place, whose run and paths are used; a POSIX one over `transport` when left out. */
  place?: PlaceHelperHost;
  harness: string;
  folder: string;
  files: Readonly<Record<string, string>>;
  timeoutMs?: number;
}): Promise<string> {
  if (!HARNESS.test(params.harness) || !FOLDER.test(params.folder) || params.folder.split("/").includes("..")) {
    throw new Error(`"${params.harness}/${params.folder}" is not a folder Arc writes on a computer.`);
  }
  const entries = Object.entries(params.files);
  if (entries.length > MAX_FILES || entries.some(([name]) => !FILE.test(name))) {
    throw new Error("A file Arc writes on a computer is named by itself, and there are at most 16 of them.");
  }
  const input = Buffer.from(JSON.stringify(entries.map(([name, content]) => ({ name, content }))), "utf8");
  if (input.byteLength > MAX_INPUT_BYTES) {
    throw new Error("The files Arc writes on a computer are at most 4 MiB together.");
  }
  const place = params.place ?? posixHostOver(params.transport);
  const { code, answer, stderr } = await place.run(
    { script: SCRIPT, args: [params.harness, params.folder] },
    {
      input,
      maxAnswerBytes: MAX_ANSWER_BYTES,
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    },
  );
  const written = answer.trim();
  const { sep } = place.paths;
  // The folder is named with `/` on the wire, whatever the computer's separator.
  const expected = `${sep}${[...REMOTE_HARNESSES_FOLDER, params.harness, ...params.folder.split("/")].join(sep)}`;
  if (code !== 0 || !place.paths.isAbsolute(written) || !written.endsWith(expected)) {
    throw new HarnessRequestError(
      `Arc's files for ${params.harness} could not be written on that computer (exit ${code ?? "none"}).`,
      { cause: undefined, ...(stderr ? { stderr } : {}) },
    );
  }
  return written;
}
