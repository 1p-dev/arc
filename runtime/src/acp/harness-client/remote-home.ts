/**
 * A harness agent's own folder on a paired computer, where every session of it starts there (plan `harness-agents`,
 * decision 4): `~/.player-one/agents/<agentId>` in the home of the account Sidekick runs as, made the first time and
 * its absolute path read back. A Sidekick stream starts a process only in a folder that exists, and the gateway does
 * not know that account's home, so a short process on the computer makes the folder and says where it is.
 *
 * Its command line holds a fixed script and the agent's id, nothing else: no secret, no model text, no person's text
 * (lane E's review, item 13). The id is checked before it goes, so no path can be made of it.
 */

import { HarnessRequestError } from "./connection.js";
import type { AcpTransport } from "./transport.js";

/** The folder, under the account's home, that holds every harness agent's own folder on that computer. */
export const REMOTE_AGENTS_FOLDER = [".player-one", "agents"] as const;

/** An agent id as session keys spell it: a slug, never a path. */
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

const HOME_TIMEOUT_MS = 60_000;
const MAX_ANSWER_BYTES = 4096;

/** Makes `<home>/.player-one/agents/<id>` owner-only and prints its absolute path. */
const SCRIPT = [
  "const path = require('node:path');",
  "const fs = require('node:fs');",
  `const dir = path.join(require('node:os').homedir(), ${REMOTE_AGENTS_FOLDER.map((part) => JSON.stringify(part)).join(", ")}, process.argv[1]);`,
  "fs.mkdirSync(dir, { recursive: true, mode: 0o700 });",
  "process.stdout.write(fs.realpathSync(dir));",
].join(" ");

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("the computer answered with more than a folder's path");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The agent's own folder on the computer `transport` reaches: made when it is not there, by its absolute path. */
export async function ensureRemoteAgentHome(params: {
  transport: AcpTransport;
  agentId: string;
  timeoutMs?: number;
}): Promise<string> {
  if (!AGENT_ID.test(params.agentId)) {
    throw new Error(`"${params.agentId}" is not an agent id a folder can be made for.`);
  }
  const channel = await params.transport.open({
    command: "node",
    args: ["-e", SCRIPT, params.agentId],
    env: {},
    cwd: "/",
  });
  const timer = setTimeout(() => void channel.stop(), params.timeoutMs ?? HOME_TIMEOUT_MS);
  try {
    await channel.stdin.close().catch(() => {});
    const [answer, code] = await Promise.all([readAll(channel.stdout), channel.exited]);
    const home = answer.trim();
    if (code !== 0 || !home.startsWith("/") || !home.endsWith(`/${REMOTE_AGENTS_FOLDER.join("/")}/${params.agentId}`)) {
      const stderr = channel.stderrTail?.().trim();
      throw new HarnessRequestError(
        `The agent's folder could not be made on that computer (exit ${code ?? "none"}). Is Node.js installed there for the account Sidekick runs as?`,
        { cause: undefined, ...(stderr ? { stderr } : {}) },
      );
    }
    return home;
  } finally {
    clearTimeout(timer);
    await channel.stop().catch(() => {});
  }
}
