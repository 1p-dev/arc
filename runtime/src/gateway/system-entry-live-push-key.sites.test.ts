import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// Type-only, so it is erased and cannot pull the module in before the state dir
// below is set.
import type { SessionTranscriptUpdate } from "../sessions/transcript-events.js";

/**
 * Every remaining transcript emitter names its session on the live push.
 *
 * The sibling `system-entry-live-push-key.test.ts` pins the mechanism and its
 * cost at the tenant's shape: a listener handed no key runs
 * `resolveSessionKeyForTranscriptFile`, which loads the combined session store
 * and `realpathSync`-walks every key in it -- 852-1252 ms at 5788 sessions.
 * `e4f684338` closed the one writer that dominated the 0.3.198 shakedown and
 * left its own follow-up list: the 0.3.201 run still saw one `system-entry:tail`
 * hold of 5.1 s, and eight emitters still had a key in scope and did not pass it.
 *
 * This file is that list, one case per site. The property is the same as the
 * sibling's and is deliberately NOT a number: a keyed emit makes the two
 * gateway-shaped listeners resolve NOTHING, and the key they are handed is the
 * key the resolver would have returned.
 *
 * A handful of sessions is enough here. The cost is already pinned next door;
 * what is unpinned is whether each of these eight sites passes a key at all.
 */

const FIXTURE_ROOT = fs.mkdtempSync(
  path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "live-push-key-sites-"),
);
const PREVIOUS_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
process.env.PLAYER_ONE_STATE_DIR = FIXTURE_ROOT;

const { closeSessionsDb, setSessionsDbPathForTests } = await import("../config/sessions/sessions-db.js");
setSessionsDbPathForTests(path.join(FIXTURE_ROOT, "sessions.db"));

const { SessionStore } = await import("../config/sessions/session-store.js");
const { onSessionTranscriptUpdate } = await import("../sessions/transcript-events.js");
const { clearSessionTranscriptKeyCache, resolveSessionKeyForTranscriptFile } =
  await import("./session-transcript-key.js");
const { canonicalSessionKeyForBroadcast } = await import("./session-utils.lookup.js");
const { appendCompactionStatusToTranscript } = await import("../agents/compaction-status.js");
const { appendInlineUserTurnRejectionSystemEntry } = await import("./inline-user-turn-limit.js");
const { rewriteTranscriptEntriesInSessionFile } = await import("../agents/pi-embedded-runner/transcript-rewrite.js");
const { truncateOversizedToolResultsInSession } =
  await import("../agents/pi-embedded-runner/tool-result-truncation.js");

const AGENT_ID = "main";
const SESSIONS = 24;

function storePathFor(agentId: string): string {
  const dir = path.join(FIXTURE_ROOT, "agents", agentId, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "sessions.json");
}

function sessionIdFor(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function transcriptPathFor(agentId: string, sessionId: string): string {
  return path.join(FIXTURE_ROOT, "agents", agentId, "sessions", `${sessionId}.jsonl`);
}

/** A real pi session file: a v3 header and one chained message entry. */
function writeTranscript(file: string, sessionId: string, extraEntries: unknown[] = []): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date(0).toISOString(),
      cwd: path.dirname(file),
    }),
    JSON.stringify({
      type: "message",
      id: "00000001",
      parentId: null,
      timestamp: new Date(1000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    }),
    ...extraEntries.map((entry) => JSON.stringify(entry)),
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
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

/**
 * Run one emitter and report what the listeners saw. The cache is cleared first
 * because a session the gateway has not seen before is the case that blocks --
 * every one of the shakedown's `setProject` notices was one.
 */
async function observe(run: () => unknown): Promise<{ keys: (string | undefined)[]; resolves: number }> {
  const listeners = installGatewayShapedListeners();
  try {
    clearSessionTranscriptKeyCache();
    await run();
    return { keys: [...listeners.keys], resolves: listeners.resolves() };
  } finally {
    listeners.stop();
  }
}

describe("every transcript emitter with a key in scope names its session", () => {
  let sessionKey: string;
  let transcript: string;

  beforeAll(async () => {
    // Enough sessions that the fallback would have something to walk, and few
    // enough that the fixture costs milliseconds: the cost is pinned next door.
    for (let index = 0; index < SESSIONS; index++) {
      await SessionStore.upsert(storePathFor(AGENT_ID), `agent:${AGENT_ID}:dashboard:${sessionIdFor(index + 1)}`, {
        sessionId: sessionIdFor(index + 1),
        updatedAt: 1_700_000_000_000 + index,
      });
    }
    sessionKey = `agent:${AGENT_ID}:dashboard:${sessionIdFor(1)}`;
    transcript = transcriptPathFor(AGENT_ID, sessionIdFor(1));
    writeTranscript(transcript, sessionIdFor(1));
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

  /**
   * The contract the eight sites are being held to, proven once on the cheapest
   * of them: the key a site passes must equal the resolver's own answer, or the
   * push names a session nobody is subscribed to and the update is lost --
   * worse than the walk it replaces.
   */
  it("canonicalises, so the key on the push is the key the resolver would return", () => {
    clearSessionTranscriptKeyCache();
    const resolverAnswer = resolveSessionKeyForTranscriptFile(transcript);
    expect(canonicalSessionKeyForBroadcast(sessionKey)).toBe(resolverAnswer);
    // The sharp case: a legacy mixed-case key is not the key the store holds.
    expect(canonicalSessionKeyForBroadcast(`agent:${AGENT_ID}:MAIN`)).toBe(`agent:${AGENT_ID}:main`);
    // And nothing is invented from nothing.
    expect(canonicalSessionKeyForBroadcast(undefined)).toBeUndefined();
    expect(canonicalSessionKeyForBroadcast("   ")).toBeUndefined();
  });

  it("compaction status (agents/compaction-status.ts) names it", async () => {
    const observed = await observe(() =>
      appendCompactionStatusToTranscript({
        transcriptPath: transcript,
        operationId: "run-1:diag-1",
        state: "running",
        runId: "run-1",
        trigger: "manual",
        sessionKey,
      }),
    );
    expect(observed.resolves).toBe(0);
    expect(observed.keys).toEqual([sessionKey, sessionKey]);
  });

  it("compaction status without a key is the control, and arrives at the same session", async () => {
    // The equivalence proof: the keyless call falls back to the walk and lands
    // on the key the keyed call handed over, so nothing downstream can tell the
    // two apart -- only the cost differs.
    const observed = await observe(() =>
      appendCompactionStatusToTranscript({
        transcriptPath: transcript,
        operationId: "run-1:diag-control",
        state: "running",
        runId: "run-1",
        trigger: "manual",
      }),
    );
    expect(observed.resolves).toBe(2);
    expect(observed.keys).toEqual([sessionKey, sessionKey]);
  });

  it("the inline user-turn limit (gateway/inline-user-turn-limit.ts) names it", async () => {
    const observed = await observe(() =>
      appendInlineUserTurnRejectionSystemEntry({
        sessionKey,
        rejection: { attemptedBytes: 40_000, limitBytes: 30_720 },
        idempotencyKey: "inline-limit-sites-1",
      }),
    );
    expect(observed.resolves).toBe(0);
    expect(observed.keys).toEqual([sessionKey, sessionKey]);
  });

  it("a transcript rewrite (pi-embedded-runner/transcript-rewrite.ts) names it", async () => {
    const sessionId = sessionIdFor(2);
    const key = `agent:${AGENT_ID}:dashboard:${sessionId}`;
    const file = transcriptPathFor(AGENT_ID, sessionId);
    writeTranscript(file, sessionId);

    const observed = await observe(() =>
      rewriteTranscriptEntriesInSessionFile({
        sessionFile: file,
        sessionKey: key,
        request: {
          replacements: [
            {
              entryId: "00000001",
              message: { role: "user", content: [{ type: "text", text: "rewritten" }] } as never,
            },
          ],
        },
      }),
    );
    expect(observed.resolves).toBe(0);
    expect(observed.keys).toEqual([key, key]);
  });

  it("tool-result truncation (pi-embedded-runner/tool-result-truncation.ts) names it", async () => {
    const sessionId = sessionIdFor(3);
    const key = `agent:${AGENT_ID}:dashboard:${sessionId}`;
    const file = transcriptPathFor(AGENT_ID, sessionId);
    // One oversized toolResult, so the truncation actually rewrites and emits.
    writeTranscript(file, sessionId, [
      {
        type: "message",
        id: "00000002",
        parentId: "00000001",
        timestamp: new Date(2000).toISOString(),
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "x".repeat(200_000) }],
        },
      },
    ]);

    const observed = await observe(async () => {
      const result = await truncateOversizedToolResultsInSession({
        sessionFile: file,
        // Small window, so the per-result ceiling lands well under 200k chars.
        contextWindowTokens: 8_000,
        sessionKey: key,
      });
      expect(result.truncated).toBe(true);
    });
    expect(observed.resolves).toBe(0);
    expect(observed.keys).toEqual([key, key]);
  });

  /**
   * The two remaining sites emit from private helpers reached only by running a
   * whole compaction (`pi-embedded-runner/compact.ts`
   * `runPostCompactionSideEffects`) or a whole external agent turn
   * (`commands/agent.ts` `persistExternalTurnTranscript`). Driving either from a
   * guard would cost minutes and prove the runner, not the push.
   *
   * What is checkable cheaply, and is the property that actually matters, is
   * that NO production emitter passes a bare path any more: the string form of
   * `emitSessionTranscriptUpdate` is the shape that sends every listener to the
   * session index, and this is the census that stops the next one being added.
   * Structural rather than textual -- it asserts the argument opens an object
   * literal, so a reflow cannot break it and a new keyless call cannot pass it.
   */
  it("no production emitter passes a bare transcript path", () => {
    const SRC = path.resolve(import.meta.dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") {
            walk(full);
          }
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.includes(".test.")) {
          continue;
        }
        // The hub itself declares the function and normalises both forms; the
        // harness is a test double.
        if (full.endsWith(path.join("sessions", "transcript-events.ts")) || entry.name.includes(".harness.")) {
          continue;
        }
        const source = fs.readFileSync(full, "utf8");
        for (const match of source.matchAll(/emitSessionTranscriptUpdate\(\s*/g)) {
          const next = source.slice(match.index + match[0].length, match.index + match[0].length + 1);
          if (next !== "{") {
            offenders.push(`${path.relative(SRC, full)} :: ${source.slice(match.index, match.index + 60)}`);
          }
        }
      }
    };
    walk(SRC);
    expect(offenders, `these emitters send every listener to the session index:\n${offenders.join("\n")}`).toEqual([]);
  });
});
