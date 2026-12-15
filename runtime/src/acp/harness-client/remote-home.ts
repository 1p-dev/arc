/**
 * A harness agent's own folder on a paired computer, where every session of it starts there (plan `harness-agents`,
 * decision 4): `~/.player-one/agents/<agentId>` in the home of the account Sidekick runs as, made the first time and
 * its absolute path read back. A Sidekick stream starts a process only in a folder that exists, and the gateway does
 * not know that account's home, so a short process on the computer makes the folder and says where it is.
 *
 * Its command line holds a fixed script and the agent's id, nothing else: no secret, no model text, no person's text
 * (lane E's review, item 13). The id is checked before it goes, so no path can be made of it.
 */

import { posixHostOver } from "./place/posix.js";
import type { PlaceHelperHost } from "./place/types.js";
import { HarnessRequestError } from "./request-error.js";
import type { AcpTransport } from "./transport.js";

/** The folder, under the account's home, that holds every harness agent's own folder on that computer. */
export const REMOTE_AGENTS_FOLDER = [".player-one", "agents"] as const;

/** An agent id as session keys spell it: a slug, never a path. */
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const MAX_ANSWER_BYTES = 4096;

/** Concurrent in-flight lookups keyed by `(nodeId, agentId)` so resuming sessions share one setup stream. */
const inFlight = new Map<string, Promise<string>>();

const inFlightKey = (nodeId: string, agentId: string) => `${nodeId}\u0000${agentId}`;

/** Makes `<home>/.player-one/agents/<id>` owner-only and prints its absolute path. */
const SCRIPT = [
  "const path = require('node:path');",
  "const fs = require('node:fs');",
  `const dir = path.join(require('node:os').homedir(), ${REMOTE_AGENTS_FOLDER.map((part) => JSON.stringify(part)).join(", ")}, process.argv[1]);`,
  "fs.mkdirSync(dir, { recursive: true, mode: 0o700 });",
  "process.stdout.write(fs.realpathSync(dir));",
].join(" ");

async function runEnsureRemoteAgentHome(params: {
  transport: AcpTransport;
  place?: PlaceHelperHost;
  agentId: string;
  timeoutMs?: number;
}): Promise<string> {
  const place = params.place ?? posixHostOver(params.transport);
  const { code, answer, stderr } = await place.run(
    { script: SCRIPT, args: [params.agentId] },
    { maxAnswerBytes: MAX_ANSWER_BYTES, ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}) },
  );
  const home = answer.trim();
  const { sep } = place.paths;
  if (
    code !== 0 ||
    !place.paths.isAbsolute(home) ||
    !home.endsWith(`${sep}${[...REMOTE_AGENTS_FOLDER, params.agentId].join(sep)}`)
  ) {
    throw new HarnessRequestError(
      `The agent's folder could not be made on that computer (exit ${code ?? "none"}). Is Node.js installed there for the account Sidekick runs as?`,
      { cause: undefined, ...(stderr ? { stderr } : {}) },
    );
  }
  return home;
}

/**
 * The agent's own folder on the computer `transport` reaches: made when it is not there, by its absolute path.
 * When `nodeId` is given, concurrent calls for the same `(nodeId, agentId)` share one in-flight stream; every waiter
 * receives the outcome (including a failure), and neither result nor failure stays cached once it settles.
 */
export async function ensureRemoteAgentHome(params: {
  transport: AcpTransport;
  /** The computer's place, whose run and paths are used; a POSIX one over `transport` when left out. */
  place?: PlaceHelperHost;
  /** The computer's node id: deduplicates concurrent in-flight calls per `(nodeId, agentId)`. */
  nodeId?: string;
  agentId: string;
  timeoutMs?: number;
}): Promise<string> {
  if (!AGENT_ID.test(params.agentId)) {
    throw new Error(`"${params.agentId}" is not an agent id a folder can be made for.`);
  }
  if (!params.nodeId) {
    return await runEnsureRemoteAgentHome(params);
  }
  const key = inFlightKey(params.nodeId, params.agentId);
  const existing = inFlight.get(key);
  if (existing) {
    return await existing;
  }
  const pending = runEnsureRemoteAgentHome(params);
  inFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    if (inFlight.get(key) === pending) {
      inFlight.delete(key);
    }
  }
}

export function resetRemoteAgentHomeInFlightForTests(): void {
  inFlight.clear();
}
