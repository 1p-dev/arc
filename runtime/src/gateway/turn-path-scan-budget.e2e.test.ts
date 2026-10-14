import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../test/helpers/timeout-scale.js";

/**
 * One turn, on a big session, on a big store -- and what it may read.
 *
 * WHY THIS FILE EXISTS. Four separate per-turn whole reads shipped between
 * 0.3.193 and 0.3.204, and a person driving load at a tenant found every one of
 * them. No test did.
 *
 *   1. `repairSessionFileIfNeeded` read the whole transcript, split it and
 *      parsed every line; pi's `SessionManager.open` then read and parsed the
 *      same file again in its constructor. Both synchronous, both linear in the
 *      file, both inside the turn's own lane task: `[event-loop] blocked for
 *      12848ms ... session:agent:main:main (1 task(s), 12948ms)` with
 *      `queueAhead=0` on the 0.3.197 tenant. Fixed 93d0935e9.
 *   2. The tail append opened the whole file whenever the sequence seed was
 *      unavailable. Fixed ab2a95ea5.
 *   3. Every transcript listener began `update.sessionKey ??
 *      resolveSessionKeyForTranscriptFile(update.sessionFile)`, and that
 *      fallback loads the combined session store and `realpathSync`-walks every
 *      key in it: 852 to 1252 ms at the tenant's 5788 sessions, flat in the
 *      transcript's size, which is why 0.3.198's worst blocks were notices on
 *      brand-new EMPTY sessions. Fixed e4f684338 and 5724c1779.
 *   4. The search indexer's crawl and `setProject` in process (0.3.196).
 *
 * `concurrency-readiness.e2e.test.ts` is the same family and could not catch any
 * of them: it seeds the CHAT CATALOGUE rather than the session store, and its
 * burst turns run on fresh sessions rather than on the long transcript (its own
 * comment says so). So the two ingredients that made all four expensive -- a
 * long transcript and a large session store, on the session the turn is
 * actually on -- were never both present in any suite. Here they are.
 *
 * WHAT IS MEASURED, and each bound is one of the four.
 *
 *   THE UNBROKEN READ. Not "bytes read", which is the wrong quantity and would
 *   have passed the defect: the fix for 1 reads the same bytes, in 1 MB slices
 *   with an await between them, so the turn still reads the whole transcript
 *   twice (the streamed repair scan and the streamed loader) and `rchar` says
 *   102 MB either way. What changed is that no single UNBROKEN stretch of the
 *   loop carries more than a slice. So the probe reads the kernel's own byte
 *   counter on every tick and keeps the largest delta between two consecutive
 *   ticks: work that spans an await is split across ticks, and work that does
 *   not is charged whole to one. On the fixed code that is about 3 MB against a
 *   50 MB file; a reverted `SessionManager.open` puts the whole file in one.
 *
 *   THE SYNCHRONOUS PREFIX. The gap between the probe's ticks beyond its
 *   interval IS the block, which is exactly how `infra/event-loop-monitor.ts`
 *   measures it in production. Under 200 ms for the whole turn.
 *
 *   THE STORE. No whole-store materialiser call during the turn, counted at the
 *   module rather than inferred from a timing, and no transcript emit that
 *   arrives at a listener without a session key -- which is incident 3 in its
 *   own terms, because a keyless emit is what makes a listener walk the store.
 *
 * THE CONTROL IS NOT OPTIONAL, and it runs AFTER the turn in the same case.
 * "The turn read nothing in one go and blocked for nothing" is exactly what a
 * dead byte counter and a quiet machine report, so the control does the
 * forbidden thing deliberately on the same file seconds later -- read it all,
 * split it, parse every line, without yielding -- and both instruments have to
 * see it. After, not before: an earlier build ran it first and the turn's worst
 * gap went from 25 ms to 117 ms, because collecting the control's 50 MB of
 * strings lands in whatever window runs next and a GC pause is indistinguishable
 * from a synchronous parse to every instrument here. Every bound is then stated
 * twice, once absolutely and once as a ratio against that control, because an
 * absolute millisecond bound on a shared box states how quiet the machine is
 * rather than what the code does.
 *
 * NO GATEWAY. The turn is driven straight into `runEmbeddedPiAgent`, the runner
 * every delivery path ends at, against the scriptable test-harness provider on
 * loopback. A full gateway boot is 73 to 110 s on this box and none of the
 * systems it would start is in the measurement; the whole file runs in about a
 * minute this way, of which fifty seconds is the first turn in a cold worker.
 *
 * THE FIXTURE'S ACTIVE BRANCH IS SHORT, deliberately. 50 MB of chained entries
 * is far past any context window, so a turn on one is a compaction failure and
 * measures compaction rather than a turn (`concurrency-memory.e2e.test.ts`
 * records that hour). The bulk here is 50,000 SIBLINGS of the first message, so
 * the file is the tenant's size and the branch is three entries: every whole-file
 * reader still pays for all 50 MB, and the turn is an ordinary turn.
 */

const MB = 1024 * 1024;

/** Counted at the module, so the assertion is about calls and not about time. */
let wholeStoreCalls = 0;
let combinedStoreCalls = 0;

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return {
    ...actual,
    loadSessionStore: (...args: Parameters<typeof actual.loadSessionStore>) => {
      wholeStoreCalls += 1;
      return actual.loadSessionStore(...args);
    },
  };
});

vi.mock("./session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...actual,
    loadCombinedSessionStoreForGateway: (...args: Parameters<typeof actual.loadCombinedSessionStoreForGateway>) => {
      combinedStoreCalls += 1;
      return actual.loadCombinedSessionStoreForGateway(...args);
    },
  };
});

/**
 * The state directory is set before the first runtime import, because the
 * session db, the transcript directory and the config home all resolve through
 * `canon/paths.ts` at module load and a temp home written afterwards is read by
 * nobody. Every path below comes from that root; nothing here is literal.
 */
const tempHome = fs.mkdtempSync(path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "turn-path-scan-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../agents/test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer } = await import("../agents/test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../agents/pi-embedded-runner/run.js");
const { ensureSkillCatalog } = await import("../agents/skills/catalog/wiring.js");
const { SessionStore } = await import("../config/sessions/session-store.js");
const { onSessionTranscriptUpdate } = await import("../sessions/transcript-events.js");
const { clearSessionTranscriptKeyCache, resolveSessionKeyForTranscriptFile } =
  await import("./session-transcript-key.js");

const AGENT_ID = "dev";
const SESSION_ID = "0e33f1c6-0000-4000-8000-00000000c0de";
const SESSION_KEY = `agent:${AGENT_ID}:main`;

const workspaceDir = path.join(tempHome, "workspace");
const agentDir = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const sessionsDir = path.join(agentDir, "sessions");
const storePath = path.join(sessionsDir, "sessions.json");
const sessionFile = path.join(sessionsDir, `${SESSION_ID}.jsonl`);

/**
 * The tenant's main transcript is of the order of 100 MB. 50 MB is the size at
 * which a whole-file synchronous pass is plainly over budget on a box with a
 * warm page cache, and it costs 300 ms to write.
 */
const TRANSCRIPT_BYTES = 50 * MB;
/** The 0.3.198 tenant's session index was 5788 rows; 5000 is that order. */
const STORE_ROWS = 5000;

/** The operator's number for the turn's synchronous prefix. */
const MAX_SYNC_PREFIX_MS = scaleTestTimeout(200);
/**
 * How many times smaller than the control's the turn's worst unbroken read and
 * worst block must be. A ratio rather than a second absolute bound: the control
 * is the same forbidden work on the same box in the same second, so load slows
 * both arms and the ratio survives what a millisecond or a megabyte cannot.
 */
const CONTROL_MARGIN = 3;
/**
 * The control must really block and really read, or a box on which nothing
 * blocks would satisfy every ratio below by doing nothing.
 */
const CONTROL_FLOOR_MS = 50;

const CASE_BUDGET_MS = scaleTestTimeout(300_000);

/**
 * Bytes this process has read, from the kernel. `/proc/self/io`'s `rchar`
 * counts every read the process makes including the ones pi makes inside the
 * dependency, which no wrapper around our own `fs` calls could ever see. Linux
 * only; the byte cases skip where it is absent, exactly as
 * `system-entry-append-block.test.ts` does.
 */
function charsRead(): number | undefined {
  try {
    const match = /^rchar:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/io", "utf8"));
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

const HAS_KERNEL_IO_COUNTER = charsRead() !== undefined;

/**
 * The margins on every run rather than only on a red one: vitest buffers a
 * file's console output and prints it only when the file fails, and the numbers
 * behind a ratio are the whole record of how close a run came. fd 1 is not
 * buffered.
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

type Probe = {
  stop: () => { worstGapMs: number; worstUnbrokenBytes: number; ticks: number };
};

/**
 * The block, and the unbroken read, measured the way production measures the
 * first: a `setInterval` cannot fire while the loop is blocked, so the gap
 * between its ticks beyond the interval IS the block, and the byte counter's
 * delta across that same gap is what was read without ever yielding.
 */
function startProbe(intervalMs = 5): Probe {
  let worstGapMs = 0;
  let worstUnbrokenBytes = 0;
  let ticks = 0;
  let lastAt = Date.now();
  let lastChars = charsRead() ?? 0;
  const handle = setInterval(() => {
    const now = Date.now();
    const chars = charsRead() ?? 0;
    const gap = now - lastAt - intervalMs;
    const read = chars - lastChars;
    lastAt = now;
    lastChars = chars;
    ticks += 1;
    if (gap > worstGapMs) {
      worstGapMs = gap;
    }
    if (read > worstUnbrokenBytes) {
      worstUnbrokenBytes = read;
    }
  }, intervalMs);
  return {
    stop: () => {
      clearInterval(handle);
      return { worstGapMs, worstUnbrokenBytes, ticks };
    },
  };
}

/** Wait on real timers without occupying the loop, so the probe can tick. */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A real pi session file at `TRANSCRIPT_BYTES` whose ACTIVE BRANCH is three
 * entries: a v3 header, one chained user message, and 50,000 siblings of that
 * message. Every whole-file reader pays for all of it; the turn's context does
 * not, which is what keeps this a measurement of a turn rather than of a
 * compaction.
 */
function writeTranscript(): { bytes: number; entries: number } {
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: SESSION_ID,
    timestamp: new Date(0).toISOString(),
    cwd: workspaceDir,
  });
  const first = JSON.stringify({
    type: "message",
    id: "00000001",
    parentId: null,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  });
  fs.writeFileSync(sessionFile, `${header}\n${first}\n`);

  const handle = fs.openSync(sessionFile, "a");
  let written = fs.statSync(sessionFile).size;
  let entries = 0;
  let block = "";
  try {
    while (written < TRANSCRIPT_BYTES) {
      entries += 1;
      const line = `${JSON.stringify({
        type: "message",
        id: `f${entries.toString(16).padStart(7, "0")}`,
        parentId: "00000001",
        timestamp: new Date(2000 + entries).toISOString(),
        message: {
          role: entries % 2 === 0 ? "assistant" : "user",
          content: [{ type: "text", text: "x".repeat(880) }],
        },
      })}\n`;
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
  return { bytes: fs.statSync(sessionFile).size, entries };
}

/**
 * The gateway's two transcript listeners, reproduced at the one line that
 * matters (`server.impl.ts:1482` and `:1499`). A keyless update is what sends a
 * listener into `resolveSessionKeyForTranscriptFile`, and that is incident 3;
 * counting the keyless updates is therefore the same property measured before
 * the cost rather than after it.
 */
function installGatewayShapedListeners(): { keylessEmits: () => number; stop: () => void } {
  let keylessEmits = 0;
  const listener = (update: { sessionKey?: string; sessionFile: string }): void => {
    if (update.sessionKey) {
      return;
    }
    keylessEmits += 1;
    resolveSessionKeyForTranscriptFile(update.sessionFile);
  };
  // Two SEPARATE closures: the subscriber set is a Set, so registering one
  // function twice would register it once and quietly halve what is measured.
  const offOne = onSessionTranscriptUpdate((update) => listener(update));
  const offTwo = onSessionTranscriptUpdate((update) => listener(update));
  return {
    keylessEmits: () => keylessEmits,
    stop: () => {
      offOne();
      offTwo();
    },
  };
}

describe("one turn on a long transcript and a large session store", () => {
  let transcriptBytes = 0;
  /**
   * Requests the harness server actually served. A turn that fails before the
   * model -- no credential, no route -- settles like one that succeeded, and
   * the first build of the readiness lane ran a whole green burst on six turns
   * that never reached a model. Nothing else in this file can tell them apart.
   */
  let modelRequests = 0;

  beforeAll(async () => {
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });

    const startedAt = Date.now();
    const written = writeTranscript();
    transcriptBytes = written.bytes;
    const transcriptMs = Date.now() - startedAt;

    const storeStartedAt = Date.now();
    for (let index = 0; index < STORE_ROWS; index += 1) {
      const id = `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
      await SessionStore.upsert(storePath, `agent:${AGENT_ID}:dashboard:${id}`, {
        sessionId: id,
        updatedAt: 1_700_000_000_000 + index,
      });
    }
    await SessionStore.upsert(storePath, SESSION_KEY, {
      sessionId: SESSION_ID,
      sessionFile,
      updatedAt: 1_700_000_100_000,
    });
    const storeMs = Date.now() - storeStartedAt;

    const harness = ensureTestHarnessServerStarted();
    if (!harness) {
      throw new Error("the test harness provider did not start");
    }
    harness.server.on("request", () => {
      modelRequests += 1;
    });

    // The skill catalog's build, which a gateway runs at boot so that "the
    // catalog's cold build cost never lands inside a user turn"
    // (`server.impl.ts`). With no gateway here it used to run lazily inside
    // the warm-up turn, AFTER that turn had filled the shared skill-list cache,
    // and with no snapshot on disk it rescans every shared root and bumps the
    // cache epoch. The measured turn then re-walked the bundled root (171
    // skills, about 110 ms on a hosted runner), so the case measured a boot
    // step rather than a turn (#843).
    await ensureSkillCatalog();

    // One turn to pay the cold cost -- the module graph, the skills index, the
    // prompt build, the provider warm-up -- OUTSIDE every window measured
    // below. It runs on this same session, so the fixture the measured turn
    // meets is the one a second turn on a long-lived chat meets.
    const warmStartedAt = Date.now();
    const warm = await takeTurn("turn-path-warm-up");
    report(
      `[turn-path] fixture transcript=${transcriptBytes}B entries=${written.entries} (${transcriptMs}ms) ` +
        `store=${STORE_ROWS} rows (${storeMs}ms) warm-up turn=${Date.now() - warmStartedAt}ms ` +
        `promptTokens=${warm.meta.agentMeta?.promptTokens}`,
    );
    // The warm-up is also the proof that the fixture leaves an ordinary turn:
    // a chained 50 MB transcript would arrive here as a compaction failure.
    expect(warm.meta.error ?? null).toBeNull();
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  async function takeTurn(runId: string) {
    return await runEmbeddedPiAgent({
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
      agentId: AGENT_ID,
      sessionFile,
      workspaceDir,
      agentDir,
      config: {
        agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } },
      } as never,
      provider: TEST_HARNESS_PROVIDER_ID,
      model: "chat-128k",
      prompt: "hello",
      timeoutMs: scaleTestTimeout(120_000),
      runId,
    });
  }

  it(
    "reads the transcript in slices, holds the loop for milliseconds, and never lists the store",
    async () => {
      // THE TURN FIRST, THE CONTROL SECOND, and the order is load bearing. An
      // earlier build ran the control in its own case ahead of this one and the
      // turn's worst gap went from 25 ms to 117 ms: the control leaves 50 MB of
      // strings and fifty thousand parsed objects behind, and the major
      // collection of them lands in whatever window runs next. A GC pause is a
      // stop of the whole thread and is indistinguishable from a synchronous
      // parse to every instrument in this file, so the control's rubbish must
      // never be measured as the turn's.
      const listeners = installGatewayShapedListeners();
      clearSessionTranscriptKeyCache();
      wholeStoreCalls = 0;
      combinedStoreCalls = 0;
      const requestsBefore = modelRequests;
      const charsBefore = charsRead() ?? 0;

      const turnProbe = startProbe();
      const startedAt = Date.now();
      const result = await takeTurn("turn-path-measured");
      const turnMs = Date.now() - startedAt;
      const measured = turnProbe.stop();
      listeners.stop();
      const totalRead = (charsRead() ?? 0) - charsBefore;

      // THE CONTROL, on the same file, on this box, seconds later, and not
      // optional. "The turn read nothing in one go and blocked for nothing" is
      // exactly what a dead byte counter and a quiet machine report, and a byte
      // control that measured the FIXTURE rather than the reader has fooled
      // this repo once already (lane fix-transcript-warm-test-timing). This is
      // the forbidden shape itself and not an approximation of it: read the
      // whole transcript, split it on the newline and parse every line, on the
      // loop, without yielding once -- `SessionManager.open`'s constructor and
      // the repair scan the 0.3.197 fix replaced. A bare `readFileSync` is NOT
      // a substitute: warm, the read alone is a 20 ms memcpy and would set a
      // floor no defect could clear. The parse is the larger half of the block.
      const fixtureBytes = fs.statSync(sessionFile).size;
      const controlProbe = startProbe();
      await idle(40);
      let parsedEntries = 0;
      const raw = fs.readFileSync(sessionFile, "utf8");
      for (const line of raw.split("\n")) {
        if (!line) {
          continue;
        }
        JSON.parse(line);
        parsedEntries += 1;
      }
      await idle(40);
      const control = controlProbe.stop();

      report(
        `[turn-path] turn=${turnMs}ms syncPrefix=${measured.worstGapMs}ms (budget ${MAX_SYNC_PREFIX_MS}ms) ` +
          `unbroken=${(measured.worstUnbrokenBytes / MB).toFixed(2)}MB total=${(totalRead / MB).toFixed(1)}MB ` +
          `wholeStore=${wholeStoreCalls} combinedStore=${combinedStoreCalls} ` +
          `keylessEmits=${listeners.keylessEmits()} modelRequests=${modelRequests - requestsBefore}`,
      );
      report(
        `[turn-path] control block=${control.worstGapMs}ms unbroken=${(control.worstUnbrokenBytes / MB).toFixed(1)}MB ` +
          `entries=${parsedEntries} fixture=${(fixtureBytes / MB).toFixed(1)}MB ` +
          `margin gap=${(control.worstGapMs / Math.max(1, measured.worstGapMs)).toFixed(1)}x ` +
          `bytes=${(control.worstUnbrokenBytes / Math.max(1, measured.worstUnbrokenBytes)).toFixed(1)}x`,
      );

      // The fixture is the one this file says it is.
      expect(fixtureBytes).toBeGreaterThanOrEqual(TRANSCRIPT_BYTES);
      expect(parsedEntries).toBeGreaterThan(50_000);
      // The turn reached a model and came back without an error. Without this a
      // refusal that never touched the transcript would satisfy every bound.
      expect(result.meta.error ?? null).toBeNull();
      expect(modelRequests - requestsBefore).toBeGreaterThan(0);
      // The control really blocked, here, now, on this box.
      expect(control.worstGapMs).toBeGreaterThan(CONTROL_FLOOR_MS);

      // INCIDENTS 1 AND 2: the turn's synchronous prefix. Absolutely, at the
      // number the operator asked for, and again as a ratio against the control
      // -- an absolute millisecond bound on a shared box states how quiet the
      // machine is rather than what the code does.
      expect(measured.worstGapMs).toBeLessThan(MAX_SYNC_PREFIX_MS);
      expect(measured.worstGapMs * CONTROL_MARGIN).toBeLessThan(control.worstGapMs);

      // INCIDENT 3: the store is never listed, and no transcript update reaches
      // a listener without the session key that spares it the walk.
      expect(wholeStoreCalls).toBe(0);
      expect(combinedStoreCalls).toBe(0);
      expect(listeners.keylessEmits()).toBe(0);

      if (HAS_KERNEL_IO_COUNTER) {
        // The byte counter is alive: it saw the whole file arrive between two
        // ticks when the control read it that way.
        expect(control.worstUnbrokenBytes).toBeGreaterThan(fixtureBytes * 0.9);
        // The turn DOES read the whole transcript, twice: the streamed repair
        // scan and the streamed loader. That is not the defect and never was --
        // the defect is reading it without yielding, which is what the control
        // just did. So the quantity bounded here is the largest stretch of the
        // loop that carried transcript bytes, not the total.
        expect(totalRead).toBeGreaterThan(fixtureBytes);
        expect(measured.worstUnbrokenBytes * CONTROL_MARGIN).toBeLessThan(control.worstUnbrokenBytes);
      }
    },
    CASE_BUDGET_MS,
  );
});
