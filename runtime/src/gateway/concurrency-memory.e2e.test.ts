/**
 * What a concurrent burst HOLDS, as a lane.
 *
 * On 2026-09-06 the 0.3.195 shakedown of tenant-1a2b3c4e took the tenant pod out
 * for five minutes: the kubelet evicted it for node memory pressure with
 * `Container player-one was using 4426160Ki, request is 1536Mi`. The
 * container's own cgroup limit is 6 GiB and the node's allocatable memory is
 * 5.77 GiB, so the container was nowhere near a limit it can never reach; the
 * NODE ran out. The whole rise happened inside the 45 seconds of the burst --
 * 1534 MiB at 11:36:00Z, 4322 MiB at ~11:36:45Z -- and the driver's own six
 * in-pod CLI processes measured 2.62-2.70 GiB of it, so the gateway's share of
 * that rise was small. Small is not zero, and nothing anywhere measured it.
 *
 * `concurrency-readiness.e2e.test.ts` is the same shape measured for LATENCY:
 * the longest event-loop block and the readiness probe. This file is that
 * scenario measured for MEMORY, because a burst can leave the loop responsive
 * and still hold a gigabyte, and on a memory-capped container the second one is
 * what ends the instance.
 *
 * THE INSTRUMENT. Process RSS -- `process.memoryUsage.rss()`, which is
 * process-wide and reads the same in a worker as on the main thread -- sampled
 * every 100 ms from a WORKER THREAD, for the same reason the readiness probe
 * runs on one: an interval on the main thread cannot be dispatched while that
 * loop is blocked, so a burst that stops the loop for four seconds would be
 * sampled either side of its own peak. RSS rather than `heapUsed` because the
 * container is evicted on RSS and because this codebase has been wrong about
 * that distinction before: a gateway at 1.4 GB held 223 MB in JavaScript and
 * 941 MB in glibc's main arena (`gateway-rss-arena-high-water`).
 *
 * WHAT IS MEASURED. The RISE over the settled baseline taken immediately
 * before each case, not the absolute figure: absolute RSS carries the boot, the
 * fixture and every earlier case's high-water, which glibc does not hand back.
 * The rise is what one more concurrent burst costs an instance that is already
 * running.
 *
 * THE CONTROL IS NOT OPTIONAL, and it runs FIRST. "The burst held very little"
 * is exactly what a dead sampler reports, so one case retains 300 MB
 * deliberately and the same sampler has to see it -- against a freshly booted
 * process, because at three gigabytes the freed arena absorbs 300 MB of fresh
 * buffers without RSS moving at all. Every bound below is a measured number
 * with headroom, and the margin is printed on green runs as well as red.
 *
 * WHAT IT MEASURED, on the dev box, 2026-09-06: the tenant's whole burst shape
 * costs the gateway 16 to 23 MB, six concurrent moves reaching 96 MB of
 * transcript cost 10 MB, and the provider-copy capture on all six sessions adds
 * four. Against 2.6 GB for the six CLI processes that were firing them.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { ensureTestHarnessServerStarted, stopTestHarnessServer } from "../agents/test-harness/registry.js";
import { isMinimalTestGateway, MINIMAL_TEST_GATEWAY_ENV } from "../canon/test-gateway-mode.js";
import { resolveSessionTranscriptsDirForAgent } from "../config/sessions.js";
import { resetLogger } from "../logging/logger.js";
import { captureEnv } from "../test-utils/env.js";
import type { GatewayClient } from "./client.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const MB = 1024 * 1024;

const AGENT_ID = "dev";
/** The model every turn here runs on: the agents' default, which the operator allows (beforeAll). */
const HARNESS_MODEL = `${TEST_HARNESS_PROVIDER_ID}/chat-128k`;
const MAIN_SESSION_KEY = `agent:${AGENT_ID}:main`;
const BURST_SESSION_KEYS = [1, 2, 3, 4, 5, 6].map((n) => `agent:${AGENT_ID}:mem-burst-${n}`);
/**
 * A SECOND six, kept separate because a turn and a transcript read want
 * opposite fixtures. These are the ones grown large: a 16 MB transcript is far
 * past any context window, so a turn on one is a compaction failure and six of
 * them measure six failing turns rather than six turns (the first build of this
 * file did exactly that and read 677 MB of retries). The burst six stay
 * ordinary, which is also what the tenant's six were.
 */
const MOVE_SESSION_KEYS = [1, 2, 3, 4, 5, 6].map((n) => `agent:${AGENT_ID}:mem-move-${n}`);

/**
 * The main transcript, the readiness lane's fixture and for its reason: the
 * size at which a whole-file parse is plainly over budget. A notice written
 * against it is the one operation in the burst that touches a large file.
 */
const MAIN_TRANSCRIPT_BYTES = 96 * MB;

/**
 * Six SEPARATE large transcripts, because the tenant's six sessions were
 * separate files and a run that opens one big file proves nothing about six.
 * 16 MB each, 96 MB in total: enough that holding all six parsed at once would
 * be hundreds of megabytes and unmissable, small enough that the fixture is
 * seconds to write.
 */
const BURST_TRANSCRIPT_BYTES = 16 * MB;

/**
 * The bounds, set from measurement on the dev box (2026-09-06) with headroom,
 * and the margin printed on green runs as well as red so a run creeping towards
 * its ceiling is visible before it crosses it.
 *
 * The burst measured a **23 MB** rise for the tenant's whole shape -- six
 * concurrent turns and a 96 MB transcript moved between projects -- which is
 * the number this lane exists to have. The bound sits an order of magnitude
 * above it, because what it has to catch is a turn that starts retaining its
 * history, and that is hundreds of megabytes rather than tens. The same bound
 * catches a burst of six FAILING turns, which retry and read heavier than six
 * good ones: 677 MB, measured, when an earlier fixture put the turns on
 * transcripts past the context window.
 *
 * The move bound is the load-bearing one: six concurrent moves reach six
 * transcripts holding 96 MB between them, and parsing even ONE 16 MB JSONL file
 * into entries costs more than this whole allowance. It measured 10 MB.
 */
const MAX_BURST_RISE_MB = 250;
const MAX_MOVE_RISE_MB = 64;
/** The control's own allocation, and the least of it the sampler must see. */
const CONTROL_HOLD_MB = 300;

/** A cold full boot in a cold worker measured 98s on the dev box (2026-09-06). */
const BOOT_BUDGET_MS = scaleTestTimeout(900_000);
const CASE_BUDGET_MS = scaleTestTimeout(300_000);

// ── The RSS sampler ─────────────────────────────────────────────────────────

type RssSample = { atMs: number; rssBytes: number };

const SAMPLER_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const samples = [];
function sample() {
  samples.push({ atMs: Date.now(), rssBytes: process.memoryUsage.rss() });
}
const handle = setInterval(sample, workerData.everyMs);
sample();
parentPort.on("message", (msg) => {
  if (msg !== "stop") return;
  clearInterval(handle);
  sample();
  setTimeout(() => parentPort.postMessage(samples), 200);
});
`;

type RssProbe = { stop: () => Promise<RssSample[]> };

function startRssProbe(everyMs = 100): RssProbe {
  const worker = new Worker(SAMPLER_WORKER_SOURCE, { eval: true, workerData: { everyMs } });
  worker.unref();
  return {
    stop: () =>
      new Promise<RssSample[]>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the rss sampler did not report")), 30_000);
        worker.once("message", (samples: RssSample[]) => {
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

function peakBytes(samples: RssSample[]): number {
  return samples.reduce((worst, sample) => Math.max(worst, sample.rssBytes), 0);
}

function mb(bytes: number): number {
  return Math.round(bytes / MB);
}

// ── The transcript fixture ──────────────────────────────────────────────────

/**
 * Grow a REAL transcript, written by a real turn, by chaining entries onto its
 * last one -- the readiness lane's fixture builder, unchanged, so both lanes
 * measure the same file shape. Growing the real file rather than fabricating
 * one keeps pi's header, its id shapes and its parent chain as the runtime
 * wrote them.
 */
function growTranscript(file: string, targetBytes: number): number {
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
      const id = `m${entriesAdded.toString(16).padStart(7, "0")}`;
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
  return fs.statSync(file).size;
}

/** Every transcript in the agent's sessions directory, newest first. */
function listTranscripts(agentId: string): string[] {
  const dir = resolveSessionTranscriptsDirForAgent(agentId);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => path.join(dir, name))
    .map((file) => ({ file, mtimeMs: fs.statSync(file).mtimeMs }))
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs)
    .map((row) => row.file);
}

// ── The suite ───────────────────────────────────────────────────────────────

function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Written to fd 1 rather than through `console.log`, because vitest buffers a
 * file's console output and prints it only when the file FAILS. A number that
 * appears only on a red run is not a margin anybody reads.
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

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

describe("what a concurrent burst holds", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;
  let tempHome: string;
  let client: GatewayClient;
  let closeGateway: (() => Promise<void>) | null = null;
  let mainTranscriptBytes = 0;
  let burstTranscriptTotalBytes = 0;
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

    tempHome = await fsp.mkdtemp(path.join(os.tmpdir(), "player-one-memory-burst-home-"));
    process.env.HOME = tempHome;
    process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_SKIP_CHANNELS = "1";
    process.env.PLAYER_ONE_SKIP_GMAIL_WATCHER = "1";
    process.env.PLAYER_ONE_SKIP_CRON = "1";
    process.env.PLAYER_ONE_SKIP_CANVAS_HOST = "1";
    process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER = "1";
    // The full boot, for the same reason the readiness lane takes it: the
    // resource monitor, the governor and the notice subscribers are part of
    // what a burst costs.
    process.env[MINIMAL_TEST_GATEWAY_ENV] = "0";
    process.env.PLAYER_ONE_TEST_FILE_LOG = "1";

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

    const token = `memory-${process.pid}`;
    process.env.PLAYER_ONE_GATEWAY_TOKEN = token;

    const workspaceDir = path.join(tempHome, "player-one");
    await fsp.mkdir(workspaceDir, { recursive: true });
    const configDir = path.join(tempHome, ".1p");
    await fsp.mkdir(configDir, { recursive: true });
    const logFile = path.join(tempHome, "gateway.log");
    const configPath = path.join(configDir, "1p.json");

    const cfg = {
      agents: {
        list: [{ id: AGENT_ID }],
        defaults: {
          workspace: workspaceDir,
          model: { primary: HARNESS_MODEL },
        },
      },
      logging: { level: "warn", file: logFile },
      gateway: { auth: { token } },
    };

    await fsp.writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    resetLogger();

    const started = await startGatewayWithClient({
      cfg,
      configPath,
      token,
      clientDisplayName: "vitest-memory-burst",
    });
    client = started.client;
    closeGateway = async () => {
      await disconnectGatewayClient(started.client);
      await started.server.close({ reason: "memory lane complete" });
    };

    expect(isMinimalTestGateway()).toBe(false);
    // The harness is never used by itself (canon/fixture-providers.ts), so a default that names it routes nowhere and
    // no turn here would reach a model. The operator turns its model on, as for any model kept out of automatic use.
    await client.request("routing.model.setSwitch", { kind: "chat", modelKey: HARNESS_MODEL, switch: "always" });

    // One turn per session, OUTSIDE every measured window: the first turn in a
    // worker pays the module graph, the prompt build and the provider warm-up,
    // and it is what creates each transcript. Taken group by group, because a
    // transcript is claimed by which files appeared after which turns -- the
    // file name carries the session id, not the key, and this needs no mapping.
    await sendTurn(MAIN_SESSION_KEY, "warm-main");
    const afterMain = new Set(listTranscripts(AGENT_ID));
    const mainFile = [...afterMain][0];
    if (!mainFile) {
      throw new Error("the main transcript was not written by the warm-up turn");
    }

    for (const [index, sessionKey] of MOVE_SESSION_KEYS.entries()) {
      await sendTurn(sessionKey, `warm-move-${index}`);
    }
    const moveFiles = listTranscripts(AGENT_ID).filter((file) => !afterMain.has(file));
    expect(moveFiles.length, "one transcript per move session").toBe(MOVE_SESSION_KEYS.length);

    for (const [index, sessionKey] of BURST_SESSION_KEYS.entries()) {
      await sendTurn(sessionKey, `warm-burst-${index}`);
    }

    mainTranscriptBytes = growTranscript(mainFile, MAIN_TRANSCRIPT_BYTES);
    burstTranscriptTotalBytes = moveFiles.reduce(
      (total, file) => total + growTranscript(file, BURST_TRANSCRIPT_BYTES),
      0,
    );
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

  async function sendTurn(sessionKey: string, runId: string): Promise<string> {
    const ack = await client.request<{ runId?: string; status?: string }>("chat.send", {
      sessionKey,
      message: "hello",
      idempotencyKey: runId,
    });
    expect(ack?.status, `chat.send ${sessionKey}`).toBe("started");
    const settled = await client.request<{ status?: string; waitExpired?: boolean }>(
      "agent.wait",
      { runId, timeoutMs: 120_000 },
      { timeoutMs: 180_000 },
    );
    expect(settled?.waitExpired, `agent.wait ${runId} expired`).toBe(false);
    return String(settled?.status);
  }

  /**
   * A settled floor to measure the rise against. RSS after a burst does not
   * come back to where it started -- glibc returns main-arena memory only by
   * trimming from the top -- so the floor is read fresh before each case and
   * never assumed to be the previous one.
   */
  async function settledBaselineBytes(): Promise<number> {
    await idle(3_000);
    return process.memoryUsage.rss();
  }

  async function createProject(name: string): Promise<string> {
    const project = await client.request<{ project?: { id?: string } }>("project.create", { name });
    const projectId = project?.project?.id;
    if (typeof projectId !== "string") {
      throw new Error("project.create did not return an id");
    }
    return projectId;
  }

  /**
   * The control, and it runs FIRST on purpose. "The burst held almost nothing"
   * is exactly what a dead sampler reports, so a deliberate retention has to
   * move the same instrument. First because RSS is a high-water quantity that
   * glibc returns only by trimming from the top: after a case has pushed the
   * process to three gigabytes there is enough freed-but-resident arena to
   * satisfy 300 MB of fresh buffers without RSS moving at all, and a control
   * that can be satisfied out of the high-water is not a control. Run against a
   * freshly booted process it has to be paid for in pages.
   *
   * Two clauses, because they fail differently: the sampler agrees with an
   * independent main-thread reading of the same quantity (a sampler reading the
   * wrong process, or not running, cannot), and the retention is visible as a
   * rise (a sampler stuck on one stale value cannot).
   */
  it("the sampler catches a retention put in front of it", { timeout: CASE_BUDGET_MS }, async () => {
    const baselineBytes = await settledBaselineBytes();
    const probe = startRssProbe();
    let samples: RssSample[] = [];
    let mainThreadAtPeakBytes = 0;
    const held: Buffer[] = [];
    try {
      await idle(500);
      for (let i = 0; i < CONTROL_HOLD_MB; i += 1) {
        // Filled, not merely allocated: an untouched allocation need never be
        // resident, and the control has to be resident to be seen.
        held.push(Buffer.alloc(MB, i % 256));
        if (i % 25 === 0) {
          await idle(25);
        }
      }
      mainThreadAtPeakBytes = process.memoryUsage.rss();
      await idle(1_000);
    } finally {
      samples = await probe.stop();
    }

    const peak = peakBytes(samples);
    const riseMb = mb(peak - baselineBytes);
    const evidence = JSON.stringify({
      baselineMb: mb(baselineBytes),
      peakMb: mb(peak),
      riseMb,
      mainThreadAtPeakMb: mb(mainThreadAtPeakBytes),
      samples: samples.length,
    });
    report(`[memory] control held=${CONTROL_HOLD_MB}MB ${evidence}`);

    expect(held.length, "the control actually allocated").toBe(CONTROL_HOLD_MB);
    expect(samples.length, `rss samples (${evidence})`).toBeGreaterThan(12);
    // The worker and the main thread read the same process. 64 MB of slack for
    // the fact that they are read at different instants.
    expect(peak, `the sampler against a main-thread reading (${evidence})`).toBeGreaterThan(
      mainThreadAtPeakBytes - 64 * MB,
    );
    expect(riseMb, `rss rise for a deliberate ${CONTROL_HOLD_MB}MB (${evidence})`).toBeGreaterThan(
      CONTROL_HOLD_MB - 100,
    );
  });

  it("six concurrent turns and a project move on a 96 MB transcript", { timeout: CASE_BUDGET_MS }, async () => {
    // The tenant's shape: six ordinary sessions taking a turn each while one
    // large transcript is moved between projects. The fixture is load-bearing
    // -- without it the move is cheap whatever the code does, and the case
    // would pass on a defect.
    expect(mainTranscriptBytes).toBeGreaterThan(MAIN_TRANSCRIPT_BYTES - MB);

    const projectId = await createProject(`mem-burst-${Date.now()}`);
    const baselineBytes = await settledBaselineBytes();
    const modelRequestsBefore = modelRequests;
    const probe = startRssProbe();
    let samples: RssSample[] = [];
    let turnStatuses: string[] = [];

    try {
      await idle(1_000);
      // THE BURST. Nothing is awaited until all of it is in flight.
      const turns = BURST_SESSION_KEYS.map((sessionKey, index) =>
        sendTurn(sessionKey, `mem-burst-${Date.now()}-${index}`),
      );
      const moved = client.request<{ ok?: boolean }>("session_index.setProject", {
        sessionKey: MAIN_SESSION_KEY,
        projectId,
      });
      turnStatuses = await Promise.all(turns);
      await moved;
    } finally {
      samples = await probe.stop();
    }

    const riseMb = mb(peakBytes(samples) - baselineBytes);
    const modelCalls = modelRequests - modelRequestsBefore;
    const evidence = JSON.stringify({
      baselineMb: mb(baselineBytes),
      peakMb: mb(peakBytes(samples)),
      riseMb,
      samples: samples.length,
      modelCalls,
    });
    report(`[memory] burst main=${mb(mainTranscriptBytes)}MB ${evidence}`);

    // The sampler ran at all: an empty set would make the bound vacuous.
    expect(samples.length, `rss samples (${evidence})`).toBeGreaterThan(12);
    // Six turns, not six failures wearing the shape of turns. Both clauses
    // matter: an errored turn settles like a good one and costs RETRIES, so a
    // burst of six failures reads HEAVIER than a burst of six turns.
    expect(turnStatuses, "the six turns").toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
    expect(modelCalls, `wire calls the harness server served (${evidence})`).toBeGreaterThanOrEqual(6);
    expect(riseMb, `rss the burst held (${evidence})`).toBeLessThan(MAX_BURST_RISE_MB);
  });

  it("six concurrent project moves on six separate 16 MB transcripts", { timeout: CASE_BUDGET_MS }, async () => {
    // The tenant's six sessions were six separate files, and a lane that
    // opens one big transcript says nothing about six at once. Each move
    // writes that session's own moved-chat notice, which is the operation
    // that reaches its transcript -- and the one shape where a whole-file
    // parse would show as hundreds of megabytes.
    expect(burstTranscriptTotalBytes).toBeGreaterThan(BURST_TRANSCRIPT_BYTES * MOVE_SESSION_KEYS.length - MB);

    const projectId = await createProject(`mem-moves-${Date.now()}`);
    const baselineBytes = await settledBaselineBytes();
    const probe = startRssProbe();
    let samples: RssSample[] = [];
    let moved: Array<{ ok?: boolean } | undefined> = [];

    try {
      await idle(1_000);
      moved = await Promise.all(
        MOVE_SESSION_KEYS.map((sessionKey) =>
          client.request<{ ok?: boolean }>(
            "session_index.setProject",
            { sessionKey, projectId },
            { timeoutMs: 120_000 },
          ),
        ),
      );
      // The moves answer in about a second; hold the sampler open so the
      // sample count is a reading and not a race with the case's own end.
      await idle(2_000);
    } finally {
      samples = await probe.stop();
    }

    const riseMb = mb(peakBytes(samples) - baselineBytes);
    const evidence = JSON.stringify({
      baselineMb: mb(baselineBytes),
      peakMb: mb(peakBytes(samples)),
      riseMb,
      transcriptsMb: mb(burstTranscriptTotalBytes),
      samples: samples.length,
    });
    report(`[memory] six-moves ${evidence}`);

    expect(samples.length, `rss samples (${evidence})`).toBeGreaterThan(12);
    expect(moved.length, "six moves answered").toBe(MOVE_SESSION_KEYS.length);
    expect(riseMb, `rss six concurrent moves held (${evidence})`).toBeLessThan(MAX_MOVE_RISE_MB);
  });

  it("the same burst with the provider-copy capture switched on", { timeout: CASE_BUDGET_MS }, async () => {
    // `captureModelCopy` writes every provider request to disk, capped at 20
    // FILES per session -- a bound on the directory, not on what the writer
    // holds while it builds a record. Six sessions capturing at once is the
    // shape a shakedown turns on, so it is measured rather than assumed.
    for (const sessionKey of BURST_SESSION_KEYS) {
      // `sessions.patch` takes `key`, not `sessionKey`, and its schema is
      // additionalProperties:false -- the wrong spelling is a refusal, not a
      // silently ignored field.
      await client.request("sessions.patch", { key: sessionKey, captureModelCopy: true });
    }

    const baselineBytes = await settledBaselineBytes();
    const modelRequestsBefore = modelRequests;
    const probe = startRssProbe();
    let samples: RssSample[] = [];
    let turnStatuses: string[] = [];

    try {
      await idle(1_000);
      const turns = BURST_SESSION_KEYS.map((sessionKey, index) =>
        sendTurn(sessionKey, `mem-capture-${Date.now()}-${index}`),
      );
      turnStatuses = await Promise.all(turns);
    } finally {
      samples = await probe.stop();
    }

    const riseMb = mb(peakBytes(samples) - baselineBytes);
    const modelCalls = modelRequests - modelRequestsBefore;
    const evidence = JSON.stringify({
      baselineMb: mb(baselineBytes),
      peakMb: mb(peakBytes(samples)),
      riseMb,
      samples: samples.length,
      modelCalls,
    });
    report(`[memory] capture-on ${evidence}`);

    expect(samples.length, `rss samples (${evidence})`).toBeGreaterThan(12);
    expect(turnStatuses, "the six turns").toEqual(["ok", "ok", "ok", "ok", "ok", "ok"]);
    expect(modelCalls, `wire calls the harness server served (${evidence})`).toBeGreaterThanOrEqual(6);
    expect(riseMb, `rss the capturing burst held (${evidence})`).toBeLessThan(MAX_BURST_RISE_MB);
  });
});
