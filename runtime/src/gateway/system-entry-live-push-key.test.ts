import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Type-only, so it is erased and cannot pull the module in before the state dir
// below is set.
import type { SessionTranscriptUpdate } from "../sessions/transcript-events.js";

/**
 * The 0.3.198 block, at the tenant's shape -- and it is not the transcript.
 *
 * Every attributed `[event-loop] blocked` line over a second in the 0.3.198
 * shakedown (21 of 21) named one holder, `system-entry:tail`, at 1.1-5.9 s. The
 * tail writer's own work is two bounded reads and one append, so the first
 * guess was the file. The shakedown's own N3 rules that out: the six worst were
 * `session_index.setProject` notices **on brand-new empty sessions**.
 *
 * What actually scales is the SESSION INDEX. `appendSystemEntryToTranscript`
 * charges its whole synchronous funnel to `system-entry:tail`, and inside it
 * `emitSessionTranscriptUpdate` fans out to the gateway's two listeners
 * (`server.impl.ts:1482`, `:1499`), both of which begin
 *
 *     update.sessionKey ?? resolveSessionKeyForTranscriptFile(update.sessionFile)
 *
 * -- and that fallback loads the combined session store and then walks every
 * key in it, building candidate transcript paths and `realpathSync`-ing each,
 * to work out which session owns the file. Measured on this box at the tenant's
 * 5788 sessions: 852-1252 ms per call, flat in the transcript size (1 MB and
 * 96 MB agree to within a few per cent), against 7-9 ms for everything else the
 * append does.
 *
 * The fix is that the writer says which session it wrote to, the way every
 * other writer that holds a key already does. So the property under test is
 * NOT a number: it is that a keyed append makes the listeners resolve NOTHING,
 * and that the key it hands them is the one the resolver would have returned.
 * The timed case beside it exists only to show the cost that removes, against a
 * control taken on the same box moments later.
 */

// The state dir must be set before anything reads config, so this runs at
// module scope rather than in a hook. Never a literal path: the env var is the
// supported override (`test-helpers/state-dir-env.ts` uses the same one).
const FIXTURE_ROOT = fs.mkdtempSync(
  path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "system-entry-live-push-"),
);
const PREVIOUS_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
process.env.PLAYER_ONE_STATE_DIR = FIXTURE_ROOT;

const { closeSessionsDb, setSessionsDbPathForTests } = await import("../config/sessions/sessions-db.js");
setSessionsDbPathForTests(path.join(FIXTURE_ROOT, "sessions.db"));

const { SessionStore } = await import("../config/sessions/session-store.js");
const { loadConfig } = await import("../config/config.js");
const { onSessionTranscriptUpdate } = await import("../sessions/transcript-events.js");
const { clearSessionTranscriptKeyCache, resolveSessionKeyForTranscriptFile } =
  await import("./session-transcript-key.js");
const { loadCombinedSessionStoreForGateway } = await import("./session-utils.js");
const { appendSystemEntry, appendSystemEntryToTranscript } = await import("./system-entry.js");

/**
 * Sessions in the fixture index. The tenant has 5788; this is the smallest
 * count that makes the keyless control block by a margin a loaded box cannot
 * erase, and it costs a couple of seconds to build.
 */
const SESSIONS = 1500;
/** Agent stores to spread them over, as the tenant does. */
const AGENTS = 22;
/**
 * Ceiling for the keyless fallback, which is now a REGRESSION GUARD rather than
 * a control (#735).
 *
 * This used to assert a FLOOR: the keyless path had to block for more than 50 ms
 * at this fixture size, or the ratio it was compared against meant nothing. That
 * was honest while `resolveSessionKeyForTranscriptFile` walked every namespace
 * -- the whole point of the test was that the keyed path avoided a walk that
 * really did block.
 *
 * #735 replaced that walk with indexed candidate lookups, so the floor now fails
 * for the right reason: the bad path stopped being bad. The assertion is
 * inverted rather than deleted, because the thing worth defending is that
 * neither path blocks -- a future change that reintroduces a scan behind this
 * resolver is exactly what should fail here.
 */
const KEYLESS_CEILING_MS = 50;
/** Tries per arm; the lowest worst lag counts. */
const ATTEMPTS = 3;

function agentIdFor(index: number): string {
  return index === 0 ? "main" : `agent${index}`;
}

function storePathFor(agentId: string): string {
  const dir = path.join(FIXTURE_ROOT, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sessions.json");
}

function sessionIdFor(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

/** A real pi session file: a v3 header and one chained message entry, so the
 *  bounded tail writer takes its fast path exactly as it does in production. */
function writeTranscript(file: string, sessionId: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date(0).toISOString(),
    cwd: path.dirname(file),
  });
  const first = JSON.stringify({
    type: "message",
    id: "00000001",
    parentId: null,
    timestamp: new Date(1000).toISOString(),
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  });
  fs.writeFileSync(file, `${header}\n${first}\n`);
}

function startLoopLagProbe(checkMs = 10): {
  worst: () => number;
  ticks: () => number;
  stop: () => void;
} {
  let worst = 0;
  let ticks = 0;
  let last = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - last - checkMs;
    last = now;
    ticks += 1;
    if (lag > worst) {
      worst = lag;
    }
  }, checkMs);
  return {
    worst: () => worst,
    ticks: () => ticks,
    stop: () => clearInterval(handle),
  };
}

/** Wait on real timers without occupying the loop, so the probe can tick. */
function idle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The margins on every run, not only on a red one: vitest buffers a file's
 * console output and prints it only on failure, so the numbers behind the ratio
 * go to fd 1 (see `system-entry-append-block.test.ts`, same reason).
 */
function report(line: string): void {
  fs.writeSync(1, `${line}\n`);
}

/**
 * The gateway's two transcript listeners, reproduced at the one line that
 * matters (`server.impl.ts:1482` and `:1499`), with a count of how often the
 * fallback resolution actually ran.
 */
function installGatewayShapedListeners(): {
  keys: (string | undefined)[];
  resolves: () => number;
  stop: () => void;
} {
  const keys: (string | undefined)[] = [];
  let resolves = 0;
  const listener = (update: SessionTranscriptUpdate): void => {
    if (update.sessionKey) {
      keys.push(update.sessionKey);
      return;
    }
    resolves += 1;
    keys.push(resolveSessionKeyForTranscriptFile(update.sessionFile));
  };
  // Two SEPARATE closures: the subscriber set is a Set, so registering one
  // function twice would register it once and quietly halve what is measured.
  const offOne = onSessionTranscriptUpdate((update) => listener(update));
  const offTwo = onSessionTranscriptUpdate((update) => listener(update));
  return {
    keys,
    resolves: () => resolves,
    stop: () => {
      offOne();
      offTwo();
    },
  };
}

describe("a system entry names its session on the live push", () => {
  let targetKey: string;
  let targetTranscript: string;

  beforeAll(async () => {
    for (let index = 0; index < SESSIONS; index++) {
      const agentId = agentIdFor(index % AGENTS);
      await SessionStore.upsert(storePathFor(agentId), `agent:${agentId}:dashboard:${sessionIdFor(index + 1)}`, {
        sessionId: sessionIdFor(index + 1),
        updatedAt: 1_700_000_000_000 + index,
      });
    }
    // The session the COMBINED store iterates last, so the keyless control pays
    // the whole walk -- which is what a session the gateway has not seen before
    // costs, and every one of the shakedown's `setProject` notices was one.
    const combined = Object.keys(loadCombinedSessionStoreForGateway(loadConfig(), "test").store);
    targetKey = combined[combined.length - 1] ?? "";
    const sessionId = SessionStore.get(storePathFor(targetKey.split(":")[1] ?? "main"), targetKey)?.sessionId ?? "";
    targetTranscript = path.join(
      FIXTURE_ROOT,
      "agents",
      targetKey.split(":")[1] ?? "main",
      "sessions",
      `${sessionId}.jsonl`,
    );
    writeTranscript(targetTranscript, sessionId);
  }, 120_000);

  afterAll(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    if (PREVIOUS_STATE_DIR === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = PREVIOUS_STATE_DIR;
    }
    try {
      fs.rmSync(FIXTURE_ROOT, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("hands the listeners the key, so none of them resolves it from the file", () => {
    const listeners = installGatewayShapedListeners();
    try {
      clearSessionTranscriptKeyCache();
      const keyed = appendSystemEntry({
        sessionKey: targetKey,
        type: "system-notice",
        text: "moved to Project",
        severity: "info",
      });
      expect(keyed.ok).toBe(true);
      // Two listeners, two updates, no resolution: this is the whole fix.
      expect(listeners.keys).toEqual([targetKey, targetKey]);
      expect(listeners.resolves()).toBe(0);

      // THE CONTROL, and the equivalence proof in one: the same append with no
      // key falls back to the walk -- and the key it arrives at is the key the
      // writer handed over above, so nothing downstream can tell the two apart.
      clearSessionTranscriptKeyCache();
      const keyless = appendSystemEntryToTranscript({
        transcriptPath: targetTranscript,
        type: "system-notice",
        text: "moved to Project, the slow way",
        severity: "info",
      });
      expect(keyless.ok).toBe(true);
      expect(listeners.resolves()).toBe(2);
      expect(listeners.keys.slice(2)).toEqual([targetKey, targetKey]);
    } finally {
      listeners.stop();
    }
  }, 120_000);

  it("canonicalises the key the way the resolver does, including a legacy mixed-case key", async () => {
    // The store holds normalised keys, so the raw key a caller passes is not
    // always the key the resolver returns. `agent:main:MAIN` is the sharp case:
    // pass it through unchanged and the live push would name a session nobody
    // is subscribed to. The writer sends the canonical key instead.
    const sessionId = sessionIdFor(900_001);
    const storePath = storePathFor("main");
    await SessionStore.upsert(storePath, "agent:main:MAIN", {
      sessionId,
      updatedAt: Date.now(),
    });
    const transcript = path.join(FIXTURE_ROOT, "agents", "main", "sessions", `${sessionId}.jsonl`);
    writeTranscript(transcript, sessionId);

    const listeners = installGatewayShapedListeners();
    try {
      clearSessionTranscriptKeyCache();
      const resolverAnswer = resolveSessionKeyForTranscriptFile(transcript);
      const appended = appendSystemEntry({
        sessionKey: "agent:main:MAIN",
        type: "system-notice",
        text: "a notice on a legacy-cased key",
      });
      expect(appended.ok).toBe(true);
      expect(listeners.resolves()).toBe(0);
      expect(listeners.keys[0]).toBe(resolverAnswer);
      expect(listeners.keys[0]).not.toBe("agent:main:MAIN");
    } finally {
      listeners.stop();
    }
  }, 120_000);

  it("does not pay the session-index walk, and nor does the keyless path any more", async () => {
    const listeners = installGatewayShapedListeners();
    /**
     * The loop's worst lag across one append, over ATTEMPTS tries, and the lowest wins. A walk of the
     * session index blocks the loop on EVERY try, so a regression keeps the lowest high. A
     * loaded runner's one stall lands on one try and not the others (battery 4.0.26: 54 ms against a
     * 50 ms ceiling, passing alone on every runner).
     */
    async function lowestWorst(append: () => { ok: boolean }): Promise<number> {
      let lowest = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        // A cleared cache each time: a session the gateway has not seen before is exactly the case
        // the tenant blocks on.
        clearSessionTranscriptKeyCache();
        const probe = startLoopLagProbe();
        await idle(60);
        const appended = append();
        await idle(60);
        probe.stop();
        expect(appended.ok).toBe(true);
        lowest = Math.min(lowest, probe.worst());
      }
      return lowest;
    }
    try {
      const keyedWorst = await lowestWorst(() =>
        appendSystemEntry({
          sessionKey: targetKey,
          type: "system-notice",
          text: "keyed notice",
        }),
      );
      // The control last, so its own heap churn cannot inflate the arm above it.
      const keylessWorst = await lowestWorst(() =>
        appendSystemEntryToTranscript({
          transcriptPath: targetTranscript,
          type: "system-notice",
          text: "keyless notice",
        }),
      );

      report(
        `[live-push-key] sessions=${SESSIONS} keyed worst=${keyedWorst}ms keyless worst=${keylessWorst}ms resolves=${listeners.resolves()}`,
      );

      // Neither path walks the store any more. The keyed one never did; the
      // keyless one used to pay 852 to 1252 ms at the tenant's 5788 sessions,
      // and pays indexed lookups now.
      expect(keylessWorst).toBeLessThan(KEYLESS_CEILING_MS);
      expect(keyedWorst).toBeLessThan(KEYLESS_CEILING_MS);
    } finally {
      listeners.stop();
    }
  }, 120_000);
});
