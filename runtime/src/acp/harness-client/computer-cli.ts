/**
 * Where a harness's own CLI is on a paired computer, for a harness set up by hand there (`install.computerPaths.posix`,
 * Antigravity CLI's `agy`). Sidekick starts a process in its own environment, whose PATH need not hold the folder the
 * maker's installer used: Google's puts `agy` in `~/.local/bin`, which a service's PATH lacks (T-4f7c2a9e0b13, 26 Nov
 * 2026: "the process did not start: No such file or directory (os error 2)"). So Arc never launches it by its bare name
 * there: it finds it once per computer and launches it by the absolute path it found.
 *
 * The look is one short process, as the account Sidekick runs as: `/bin/sh` with a fixed script, the binary's name and
 * the definition's paths under the home, nothing else (`computer-node-script.ts`). It answers the first of those paths
 * that is an executable file, else what `command -v` finds in a login shell (bash's when there is one, else sh's), which
 * reads the profile that puts `~/.local/bin` on the PATH. The path found is kept per computer until a launch by it fails
 * to start, when it is looked for once more.
 */

import path from "node:path";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { NodeProcessStreamError } from "../../infra/node-process-stream-call.js";
import { SIDEKICK_STREAM_SPAWN_FAILED } from "../../infra/sidekick-process-stream.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { posixHostOver } from "./place/posix.js";
import type { PlaceHelperHost, PlaceRunResult } from "./place/types.js";
import type { AcpTransport } from "./transport.js";

/** The shell the look runs in: by absolute path, since the PATH is what cannot be trusted. */
export const COMPUTER_CLI_SHELL = "/bin/sh";

/** Exit of the look when it found nothing. */
const NOT_FOUND = 3;
const MAX_ANSWER_BYTES = 4096;
const LOOK_TIMEOUT_MS = 20_000;

/** `$1` the binary, the rest paths under `$HOME`: the first executable one, else the login shell's `command -v`. */
export const COMPUTER_CLI_SCRIPT = [
  "bin=$1; shift",
  'for rel in "$@"; do',
  '  p="$HOME/$rel"',
  '  if [ -f "$p" ] && [ -x "$p" ]; then printf "%s" "$p"; exit 0; fi',
  "done",
  "if command -v bash >/dev/null 2>&1; then login=bash; else login=sh; fi",
  `found=$("$login" -lc 'command -v "$1"' sh "$bin" </dev/null 2>/dev/null | tail -n 1)`,
  'case "$found" in /*) if [ -f "$found" ] && [ -x "$found" ]; then printf "%s" "$found"; exit 0; fi;; esac',
  `exit ${NOT_FOUND}`,
].join("\n");

type Definition = Pick<HarnessDefinition, "displayName" | "install" | "setupSkill">;
export type ComputerCliWhere = {
  transport: AcpTransport;
  /** The computer's place, whose run is used; a POSIX one over `transport` when left out. */
  place?: PlaceHelperHost;
  computer: { nodeId: string; name: string };
};

const found = new Map<string, Promise<string>>();

const keyOf = (nodeId: string, binary: string) => `${nodeId}\u0000${binary}`;

/** Whether the harness is launched by a path Arc finds on the computer; every other harness's launch is unchanged. */
export function harnessCliIsFoundOnComputer(definition: Pick<HarnessDefinition, "install">): boolean {
  return (definition.install.computerPaths?.posix?.length ?? 0) > 0;
}

/** Whether a launch failed because the computer could not start the process at all (no such file, say). */
export function isComputerSpawnFailure(error: unknown): boolean {
  return error instanceof NodeProcessStreamError && error.code === SIDEKICK_STREAM_SPAWN_FAILED;
}

function notInstalled(definition: Definition, computer: string): AcpRuntimeError {
  const folders = [
    ...new Set((definition.install.computerPaths?.posix ?? []).map((rel) => `~/${path.posix.dirname(rel)}`)),
  ];
  const skill = definition.setupSkill ? `; the ${definition.setupSkill} skill installs it` : "";
  return new AcpRuntimeError(
    "ACP_SESSION_INIT_FAILED",
    `${definition.displayName} is not installed for the account Sidekick runs as on ${computer} (looked in ${folders.join(", ")} and the login PATH)${skill}.`,
  );
}

async function look(definition: Definition, where: ComputerCliWhere): Promise<string> {
  const { binary } = definition.install;
  let result: PlaceRunResult;
  try {
    result = await (where.place ?? posixHostOver(where.transport)).run(
      {
        argv: [
          COMPUTER_CLI_SHELL,
          "-c",
          COMPUTER_CLI_SCRIPT,
          "sh",
          binary,
          ...(definition.install.computerPaths?.posix ?? []),
        ],
      },
      { maxAnswerBytes: MAX_ANSWER_BYTES, timeoutMs: LOOK_TIMEOUT_MS },
    );
  } catch (error) {
    // No POSIX shell there (a Windows computer): the computer resolves the bare name itself, as before.
    if (isComputerSpawnFailure(error)) {
      return binary;
    }
    throw error;
  }
  const answer = result.answer;
  if (result.code === NOT_FOUND) {
    throw notInstalled(definition, where.computer.name);
  }
  if (
    result.code !== 0 ||
    !answer.startsWith("/") ||
    ["\n", "\r", "\u0000"].some((character) => answer.includes(character)) ||
    path.posix.basename(answer) !== binary
  ) {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `Arc could not find ${definition.displayName} on ${where.computer.name} (exit ${result.code ?? "none"}).`,
    );
  }
  return answer;
}

/** The harness's CLI on the computer, by absolute path: found the first time, then the one found. */
export async function findComputerCli(definition: Definition, where: ComputerCliWhere): Promise<string> {
  const key = keyOf(where.computer.nodeId, definition.install.binary);
  let pending = found.get(key);
  if (!pending) {
    const looking = look(definition, where);
    pending = looking;
    found.set(key, looking);
    // A look that failed is not kept: the next start looks again (the person may have installed it since).
    looking.catch(() => {
      if (found.get(key) === looking) {
        found.delete(key);
      }
    });
  }
  return await pending;
}

/** Forgets the path found on that computer, so the next launch looks again. */
export function forgetComputerCli(nodeId: string, binary: string): void {
  found.delete(keyOf(nodeId, binary));
}

/**
 * Runs `use` with the CLI's path on the computer; when the computer could not start it there, the path is looked for
 * once more and `use` runs once more with what was found.
 */
export async function withComputerCli<T>(
  definition: Definition,
  where: ComputerCliWhere,
  use: (command: string) => Promise<T>,
): Promise<T> {
  try {
    return await use(await findComputerCli(definition, where));
  } catch (error) {
    if (!isComputerSpawnFailure(error)) {
      throw error;
    }
    forgetComputerCli(where.computer.nodeId, definition.install.binary);
    return await use(await findComputerCli(definition, where));
  }
}

export function resetComputerCliForTests(): void {
  found.clear();
}
