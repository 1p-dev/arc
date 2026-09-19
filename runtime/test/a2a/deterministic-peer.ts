/**
 * The deterministic A2A peer, started beside an instance.
 *
 * The peer itself is `planning/a2a-agent-sharing/sdk-proof/peer.mjs` -- the one
 * the SDK proof runs -- and it stays there because `@a2a-js/sdk` is pinned in
 * that directory's `package.json` and lockfile. Section 01 owns whether the
 * runtime takes an A2A dependency for production; a harness must not settle
 * that by adding one to `runtime/package.json`, so this starts the peer as a
 * child process whose Node resolves the SDK from `sdk-proof/node_modules`.
 *
 * That boundary is not only bookkeeping: a real peer IS another process, and
 * `stop()` is the "peer down" fault the later scenarios need.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "../../src/utils.js";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const peerDir = path.join(repoRoot, "planning", "a2a-agent-sharing", "sdk-proof");
const peerEntry = path.join(peerDir, "peer-process.mjs");

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 3_000;

/** One scripted reply, by the turn it answers. `turn` counts messages received. */
export type PeerScriptStep = {
  text: string;
  /** Default `completed`. `input-required` leaves the task open for an answer. */
  state?: "completed" | "input-required" | "failed" | "rejected" | "auth-required";
  /** Return the caller's binary parts as an artifact over SSE. */
  echoFiles?: boolean;
};

export type PeerReceivedMessage = {
  messageId?: string;
  taskId?: string;
  contextId?: string;
  parts?: unknown[];
  [key: string]: unknown;
};

export type DeterministicPeer = {
  /** The peer's base URL; its card is at `<url>/.well-known/agent-card.json`. */
  url: string;
  child: ChildProcessWithoutNullStreams;
  /** What the peer has been sent, oldest first. */
  received: () => Promise<PeerReceivedMessage[]>;
  stop: () => Promise<void>;
};

/**
 * `sdk-proof` installs its own dependencies and is not part of any workspace,
 * so a missing tree is a setup step the caller skipped, not a bug. Say which.
 */
function assertPeerInstalled(): void {
  if (!fsSync.existsSync(peerEntry)) {
    throw new Error(`the A2A peer fixture is missing at ${peerEntry}`);
  }
  if (!fsSync.existsSync(path.join(peerDir, "node_modules", "@a2a-js", "sdk"))) {
    throw new Error(
      `@a2a-js/sdk is not installed for the peer fixture. Run:\n  cd ${peerDir} && npm ci --ignore-scripts --no-audit --no-fund`,
    );
  }
}

export async function startDeterministicPeer(options?: {
  script?: PeerScriptStep[];
  name?: string;
  startTimeoutMs?: number;
}): Promise<DeterministicPeer> {
  assertPeerInstalled();
  const child = spawn(
    process.execPath,
    [
      peerEntry,
      "--script",
      JSON.stringify(options?.script ?? []),
      "--name",
      options?.name ?? "A2A harness peer",
    ],
    { cwd: peerDir, stdio: ["ignore", "pipe", "pipe"] },
  ) as ChildProcessWithoutNullStreams;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const stderr: string[] = [];
  child.stderr.on("data", (chunk: string) => stderr.push(chunk));

  // The peer binds an ephemeral port and prints its URL as its first line,
  // which is the only way to learn it.
  let buffered = "";
  let url: string | undefined;
  const urlReady = new Promise<string>((resolve, reject) => {
    const onData = (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline < 0) {
        return;
      }
      child.stdout.off("data", onData);
      try {
        resolve(String(JSON.parse(buffered.slice(0, newline)).url));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`peer exited before listening (code=${String(code)})\n${stderr.join("")}`)));
  });

  try {
    url = await Promise.race([
      urlReady,
      sleep(options?.startTimeoutMs ?? START_TIMEOUT_MS).then(() => {
        throw new Error(`peer did not report a URL in time\n${stderr.join("")}`);
      }),
    ]);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }

  const stop = async () => {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        if (child.exitCode !== null) {
          resolve(true);
          return;
        }
        child.once("exit", () => resolve(true));
      }),
      sleep(STOP_TIMEOUT_MS).then(() => false),
    ]);
    if (!exited && child.exitCode === null && !child.killed) {
      child.kill("SIGKILL");
    }
  };

  return {
    url,
    child,
    received: async () => {
      const response = await fetch(`${url}/__control/received`);
      if (!response.ok) {
        throw new Error(`peer control read failed: ${response.status}`);
      }
      return ((await response.json()) as { received?: PeerReceivedMessage[] }).received ?? [];
    },
    stop,
  };
}
