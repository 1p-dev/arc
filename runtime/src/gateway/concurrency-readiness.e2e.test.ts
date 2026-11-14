/**
 * The 0.3.193 and 0.3.194 shakedown readings, as a lane.
 *
 * Both event-loop blocks that shipped through a green battery -- 9182 ms on
 * 0.3.193 and 10628 ms on 0.3.194 -- were seen only by a PERSON driving
 * concurrent turns on a tenant while polling the readiness probe. Nothing in
 * the battery had that shape, so nothing in the battery could have caught
 * either one. This file is that shape.
 *
 * THE SHAPE, from the 0.3.194 reading 3 (partial-shakedown-194): six
 * `chat.send` turns fired at once to six sessions, one
 * `session_index.setProject` inside the window, `/readyz` polled every 250 ms,
 * and the gateway's own `[event-loop] blocked for Nms` lines collected. The
 * criteria are that reading's:
 *
 *   - the longest single loop block in the window is under 2000 ms
 *   - no readiness probe takes over 1000 ms (the kubelet's probe timeout)
 *   - all six turns complete (on the tenant three clients could not finish a
 *     WebSocket handshake while the loop was stopped, and the shakedown read
 *     that as three silent RPC failures)
 *
 * THE MECHANISM, from the same reading: the block was ONE macrotask -- the
 * resource monitor's sampling tick, which emitted a pressure change, whose
 * governor reconcile and pressure alert each wrote a system notice to the
 * operator's main session SYNCHRONOUSLY, and `SessionManager.open` parses the
 * whole transcript. So this file also drives one real pressure change into the
 * burst, against a main session whose transcript is tens of megabytes.
 *
 * WHAT IS REAL HERE. The gateway is the real one (`startGatewayServer`, full
 * boot: the resource monitor, the governor, the notice subscribers and the
 * event-loop monitor all start). The turns are real turns over real HTTP to a
 * real model server: the env-gated `player-one-test-harness` provider, whose loopback
 * server the runtime starts and registers itself. The loop-block numbers are
 * the gateway's own, read from its log the way the shakedown read the tenant's.
 * The readiness probe runs on a WORKER THREAD, so a blocked main loop delays
 * its answer exactly as it delays a kubelet's.
 *
 * NOT the dev-fake provider, which was the first choice and cannot serve a turn
 * in process: its credential is the inline `models.providers.player-one-dev-fake.apiKey`,
 * and the runner reaches `resolveApiKeyForProvider` without a config carrying
 * it, so every turn dies at `No API key found for provider "player-one-dev-fake"` and
 * settles anyway. The harness provider has a first-class case in that same
 * resolver (`model-auth.ts`, TEST_HARNESS_PROVIDER_ID) and needs no credential
 * wiring at all. The `modelCalls` assertion below exists because of that hour:
 * six turns that never reached a model settle exactly like six that did.
 *
 * WHAT IS NOT. The memory READING that trips the pressure state is injected
 * (this box has no cgroup memory limit, so no threshold can trip: see
 * `resource-pressure.ts`, a null fraction is always "ok"). Everything
 * downstream of the reading -- the tracker, the alert tracker, the emit, the
 * governor reconcile, the notice subscribers, the transcript write -- is real.
 * And there is no cold page cache here, which on the tenant was five sixths of
 * the 10628 ms; the fixture is sized so the parse alone is over budget.
 */

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { TEST_HARNESS_PROVIDER_ID, testHarnessOrigin } from "../agents/test-harness/catalog.js";
import { ensureTestHarnessServerStarted, stopTestHarnessServer } from "../agents/test-harness/registry.js";
import type { TestHarnessStep } from "../agents/test-harness/scenario.js";
import { isMinimalTestGateway, MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { importChats } from "../chat-catalog/store.js";
import type { ChatImportEntry } from "../chat-catalog/types.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions.js";
import type { CgroupReader } from "../infra/resource-cgroup.js";
import { startResourceMonitor, type ResourceMonitor } from "../infra/resource-monitor.js";
import { resetLogger } from "../logging/logger.js";
import { resolveOrchestrationDbPath } from "../player-one-db/orchestration-store.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { getActivePluginRegistry, getActivePluginRegistryKey, setActivePluginRegistry } from "../plugins/runtime.js";
import { captureEnv } from "../test-utils/env.js";
import type { GatewayClient } from "./client.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const MB = 1024 * 1024;
const GIB = 1024 ** 3;

const AGENT_ID = "dev";
/** The model every turn here runs on: the agents' default, which the operator allows (beforeAll). */
const HARNESS_MODEL = `${TEST_HARNESS_PROVIDER_ID}/chat-128k`;
const MAIN_SESSION_KEY = `agent:${AGENT_ID}:main`;
const BURST_SESSION_KEYS = [1, 2, 3, 4, 5, 6].map((n) => `agent:${AGENT_ID}:burst-${n}`);
/**
 * The 0.3.196 case queues its turns on the MAIN session, whose transcript is the
 * 96 MB fixture. The tenant's block was on `agent:main:dashboard:...` -- a
 * long-lived chat -- and a turn on a long transcript pays a synchronous
 * whole-file load inside its lane task (`[turn-timing] session-load`). Queueing
 * on a fresh empty session measures the concatenation with nothing to
 * concatenate: it ran green on the defect (blocks [], 2026-09-06), which is
 * exactly the "control that cannot fail" this file exists to refuse.
 */
const QUEUE_SESSION_KEY = MAIN_SESSION_KEY;

/**
 * The reading-3 criteria, in the units the shakedown measured them in -- and
 * scaled by the repo's runner dial, which is 1 on the dev box, the deploy hosts
 * and anybody's laptop, so the numbers a developer sees are exactly the
 * tenant's. The dial exists because the hosted 4-vCPU runners measure 2.5x the
 * dev box on the same sha (`test/helpers/timeout-scale.ts`), and a block is CPU
 * work: an unscaled budget on a slower machine invents reds no code caused,
 * which is the failure that scale was measured to remove. The margin the lane
 * actually ran with is printed either way, so a run creeping towards its
 * ceiling is visible before it crosses it.
 */
const MAX_LOOP_BLOCK_MS = scaleTestTimeout(2_000);
/**
 * The BURST case does not use the block ceiling above -- it asserts the probe
 * and nothing else. The two clauses measure the same thing at different
 * thresholds (a probe issued just before a block waits the whole block out), so
 * any block between 1000 and 2000 ms passed one and failed the other by
 * construction, which is how that case came to fail twice on 0.3.196 evidence
 * while the block it was guarding was 1244 ms and 952 ms. The remaining cases
 * keep it because their blocks are the reading, not a proxy for one.
 */
const MAX_PROBE_MS = scaleTestTimeout(1_000);
const PROBE_EVERY_MS = 250;

/**
 * The main transcript's size.
 *
 * Not a guess and not the tenant's actual file: it is the size at which the
 * DEFECT is plainly over budget on a box with a warm page cache. Pre-fix, one
 * notice cost two full parses of this file and the tick wrote two notices, so
 * four parses landed in one macrotask; measured on the dev box that is 3-4
 * seconds at 96 MB, against the 2000 ms criterion. Post-fix the write reads the
 * transcript's two ENDS and never parses the middle, so the same fixture costs
 * single-digit milliseconds and the number below does not affect the green
 * path at all. Sizing it to make the old defect visible is the point: a guard
 * that cannot fail on the code it was written for is not a guard.
 */
const TRANSCRIPT_BYTES = 96 * MB;

/**
 * The 0.3.195 shape, in its own numbers.
 *
 * That shakedown's `session_index.setProject` answered in 3420-7226 ms with an
 * `[event-loop] blocked` warning of comparable size on the very next line, on
 * all eight of the run's calls -- every one of them on a chat created seconds
 * earlier with NO transcript at all, against an index of 5742 rows. So neither
 * transcript size nor the 194 mechanism explains it, and the case above cannot
 * catch it: it moves the main chat, whose transcript is the fixture.
 *
 * What does explain it is the last thing the handler does. The move publishes a
 * domain event, and the bus's first INLINE sink writes it to
 * `orchestration.db` -- a store another PROCESS can hold the WAL writer lock on
 * (a CLI invocation, a sandboxed runtime principal, the container preflight).
 * On the pragma that write was a sleep-retry loop on the event-loop thread. So
 * the fixture here is a real cross-process lock holder, and the index is sized
 * to the tenant's so nothing about the reading is smaller than what shipped.
 */
const INDEX_ROWS = 5_788;
const ROWS_ON_PROJECT = 398;
const LOCK_HOLD_MS = 3_000;

/** A cold full boot in a cold worker measured 98s on the dev box (2026-09-06). */
const BOOT_BUDGET_MS = scaleTestTimeout(600_000);

/**
 * The first handshake. The default is 10 s, which a warm worker meets in
 * milliseconds. A cold one (a fresh runner, no transform cache) compiles the
 * connect path on that first call, after a full boot that has just spent its
 * time on the same cores: it failed `gateway connect timeout` on the v4.0.25
 * release battery and on a cold runner at the same sha, then passed warm, twice.
 */
const CONNECT_BUDGET_MS = scaleTestTimeout(60_000);
const CASE_BUDGET_MS = scaleTestTimeout(300_000);

// ── The readiness prober ────────────────────────────────────────────────────

type ProbeSample = { latencyMs: number; status: number; error: string | null };

/**
 * A worker thread, because the point of the probe is that it is OUTSIDE the
 * loop under test. An interval on the main thread cannot even be DISPATCHED
 * while that loop is blocked: its callbacks pile up and then all fire at once
 * with a fresh `Date.now()` each, so every sample reads fast and the instrument
 * reports the opposite of what happened. The kubelet is a different process;
 * this is the nearest honest thing to it that a suite can hold.
 */
const PROBE_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const http = require("node:http");
const { port, probePath, everyMs, timeoutMs } = workerData;
const samples = [];

function probe() {
  const startedAt = Date.now();
  let settled = false;
  const done = (status, error) => {
    if (settled) return;
    settled = true;
    samples.push({ latencyMs: Date.now() - startedAt, status, error: error || null });
  };
  const req = http.request(
    { host: "127.0.0.1", port, path: probePath, method: "GET", agent: false },
    (res) => {
      res.resume();
      res.on("end", () => done(res.statusCode || 0, null));
    },
  );
  req.setTimeout(timeoutMs, () => req.destroy(new Error("probe timeout")));
  req.on("error", (err) => done(0, String((err && err.message) || err)));
  req.end();
}

const handle = setInterval(probe, everyMs);
probe();

parentPort.on("message", (msg) => {
  if (msg !== "stop") return;
  clearInterval(handle);
  // One grace interval so a probe still in flight is counted, not dropped.
  setTimeout(() => parentPort.postMessage(samples), 500);
});
`;

type ReadinessProbe = { stop: () => Promise<ProbeSample[]> };

function startReadinessProbe(port: number): ReadinessProbe {
  const worker = new Worker(PROBE_WORKER_SOURCE, {
    eval: true,
    workerData: {
      port,
      probePath: "/readyz",
      everyMs: PROBE_EVERY_MS,
      // Deliberately far above the 1000 ms criterion: a request capped at the
      // criterion reports 1000 ms for every block, whatever its size, which is
      // how the tenant capture came back with "max 1003.3 ms" for a ten-second
      // stall. Let it run and record the truth.
      timeoutMs: 30_000,
    },
  });
  worker.unref();
  return {
    stop: () =>
      new Promise<ProbeSample[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("probe worker did not report")), 30_000);
        worker.once("message", (samples: ProbeSample[]) => {
          clearTimeout(timer);
          void worker.terminate();
          resolve(samples);
        });
        worker.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        worker.postMessage("stop");
      }),
  };
}

// ── The gateway's own loop-block lines ──────────────────────────────────────

/**
 * `infra/event-loop-monitor.ts` writes `[event-loop] blocked for Nms` at warn
 * level, which the file logger records as JSON. Reading them back from the log
 * is exactly how the two shakedowns measured the blocks, so the number this
 * lane reports and the number a tenant reading reports are the same quantity
 * computed by the same code -- not a second implementation that could agree
 * with the wrong thing.
 */
const BLOCK_LINE = /\[event-loop\] blocked for (\d+)ms[^"]*/g;

function readBlocksSince(
  logFile: string,
  offsetBytes: number,
): {
  blocks: number[];
  /** The warning lines themselves, which now name the busiest lane of the window. */
  lines: string[];
  nextOffset: number;
} {
  let content = "";
  let nextOffset = offsetBytes;
  try {
    const size = fs.statSync(logFile).size;
    if (size > offsetBytes) {
      const fd = fs.openSync(logFile, "r");
      try {
        const buffer = Buffer.alloc(size - offsetBytes);
        fs.readSync(fd, buffer, 0, buffer.length, offsetBytes);
        content = buffer.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
      nextOffset = size;
    }
  } catch {
    return { blocks: [], lines: [], nextOffset };
  }
  const blocks: number[] = [];
  const lines: string[] = [];
  BLOCK_LINE.lastIndex = 0;
  for (const match of content.matchAll(BLOCK_LINE)) {
    blocks.push(Number(match[1]));
    lines.push(match[0]);
  }
  return { blocks, lines, nextOffset };
}

/**
 * Take `orchestration.db`'s WAL writer lock from a SEPARATE PROCESS.
 *
 * Separate, because the write under test is synchronous: a second connection in
 * this process could never release its lock while the thread sat inside the
 * pragma's wait, so the case would deadlock and prove the opposite of what it
 * claims. Returns once the lock is genuinely taken, never on a promise the
 * child has not honoured.
 */
async function holdOrchestrationWriteLock(holdMs: number): Promise<ChildProcess> {
  const file = resolveOrchestrationDbPath();
  const marker = `${file}.e2e-locked`;
  try {
    fs.rmSync(marker, { force: true });
  } catch {
    // best effort
  }
  const source = `
    const { DatabaseSync } = require("node:sqlite");
    const fs = require("node:fs");
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("CREATE TABLE IF NOT EXISTS lock_probe (k TEXT PRIMARY KEY);");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("INSERT OR REPLACE INTO lock_probe (k) VALUES ('held');");
    fs.writeFileSync(${JSON.stringify(marker)}, "held");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
    db.exec("COMMIT;");
    db.close();
  `;
  const child = spawn(process.execPath, ["-e", source], { stdio: "ignore" });
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(marker)) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("the orchestration lock holder never took its lock");
    }
    if (child.exitCode !== null) {
      throw new Error(`the orchestration lock holder exited early (${child.exitCode})`);
    }
    await idle(20);
  }
  return child;
}

function logSize(logFile: string): number {
  try {
    return fs.statSync(logFile).size;
  } catch {
    return 0;
  }
}

// ── The transcript fixture ──────────────────────────────────────────────────

/**
 * Grow a REAL transcript, written by a real turn, to `targetBytes` by chaining
 * entries onto its last one. Growing the real file rather than fabricating a
 * whole one keeps pi's header, its id shapes and its parent chain exactly as
 * the runtime wrote them, so `SessionManager.open` treats it as the tenant's --
 * flushed, assistant-bearing, no migration. The entry bodies are the 194
 * lane's: one ~880-byte text block per entry, alternating roles.
 */
function growTranscript(file: string, targetBytes: number): { entriesAdded: number; bytes: number } {
  const existing = fs.readFileSync(file, "utf8");
  const lines = existing.split("\n").filter((line) => line.trim().length > 0);
  let parentId: string | null = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const entry = JSON.parse(lines[i]) as { id?: unknown; type?: unknown };
      if (entry.type !== "session" && typeof entry.id === "string") {
        parentId = entry.id;
        break;
      }
    } catch {
      // a partially written tail line is not a parent
    }
  }

  const handle = fs.openSync(file, "a");
  let written = fs.statSync(file).size;
  let entriesAdded = 0;
  try {
    let block = "";
    while (written < targetBytes) {
      entriesAdded += 1;
      const id = `f${entriesAdded.toString(16).padStart(7, "0")}`;
      const line = `${JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: new Date(entriesAdded * 1000).toISOString(),
        message: {
          role: entriesAdded % 2 === 0 ? "assistant" : "user",
          content: [{ type: "text", text: "x".repeat(880) }],
        },
      })}\n`;
      parentId = id;
      block += line;
      written += Buffer.byteLength(line);
      if (block.length > 4 * MB) {
        fs.writeSync(handle, block);
        block = "";
      }
    }
    if (block) {
      fs.writeSync(handle, block);
    }
  } finally {
    fs.closeSync(handle);
  }
  return { entriesAdded, bytes: fs.statSync(file).size };
}

/** The one transcript in the agent's sessions directory, newest first. */
function findMainTranscript(agentId: string): string {
  const dir = resolveSessionTranscriptsDirForAgent(agentId);
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name))
    .map((file) => ({ file, mtimeMs: fs.statSync(file).mtimeMs }))
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs);
  if (candidates.length === 0) {
    throw new Error(`no transcript in ${dir}`);
  }
  return candidates[0].file;
}

// ── The injected memory reading ─────────────────────────────────────────────

/**
 * A container sitting at 78% of a 4 GiB limit: over the default `elevated`
 * threshold (0.75) and under `high` (0.85), so the first tick moves the state
 * ok -> elevated and fires exactly one notify action. Deliberately not over
 * `critical`, which would open a guard chat with the main agent.
 */
function readerAtElevated(): CgroupReader {
  let usageUsec = 0;
  return {
    cgroupMode: "v2",
    readMemory: () => ({
      currentBytes: Math.round(0.78 * 4 * GIB),
      workingSetBytes: Math.round(0.78 * 4 * GIB),
      limitBytes: 4 * GIB,
      anonBytes: null,
      fileBytes: null,
      peakBytes: null,
      oomKillCount: null,
    }),
    readMemoryPressure: () => null,
    readMemoryEnvelope: () => ({ nodeTotalBytes: null, nodeAvailableBytes: null, requestBytes: null }),
    readCpu: () => {
      usageUsec += 100_000;
      return { usageUsec, throttledUsec: 0, cpuLimit: 4 };
    },
    listProcesses: () => [],
  } as unknown as CgroupReader;
}

// ── The suite ───────────────────────────────────────────────────────────────

function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The margin, not just the verdict. A lane row that says "green" says nothing
 * about how close the run came to the criteria it was written for, and the
 * point of this one is that 1914 ms at 0.3.190 was already most of the way to
 * 9182 ms at 0.3.193.
 *
 * Written to fd 1 rather than through `console.log`, because vitest buffers a
 * file's console output and prints it only when the file FAILS -- measured
 * three ways on this config, including with `--silent=false`. A number that
 * appears only on a red run is not a margin anybody reads.
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

/** A port nothing holds right now, for the harness server to bind. */
async function pickFreePort(): Promise<number> {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const address = probe.address();
    if (!address || typeof address === "string") {
      throw new Error("could not pick a free port");
    }
    return address.port;
  } finally {
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }
}

function waitUntilListening(server: Server): Promise<void> {
  if (server.listening) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
}

/**
 * The worst garbage-collection pause in a window.
 *
 * The lane counters answer "which queued task held the loop"; they cannot answer
 * for anything that is not a lane task, and the block this case has left names
 * no lane at all. A major GC over the 96 MB fixture's parsed entries is the
 * obvious candidate, and V8 will say so: `PerformanceObserver` on the `gc` entry
 * type reports each pause with its duration and kind, and a GC pause is a stop
 * of the whole thread, indistinguishable from a synchronous parse to every
 * instrument in this file.
 */
function startGcObserver(): { stop: () => { worstMs: number; totalMs: number; count: number } } {
  let worstMs = 0;
  let totalMs = 0;
  let count = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      count += 1;
      totalMs += entry.duration;
      if (entry.duration > worstMs) {
        worstMs = entry.duration;
      }
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  return {
    stop() {
      observer.disconnect();
      return { worstMs: Math.round(worstMs), totalMs: Math.round(totalMs), count };
    },
  };
}

/** Occupy the loop for `ms`, the way a synchronous parse does. */
function blockLoop(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // deliberately spinning
  }
}

describe("gateway under a concurrent-turn burst", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tempHome: string;
  let logFile: string;
  let client: GatewayClient;
  let gatewayPort: number;
  let closeGateway: (() => Promise<void>) | null = null;
  /** The plugin registry the gateway booted with, and its key (see the beforeEach below). */
  let gatewayPluginRegistry: PluginRegistry | null = null;
  let gatewayPluginRegistryKey: string | null = null;
  let transcriptFile = "";
  let transcriptBytes = 0;
  /**
   * Wire calls the harness server actually served. A turn that fails before the
   * model -- no credential, no route -- still settles, and the burst would then
   * be six fast refusals wearing the shape of six turns. Counted here and
   * asserted, because nothing else in the case can tell the difference. It was
   * not hypothetical: the first build of this file ran a whole green burst on
   * six turns that never reached a model.
   */
  let modelRequests = 0;

  beforeAll(async () => {
    envSnapshot = captureEnv([
      "HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_GATEWAY_TOKEN",
      "PLAYER_ONE_SKIP_CHANNELS",
      "PLAYER_ONE_SKIP_GMAIL_WATCHER",
      "PLAYER_ONE_SKIP_CRON",
      "PLAYER_ONE_SKIP_CANVAS_HOST",
      "PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER",
      "PLAYER_ONE_TEST_HARNESS_PROVIDER",
      "PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT",
      "PLAYER_ONE_TEST_FILE_LOG",
      MINIMAL_TEST_GATEWAY_ENV,
    ]);

    tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), "player-one-concurrency-home-"));
    process.env.HOME = tempHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    // The whole point is the systems the minimal boot skips -- the resource
    // monitor, the governor, the notice subscribers, the lag monitor. An
    // explicit off, and asserted below, because a silently minimal boot would
    // measure the opposite of what this file is for.
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
    // Under vitest the file log defaults to silent, and the log is where the
    // gateway's own block lines are.
    process.env.PLAYER_ONE_TEST_FILE_LOG = "1";

    // The harness provider registers itself into the model registry and starts
    // its own loopback server; nothing about it goes in the config, and its
    // credential is the inert one `model-auth.ts` hands out by name.
    process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
    process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(await pickFreePort());
    const harness = ensureTestHarnessServerStarted();
    if (!harness) {
      throw new Error("the test harness provider did not start");
    }
    harness.server.on("request", () => {
      modelRequests += 1;
    });
    await waitUntilListening(harness.server);

    const token = `concurrency-${process.pid}`;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;

    const workspaceDir = path.join(tempHome, "player-one");
    await fsp.mkdir(workspaceDir, { recursive: true });
    const configDir = path.join(tempHome, ".1p");
    await fsp.mkdir(configDir, { recursive: true });
    logFile = path.join(tempHome, "gateway.log");
    const configPath = path.join(configDir, "1p.json");

    const cfg = {
      agents: {
        list: [{ id: AGENT_ID }],
        defaults: {
          workspace: workspaceDir,
          model: { primary: HARNESS_MODEL },
        },
      },
      // warn, so the file carries the block warnings and little else.
      // warn, so the file carries the block warnings and little else. Raising it
      // to info does NOT give you the lines around a block: the turn-timing and
      // phase lines this runtime prints go to the console, not to this file, so
      // there is nothing here to bracket a block with. Tried, measured, recorded
      // so the next person does not spend a run finding out.
      logging: { level: "warn", file: logFile },
      gateway: { auth: { token } },
    };

    // The logger resolves its settings ONCE and caches them, and anything that
    // logged earlier in this worker cached "silent" (the vitest default). Put
    // the config where it will be read, then drop the cache, so the first line
    // the boot writes resolves against the settings above.
    await fsp.writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    resetLogger();

    const started = await startGatewayWithClient({
      cfg,
      configPath,
      token,
      clientDisplayName: "vitest-concurrency",
      connectTimeoutMs: CONNECT_BUDGET_MS,
    });
    client = started.client;
    gatewayPort = started.port;
    closeGateway = async () => {
      await disconnectGatewayClient(started.client);
      await started.server.close({ reason: "concurrency lane complete" });
    };

    expect(isMinimalTestGateway()).toBe(false);
    // The harness is never used by itself (canon/fixture-providers.ts), so a default that names it routes nowhere and
    // no turn here would reach a model. The operator turns its model on, as for any model kept out of automatic use.
    await client.request("routing.model.setSwitch", { kind: "chat", modelKey: HARNESS_MODEL, switch: "always" });
    gatewayPluginRegistry = getActivePluginRegistry();
    gatewayPluginRegistryKey = getActivePluginRegistryKey();
    expect(gatewayPluginRegistryKey, "the gateway activated its plugin registry").not.toBeNull();

    // One turn on the main session, which creates its transcript, and pays the
    // worker's first-turn cost (module graph, prompt build, provider warm-up)
    // OUTSIDE the window the burst measures.
    await sendTurn(client, MAIN_SESSION_KEY, "warm-up");
    transcriptFile = findMainTranscript(AGENT_ID);
    transcriptBytes = growTranscript(transcriptFile, TRANSCRIPT_BYTES).bytes;
  }, BOOT_BUDGET_MS);

  afterAll(async () => {
    try {
      if (closeGateway) {
        await closeGateway();
      }
    } finally {
      await stopTestHarnessServer();
      if (tempHome) {
        await fsp.rm(tempHome, { recursive: true, force: true, maxRetries: 120, retryDelay: 500 });
      }
      envSnapshot?.restore();
    }
  }, BOOT_BUDGET_MS);

  /**
   * Put the running gateway's plugin registry back before every case.
   *
   * The cases share ONE gateway, booted in `beforeAll`, but the runtime's
   * global test setup (`test/setup.ts`) swaps the active plugin registry for its
   * stub after every test and clears the registry key. For a unit test that is
   * hygiene; here it tears the registry out from under a gateway that is still
   * serving. The next turn then finds no key, and `ensureRuntimePluginsLoaded`
   * loads every plugin again inside that turn: 80 plugins from TypeScript
   * through jiti, 23 to 30 s of CPU on a hosted runner, which is the whole of
   * the block the queued case reported from 2026-09-25 (#843). No gateway can
   * get there in production, since nothing outside a test clears the key.
   *
   * The reset is as old as this file. It cost nothing while the warm-up turn
   * loaded every provider plugin through the same jiti loader, which left the
   * modules compiled for the reload. #824 scoped those loads to the providers a
   * turn can use (b4449f2ab, 37531fab7), and the compile cost moved into the
   * cases: a 13.8 s block in the burst case at b4449f2ab, and this case's 22 to
   * 30 s from 37531fab7 on (bisected on CI, 2026-09-25).
   */
  beforeEach(() => {
    if (gatewayPluginRegistry && getActivePluginRegistryKey() !== gatewayPluginRegistryKey) {
      setActivePluginRegistry(gatewayPluginRegistry, gatewayPluginRegistryKey ?? undefined);
    }
  });

  async function sendTurn(gatewayClient: GatewayClient, sessionKey: string, runId: string): Promise<string> {
    const ack = await gatewayClient.request<{ runId?: string; status?: string }>("chat.send", {
      sessionKey,
      message: "hello",
      idempotencyKey: runId,
    });
    expect(ack?.status, `chat.send ${sessionKey}`).toBe("started");
    const settled = await gatewayClient.request<{ status?: string; waitExpired?: boolean }>(
      "agent.wait",
      { runId, timeoutMs: 120_000 },
      { timeoutMs: 180_000 },
    );
    // waitExpired false, so a pass is never a disguised sleep.
    expect(settled?.waitExpired, `agent.wait ${runId} expired`).toBe(false);
    return String(settled?.status);
  }

  it(
    "six concurrent turns, a project move and a pressure notice leave the loop and /readyz answering",
    { timeout: CASE_BUDGET_MS },
    async () => {
      // The fixture is load-bearing: without it the notice path is cheap
      // whatever the code does, and the case would pass on the defect.
      expect(transcriptBytes).toBeGreaterThan(TRANSCRIPT_BYTES - MB);

      const project = await client.request<{ project?: { id?: string } }>("project.create", {
        name: `burst-${Date.now()}`,
      });
      const projectId = project?.project?.id;
      expect(typeof projectId).toBe("string");

      const logOffset = logSize(logFile);
      const modelRequestsBefore = modelRequests;
      const gc = startGcObserver();
      const probe = startReadinessProbe(gatewayPort);
      let monitor: ResourceMonitor | null = null;
      let samples: ProbeSample[] = [];
      let turnStatuses: string[] = [];

      try {
        // Let the probe establish a baseline before anything is asked of the
        // gateway, so a slow sample cannot be the probe's own start-up.
        await idle(1_000);

        // THE BURST. Nothing is awaited until all of it is in flight.
        const turns = BURST_SESSION_KEYS.map((sessionKey, index) =>
          sendTurn(client, sessionKey, `burst-${Date.now()}-${index}`),
        );
        const moved = client.request<{ ok?: boolean }>("session_index.setProject", {
          sessionKey: MAIN_SESSION_KEY,
          projectId,
        });

        // ...and the 194 mechanism, inside the window: a second monitor with an
        // injected reading. Its emits reach the notice subscribers the boot
        // installed, because the monitor's subscriber registry is one global
        // singleton. The first tick fires immediately.
        monitor = startResourceMonitor({
          reader: readerAtElevated(),
          markerPath: path.join(tempHome, "pressure-marker.json"),
        });

        turnStatuses = await Promise.all(turns);
        await moved;

        // The notice is queued on the main session's lane, so it lands after
        // the turns it was raised beside. Wait for the transcript to carry it:
        // a case that asserted on the loop without proving the notice ran would
        // pass on a mechanism that never fired.
        await waitForPressureNotice(transcriptFile, 60_000);
      } finally {
        monitor?.stop();
        samples = await probe.stop();
      }
      const gcPauses = gc.stop();

      const { blocks, lines } = readBlocksSince(logFile, logOffset);
      const slowProbes = samples.filter((sample) => sample.latencyMs > MAX_PROBE_MS);
      const failedProbes = samples.filter((sample) => sample.status === 0);
      const modelCalls = modelRequests - modelRequestsBefore;
      const evidence = JSON.stringify({
        blocks,
        probes: samples.length,
        worstProbeMs: Math.max(0, ...samples.map((sample) => sample.latencyMs)),
        modelCalls,
      });

      report(`[concurrency] transcript=${Math.round(transcriptBytes / MB)}MB ${evidence}`);
      // The warning lines in full: since `command-queue.ts` keeps per-lane task
      // time, each one names the busiest lane of the window it blocked in, which
      // is the difference between "something held the loop" and a suspect.
      for (const line of lines) {
        report(`[concurrency]   ${line}`);
      }
      report(`[concurrency]   gc: worst=${gcPauses.worstMs}ms total=${gcPauses.totalMs}ms count=${gcPauses.count}`);

      // The probe ran at all: an empty sample set would make both probe
      // assertions vacuous. Since 93d0935e9 and e4f684338 the whole burst can
      // finish inside three seconds, which at 250 ms is a dozen samples, so
      // the floor is a handful, not dozens.
      expect(samples.length, `probe samples (${evidence})`).toBeGreaterThan(4);

      expect(turnStatuses, "the six turns").toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
      // ...and they were turns, not refusals wearing the shape of turns.
      expect(modelCalls, `wire calls the harness server served (${evidence})`).toBeGreaterThanOrEqual(6);
      expect(
        failedProbes.map((sample) => sample.error),
        `readiness probes that never answered (${evidence})`,
      ).toEqual([]);
      // ONE criterion, and it is the tenant's: the readiness probe. That is what
      // the kubelet times out on, what the shakedown counted, and what took the
      // pod out of service. A separate block clause beside it was redundant and
      // worse than redundant -- a probe issued just before a block waits the
      // whole block out, so the two measure the same thing at different
      // thresholds, and this case failed twice on 0.3.196 evidence with a block
      // of 1244 ms and 952 ms passing a 2000 ms clause while their probes of
      // 1156 ms and 1008 ms failed a 1000 ms one. The blocks are still reported
      // in `evidence` on every run, pass or fail, because they are how you find
      // out WHY a probe was slow.
      expect(
        slowProbes.map((sample) => sample.latencyMs),
        `readiness probes over ${MAX_PROBE_MS}ms (${evidence})`,
      ).toEqual([]);
    },
  );

  it(
    "a project move on a chat with no transcript, at index scale, with another process on the store",
    { timeout: CASE_BUDGET_MS },
    async () => {
      // Index at tenant scale. Written straight into the catalogue rather than
      // through 5,788 RPCs: the gateway is in this process, so it is the same
      // connection the handler will read.
      const seeded: ChatImportEntry[] = [];
      for (let index = 0; index < INDEX_ROWS; index += 1) {
        const stamp = new Date(Date.UTC(2026, 6, 29) + index * 60_000).toISOString();
        seeded.push({
          sessionKey: `agent:${AGENT_ID}:scale-${index}`,
          sessionId: `scale-${index}`,
          agentId: AGENT_ID,
          title: `scale ${index}`,
          messageCount: 4,
          lastTextAt: stamp,
          createdAt: stamp,
          updatedAt: stamp,
        });
      }
      importChats(seeded);

      const project = await client.request<{ project?: { id?: string } }>("project.create", {
        name: `no-transcript-${Date.now()}`,
      });
      const projectId = project?.project?.id;
      expect(typeof projectId).toBe("string");
      await client.request("session_index.setProjects", {
        sessionKeys: seeded.slice(0, ROWS_ON_PROJECT).map((entry) => entry.sessionKey),
        projectId,
      });

      // The chat that moves: created by the RPC, exactly as the shakedown's
      // were, so it has a store entry, a session id and a transcript holding
      // nothing but its header.
      const created = await client.request<{ key?: string; sessionId?: string }>("sessions.create", {
        agentId: AGENT_ID,
        label: "no transcript",
      });
      const sessionKey = String(created?.key ?? "");
      const sessionId = String(created?.sessionId ?? "");
      expect(sessionKey).not.toBe("");
      const transcriptPath = path.join(resolveSessionTranscriptsDirForAgent(AGENT_ID), `${sessionId}.jsonl`);
      // Load-bearing, and it corrects the shakedown's own reading: the tenant's
      // calls were described as having "no transcript at all", and in fact
      // `sessions.create` binds a session generation, which lays down the
      // header. Either way there is no CONVERSATION in it, so neither transcript
      // size nor the 0.3.194 parse can be what costs seconds here -- and without
      // this assertion the case would be the one above wearing a different name.
      const transcriptBody = fs.existsSync(transcriptPath) ? fs.readFileSync(transcriptPath, "utf8") : "";
      expect(transcriptBody.length, `a fresh chat's transcript (${transcriptPath})`).toBeLessThan(4096);
      expect(transcriptBody).not.toContain('"type":"message"');

      const logOffset = logSize(logFile);
      const probe = startReadinessProbe(gatewayPort);
      let holder: ChildProcess | null = null;
      let samples: ProbeSample[] = [];
      let spentMs = 0;
      let moved: { ok?: boolean } | undefined;

      try {
        await idle(1_000);
        holder = await holdOrchestrationWriteLock(LOCK_HOLD_MS);
        const startedAt = Date.now();
        moved = await client.request<{ ok?: boolean }>("session_index.setProject", { sessionKey, projectId });
        spentMs = Date.now() - startedAt;
        // Stay in the window until the holder has let go, so the probe covers
        // the whole contention and not just the answer.
        await idle(LOCK_HOLD_MS);
      } finally {
        holder?.kill();
        samples = await probe.stop();
      }

      const { blocks } = readBlocksSince(logFile, logOffset);
      const worstBlockMs = blocks.length > 0 ? Math.max(...blocks) : 0;
      const slowProbes = samples.filter((sample) => sample.latencyMs > MAX_PROBE_MS);
      const failedProbes = samples.filter((sample) => sample.status === 0);
      const evidence = JSON.stringify({
        spentMs,
        blocks,
        probes: samples.length,
        worstProbeMs: Math.max(0, ...samples.map((sample) => sample.latencyMs)),
      });

      report(`[concurrency] no-transcript move, index=${INDEX_ROWS} ${evidence}`);

      expect(samples.length, `probe samples (${evidence})`).toBeGreaterThan(4);
      expect(moved?.ok, `the move (${evidence})`).toBe(true);
      // The response no longer spans the contention: on the tenant it was
      // 3420-7226 ms against a 5000 ms pragma.
      expect(spentMs, `session_index.setProject response (${evidence})`).toBeLessThan(MAX_PROBE_MS);
      expect(
        failedProbes.map((sample) => sample.error),
        `readiness probes that never answered (${evidence})`,
      ).toEqual([]);
      expect(
        slowProbes.map((sample) => sample.latencyMs),
        `readiness probes over ${MAX_PROBE_MS}ms (${evidence})`,
      ).toEqual([]);
      expect(worstBlockMs, `longest event-loop block (${evidence})`).toBeLessThan(MAX_LOOP_BLOCK_MS);
    },
  );

  it(
    "four turns queued on one session lane drain without summing into one block",
    { timeout: CASE_BUDGET_MS },
    async () => {
      // THE 0.3.196 SHAPE, read off `runfull.log` rather than off the summary.
      //
      //   16:54:06.567  run end: the 106 s turn releases the lane
      //   16:54:06.907  lane wait exceeded: waitedMs=95664 queueAhead=3
      //   16:54:09.496  lane wait exceeded: waitedMs=77129 queueAhead=2
      //   16:54:11.454  lane wait exceeded: waitedMs=65036 queueAhead=1
      //   16:54:15.497  lane wait exceeded: waitedMs=46584 queueAhead=0
      //   16:54:17.937  [event-loop] blocked for 11023ms
      //
      // 11023 ms back from 17.937 lands on the first of those lines, and all
      // four were emitted while the lag monitor's 200 ms interval could not
      // run: they are one macrotask. `command-queue.ts` dequeues at the top of
      // `pump()` and calls `pump()` again from the completion continuation of
      // the task it just ran -- a MICROTASK -- so N queued tasks put their
      // synchronous prefixes end to end and the loop sees their SUM. The
      // tenant's four prefixes were 2589 / 1958 / 4043 / 2440 ms.
      //
      // Everything here is the real thing: real turns, a real model server, the
      // real lane. The hold is scripted on the harness provider (one slow step,
      // then fast ones), which is how a long turn is held open without a real
      // model taking two minutes over it.
      const holdMs = 8_000;
      await putHarnessScenario(QUEUE_SESSION_KEY, [
        { type: "text", text: "holding the lane", delayMs: holdMs },
        { type: "text", text: "queued 1" },
        { type: "text", text: "queued 2" },
        { type: "text", text: "queued 3" },
        { type: "text", text: "queued 4" },
      ]);

      const logOffset = logSize(logFile);
      const probe = startReadinessProbe(gatewayPort);
      let samples: ProbeSample[] = [];
      let statuses: string[] = [];

      try {
        await idle(1_000);

        const stamp = Date.now();
        const holding = sendTurn(client, QUEUE_SESSION_KEY, `hold-${stamp}`);
        // Long enough for the hold to be the lane's active task, short enough
        // that the four behind it are queued while it still runs.
        await idle(2_000);
        const queued = [1, 2, 3, 4].map((n) => sendTurn(client, QUEUE_SESSION_KEY, `queued-${stamp}-${n}`));

        statuses = await Promise.all([holding, ...queued]);
      } finally {
        samples = await probe.stop();
      }

      const { blocks, lines } = readBlocksSince(logFile, logOffset);
      const worstBlockMs = blocks.length > 0 ? Math.max(...blocks) : 0;
      const slowProbes = samples.filter((sample) => sample.latencyMs > MAX_PROBE_MS);
      const failedProbes = samples.filter((sample) => sample.status === 0);
      // The 0.3.197 half of this case. Five turns on the 96 MB transcript is
      // five session loads, and a session load used to be
      // `SessionManager.open`: a whole-file read and `JSON.parse` in pi's
      // constructor, synchronous, inside the turn's own lane task. The 0.3.196
      // budget above bounds what the QUEUE sums to and can do nothing about one
      // task's own prefix, which is why the tenant's worst block was
      // `session:agent:main:main (1 task(s), 12948ms)` with `queueAhead=0`.
      //
      // A TRIPWIRE, AND SAY SO. The clause below is not the proof of that fix,
      // because this fixture does not currently reach it: measured on
      // 2026-09-07, the burst case above moves the main chat into a project, and
      // the next `chat.send` to `agent:dev:main` starts a FRESH chat, so these
      // five turns run on a new 5 KB transcript while the 96 MB one sits
      // untouched (same mtime before and after, and a new transcript file
      // appears). The comment at QUEUE_SESSION_KEY claims these turns pay a
      // whole-file session load; they do not, and have not since the burst case
      // learnt to move the chat.
      //
      // The proof of the fix is the unit guard with its control
      // (`sessions/session-manager-open.test.ts`, `agents/session-file-repair.test.ts`).
      // This clause costs nothing, needs no fixture of its own, and fires the day
      // a turn here does open a long transcript: since
      // `sessions/session-manager-open.ts` names its own outcome to the
      // loop-holder window, a whole-file load is over the monitor's 200 ms
      // threshold at this size and every block line in the window says so.
      const sessionLoadBlocks = lines.filter((line) => line.includes("session-load:whole-file"));
      const evidence = JSON.stringify({
        blocks,
        probes: samples.length,
        worstProbeMs: Math.max(0, ...samples.map((sample) => sample.latencyMs)),
      });

      report(`[concurrency] queued lane, 1 holding + 4 queued ${evidence}`);
      for (const line of lines) {
        report(`[concurrency]   ${line}`);
      }

      expect(samples.length, `probe samples (${evidence})`).toBeGreaterThan(12);
      expect(statuses, "the held turn and the four queued behind it").toEqual(["ok", "ok", "ok", "ok", "ok"]);
      expect(sessionLoadBlocks, `blocks charged to a whole-file session load (${evidence})`).toEqual([]);
      expect(
        failedProbes.map((sample) => sample.error),
        `readiness probes that never answered (${evidence})`,
      ).toEqual([]);
      expect(
        slowProbes.map((sample) => sample.latencyMs),
        `readiness probes over ${MAX_PROBE_MS}ms (${evidence})`,
      ).toEqual([]);
      expect(worstBlockMs, `longest event-loop block (${evidence})`).toBeLessThan(MAX_LOOP_BLOCK_MS);
    },
  );

  it("the two instruments catch a block that is put in front of them", { timeout: CASE_BUDGET_MS }, async () => {
    // The control for the case above, and it is not optional: "no block over
    // the ceiling and no probe over the ceiling" is exactly what a broken
    // collector and a dead prober report. A deliberate spin has to show up in
    // BOTH instruments -- and it is sized FROM the criteria, so it stays a
    // control on a runner where the dial has moved them.
    const spinMs = MAX_PROBE_MS + 500;
    const logOffset = logSize(logFile);
    const probe = startReadinessProbe(gatewayPort);
    let samples: ProbeSample[] = [];
    try {
      await idle(1_000);
      blockLoop(spinMs);
      // The lag monitor samples at 200 ms and the probe at 250 ms; give both
      // room to record and report.
      await idle(2_000);
    } finally {
      samples = await probe.stop();
    }

    const { blocks } = readBlocksSince(logFile, logOffset);
    const slow = samples.filter((sample) => sample.latencyMs > MAX_PROBE_MS);
    report(`[concurrency] control spin=${spinMs}ms blocks=${JSON.stringify(blocks)} slowProbes=${slow.length}`);
    expect(Math.max(0, ...blocks), `the lag monitor's own line for a ${spinMs}ms spin`).toBeGreaterThan(spinMs - 500);
    expect(slow.length, `readiness probes delayed past ${MAX_PROBE_MS}ms by that spin`).toBeGreaterThan(0);
  });
});

/** Poll the transcript's tail for the pressure notice the burst raised. */
async function waitForPressureNotice(file: string, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const tailBytes = 256 * 1024;
  while (Date.now() < deadline) {
    try {
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - tailBytes);
      const fd = fs.openSync(file, "r");
      try {
        const buffer = Buffer.alloc(size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        if (buffer.toString("utf8").includes("Memory pressure elevated")) {
          return;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // the file is being appended to; try again
    }
    await idle(500);
  }
  throw new Error("the pressure notice never reached the main transcript");
}

/**
 * Script the harness provider for one session key.
 *
 * The runtime stamps `x-player-one-harness-session` with the session KEY
 * (`test-harness/stream-wrapper.ts`), so a scenario posted under that key is
 * claimed step by step by that session's turns, in order.
 */
async function putHarnessScenario(sessionKey: string, steps: TestHarnessStep[]): Promise<void> {
  const response = await fetch(`${testHarnessOrigin()}/control/scenarios/${encodeURIComponent(sessionKey)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  if (response.status !== 201) {
    throw new Error(`the harness refused the scenario: ${response.status} ${await response.text()}`);
  }
}
