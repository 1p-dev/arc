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
 * That boundary is not only bookkeeping: a real peer IS another process, which
 * makes `stop()` the "peer down" fault and `restart()` the "peer came back"
 * one. What a restart does to a conversation is the SDK proof's to state
 * (`sdk.test.mjs`), because only that side can hold a real A2A client.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sleep } from "../../src/utils.js";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
const peerDir = path.join(repoRoot, "planning", "a2a-agent-sharing", "sdk-proof");
const peerEntry = path.join(peerDir, "peer-process.mjs");

const START_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 3_000;
const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 100;

/** The peer as it is spawned here: stdin ignored, stdout and stderr piped. Nothing writes to it. */
type PeerChild = ChildProcessByStdio<null, Readable, Readable>;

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
  readonly url: string;
  /** The port it holds, so a restart can come back to the same address. */
  readonly port: number;
  readonly child: PeerChild;
  /** What the peer has been sent since it last started, oldest first. */
  received: () => Promise<PeerReceivedMessage[]>;
  /**
   * Stop and come back at the same URL, optionally on a new script.
   *
   * The address survives; nothing else does. The task store is in memory, so
   * every task and every context the peer knew is gone, and `received()` starts
   * empty again.
   */
  restart: (options?: { script?: PeerScriptStep[] }) => Promise<void>;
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

async function spawnPeer(params: {
  script: PeerScriptStep[];
  name: string;
  port: number;
  startTimeoutMs: number;
}): Promise<{ child: PeerChild; url: string }> {
  const child = spawn(
    process.execPath,
    [peerEntry, "--script", JSON.stringify(params.script), "--name", params.name, "--port", String(params.port)],
    { cwd: peerDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const stderr: string[] = [];
  child.stderr.on("data", (chunk: string) => stderr.push(chunk));

  // The peer prints its URL as its first line, which is the only way to learn
  // an ephemeral port.
  let buffered = "";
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
    child.once("exit", (code) =>
      reject(new Error(`peer exited before listening (code=${String(code)})\n${stderr.join("")}`)),
    );
  });

  let url: string;
  try {
    url = await Promise.race([
      urlReady,
      sleep(params.startTimeoutMs).then((): never => {
        throw new Error(`peer did not report a URL in time\n${stderr.join("")}`);
      }),
    ]);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }

  // Poll the card until it answers. On a restart at the same address the first
  // request can fail on a keep-alive socket pooled to the DEAD process -- a
  // `TypeError: fetch failed` that is nothing to do with the new one. Absorbing
  // it here keeps that out of every caller.
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const ok = await fetch(`${url}/.well-known/agent-card.json`)
      .then((response) => response.ok)
      .catch(() => false);
    if (ok) {
      break;
    }
    if (Date.now() >= deadline) {
      child.kill("SIGKILL");
      throw new Error(`peer never served its card at ${url}\n${stderr.join("")}`);
    }
    await sleep(READY_POLL_MS);
  }
  return { child, url };
}

async function stopPeerProcess(child: PeerChild): Promise<void> {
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
  // `child.killed` only says a signal was sent, so it must not guard this.
  if (!exited && child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), sleep(STOP_TIMEOUT_MS)]);
  }
}

export async function startDeterministicPeer(options?: {
  script?: PeerScriptStep[];
  name?: string;
  /** Come up on a known port; 0, the default, takes an ephemeral one. */
  port?: number;
  startTimeoutMs?: number;
}): Promise<DeterministicPeer> {
  assertPeerInstalled();
  const name = options?.name ?? "A2A harness peer";
  const startTimeoutMs = options?.startTimeoutMs ?? START_TIMEOUT_MS;
  let script = options?.script ?? [];
  let current = await spawnPeer({ script, name, port: options?.port ?? 0, startTimeoutMs });
  const port = Number.parseInt(new URL(current.url).port, 10);

  const peer: DeterministicPeer = {
    get url() {
      return current.url;
    },
    port,
    get child() {
      return current.child;
    },
    received: async () => {
      const response = await fetch(`${current.url}/__control/received`);
      if (!response.ok) {
        throw new Error(`peer control read failed: ${response.status}`);
      }
      return ((await response.json()) as { received?: PeerReceivedMessage[] }).received ?? [];
    },
    restart: async (restartOptions) => {
      await stopPeerProcess(current.child);
      script = restartOptions?.script ?? script;
      current = await spawnPeer({ script, name, port, startTimeoutMs });
    },
    stop: async () => {
      await stopPeerProcess(current.child);
    },
  };
  return peer;
}
