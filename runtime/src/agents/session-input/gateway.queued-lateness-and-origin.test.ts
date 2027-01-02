import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { SubagentRunParams } from "../../plugins/runtime/types.js";
import { resetAllLanes } from "../../process/command-queue.js";
import { turnIsInside, turnProvenanceStamp } from "../../sessions/message-origin.js";
import { captureEnv } from "../../test-utils/env.js";
import { harnessTargetRefusal } from "../harness-permissions/index.js";
import { resetSessionLastTurnsForTests } from "../pi-embedded-runner/run/session-last-turn.js";
import { resolveOperatorDeviceRefusal } from "../tools/policy/operator-devices.js";
import { readTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { createGatewaySessionInputDeliveryService } from "./gateway.js";
import { SESSION_INPUT_LATE_EVENT } from "./queued-message-lateness.js";
import { createSessionInputQueueStore } from "./store.js";

/**
 * End-to-end replay tests (T-7e2c9a14b5f3):
 *
 * 1. `queue(origin: "operator") -> restart -> replay -> harness send + 1 hop`:
 *    proves origin survives SQLite persistence, restart reclaim and replay, and
 *    reaches both the replayed turn and one teammate hop further.
 * 2. Real-shaped superseded replay across restart:
 *    an older message queued while a later message from the same sender steers
 *    and completes gets the delayed banner with send time, age, restart flag,
 *    and `"superseded by <time> message"`, logs `evt=session-input-late`, and
 *    uses an indexed O(1) lookup (no table scan).
 * 3. Trust regression (fail-closed):
 *    an unstamped `inter_session` message from an operator-owned session stays
 *    outside on replay and one hop further (no fallback to sessionOrigin).
 * 4. Non-restart delayed delivery (50 min) shows `no gateway restart` on both
 *    steer and turn fallback; fresh `< 60 s` non-superseded sends get no banner.
 */

const MAI = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
const OPS_LEAD = "agent:ops-manager:subagent:a2a-f4b40d95-8b98-4e10-b26d-cc39f65dc59f";
const ARC_LEAD = "agent:arc-manager:subagent:a2a-c43eb3df-9336-42fe-a2a1-3f20d7cf560e";
const ROLLER = "agent:daedalus:subagent:a2a-d92f021b-78d5-4116-b0fe-cba0a6d05934";
const CODER = "agent:agy-pc:acp:69620798-6047-4b3e-8084-744a6fac615c";

const SENT_1134 = Date.parse("2026-12-02T10:34:11.520Z");
const SENT_1155 = Date.parse("2026-12-02T10:55:52.000Z");
const SENT_1400 = Date.parse("2026-12-02T13:00:00.000Z");
const BOOT_1403 = Date.parse("2026-12-02T13:03:44.000Z");
const REPLAY_1404 = Date.parse("2026-12-02T13:04:03.523Z");

const cfg = {
  agents: {
    defaults: { subagents: { maxSpawnDepth: 3 } },
    list: [
      { id: "main", default: true },
      { id: "ops-manager" },
      { id: "arc-manager" },
      { id: "daedalus" },
      { id: "agy-pc" },
    ],
  },
} as PlayerOneConfig;

const fixture = vi.hoisted(() => {
  const state = { dir: "" };
  const sessions = new Map<string, Record<string, unknown>>();
  const steerCalls: Array<{ sessionId: string; text: string; displayText?: string; opts?: Record<string, unknown> }> =
    [];
  let steerHandler: (
    sessionId: string,
    text: string,
    opts?: { onDrained?: () => void; displayText?: string },
  ) => boolean = () => false;
  return {
    state,
    sessions,
    steerCalls,
    setSteerHandler(
      fn: (sessionId: string, text: string, opts?: { onDrained?: () => void; displayText?: string }) => boolean,
    ) {
      steerHandler = fn;
    },
    reset() {
      sessions.clear();
      steerCalls.length = 0;
      steerHandler = () => false;
    },
    loadSessionEntry(sessionKey: string) {
      const entry = sessions.get(sessionKey);
      return {
        cfg,
        entry,
        canonicalKey: sessionKey,
        storePath: `${state.dir}/sessions.json`,
      };
    },
    steerIntoActiveRun(
      sessionId: string,
      text: string,
      opts?: { onDrained?: () => void; displayText?: string } & Record<string, unknown>,
    ) {
      steerCalls.push({ sessionId, text, displayText: opts?.displayText, opts });
      return steerHandler(sessionId, text, opts);
    },
  };
});

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => fixture.loadSessionEntry(sessionKey),
}));

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) => fixture.sessions.get(sessionKey),
  loadSessionStore: () => Object.fromEntries(fixture.sessions.entries()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = fixture.sessions.get(sessionKey);
    return entry ? { entry, key: sessionKey } : undefined;
  },
}));

vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

vi.mock("../steering.js", () => ({
  steerIntoActiveRun: (
    sessionId: string,
    text: string,
    opts?: { onDrained?: () => void; displayText?: string } & Record<string, unknown>,
  ) => fixture.steerIntoActiveRun(sessionId, text, opts),
  steerSystemEntryIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../team-chat/reply-tool.js", () => ({
  giveTeamChatReplyTool: vi.fn(async () => undefined),
  teamChatReplyTool: () => "teammate_send",
}));

let envRestore: ReturnType<typeof captureEnv> | undefined;
let tmpDir = "";
const activeServices: Array<{ stop(): void }> = [];

function seedTopology(): void {
  const transcript = path.join(tmpDir, "roller.jsonl");
  fs.writeFileSync(transcript, "", "utf8");
  fixture.sessions.set(MAI, {
    sessionId: "s-mai",
    chatType: "direct",
    channel: "webchat",
    origin: { provider: "webchat", surface: "webchat", chatType: "direct" },
  });
  fixture.sessions.set(OPS_LEAD, {
    sessionId: "s-ops",
    messageOrigin: "operator",
    spawnedBy: MAI,
    reportsTo: MAI,
  });
  fixture.sessions.set(ARC_LEAD, {
    sessionId: "s-arc",
    messageOrigin: "operator",
    spawnedBy: MAI,
    reportsTo: MAI,
  });
  fixture.sessions.set(ROLLER, {
    sessionId: "s-roller",
    sessionFile: transcript,
    messageOrigin: "operator",
    spawnedBy: OPS_LEAD,
    reportsTo: OPS_LEAD,
  });
  fixture.sessions.set(CODER, {
    sessionId: "s-coder",
    messageOrigin: "operator",
    spawnedBy: ARC_LEAD,
    reportsTo: ARC_LEAD,
  });
}

function teammateSendRow(params: {
  idempotencyKey: string;
  text: string;
  fromSessionKey?: string;
  fromAgentId?: string;
  origin?: "operator";
  replyId?: string;
}) {
  const fromSessionKey = params.fromSessionKey ?? OPS_LEAD;
  const fromAgentId = params.fromAgentId ?? "ops-manager";
  return {
    sessionKey: ROLLER,
    idempotencyKey: params.idempotencyKey,
    steerMode: "interrupt" as const,
    input: {
      kind: "user" as const,
      text: params.text,
      inputProvenance: {
        kind: "inter_session" as const,
        sourceSessionKey: fromSessionKey,
        sourceChannel: "webchat",
        sourceTool: "teammate",
        ...(params.origin ? { origin: params.origin } : {}),
      },
      teamChat: {
        record: {
          threadId: "b471b6eb-b7b3-49c7-a0ed-ce147a99db36",
          fromAgentId,
          fromSessionKey,
          toAgentId: "daedalus",
          toSessionKey: ROLLER,
          deliveryMode: "wake" as const,
          direction: "incoming" as const,
          replyId: params.replyId ?? `reply-${params.idempotencyKey}`,
        },
      },
    },
  };
}

function startGatewayInstance(options: {
  clock: () => number;
  processStartedAt: number;
  dispatched: SubagentRunParams[];
  waitForRun?: (params: { runId: string; timeoutMs?: number }) => Promise<{ status: "ok" }>;
}) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const store = createSessionInputQueueStore(getPlayerOneDb());
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger,
    now: options.clock,
    processStartedAt: options.processStartedAt,
    subagent: {
      waitForRun: vi.fn(options.waitForRun ?? (async () => ({ status: "ok" as const }))),
    },
    runFromStoredAuthority: vi.fn(async (params: SubagentRunParams) => {
      options.dispatched.push(params);
      return { runId: params.idempotencyKey ?? "run-1" };
    }),
  });
  activeServices.push(service);
  return { service, store, logger };
}

beforeEach(() => {
  envRestore = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-queued-lateness-"));
  fixture.state.dir = tmpDir;
  process.env.PLAYER_ONE_STATE_DIR = tmpDir;
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  fixture.reset();
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
  seedTopology();
});

afterEach(() => {
  for (const service of activeServices.splice(0)) {
    service.stop();
  }
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  resetSessionLastTurnsForTests();
  resetRunTurnOriginsForTest();
  resetAllLanes();
  fixture.reset();
  envRestore?.restore();
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = "";
  }
});

describe("queued teammate replay: origin preservation, lateness banner, and fail-closed trust", () => {
  it("queue(origin: operator) -> restart -> replay -> harness send + 1 hop keeps operator origin and shows restart banner", async () => {
    const db = getPlayerOneDb();
    const storeBeforeRestart = createSessionInputQueueStore(db);
    storeBeforeRestart.enqueue(
      teammateSendRow({
        idempotencyKey: "teammate:toolu_op_1134",
        text: "Moss: prep roll 42 on ef55ed27ca.",
        origin: "operator",
      }),
      { now: SENT_1134 },
    );

    // Gateway restarts at 14:03:44 and replays the queued row at 14:04:03.
    let nowMs = REPLAY_1404;
    const dispatched: SubagentRunParams[] = [];
    const gw = startGatewayInstance({
      clock: () => nowMs,
      processStartedAt: BOOT_1403,
      dispatched,
    });
    gw.service.start();
    await gw.service.drainNow();
    await gw.service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    const run = dispatched[0];
    expect(run.message).toBe(
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); " +
        "crossed gateway restart. Verify it is still current before acting.]\n\n" +
        "Moss: prep roll 42 on ef55ed27ca.",
    );
    expect(run.inputProvenance).toMatchObject({
      kind: "inter_session",
      sourceSessionKey: OPS_LEAD,
      sourceTool: "teammate",
      origin: "operator",
    });

    const lateLines = gw.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(`evt=${SESSION_INPUT_LATE_EVENT} `));
    expect(lateLines).toHaveLength(1);
    expect(lateLines[0]).toContain("sentAt=2026-12-02T10:34:11.520Z");
    expect(lateLines[0]).toContain("crossedRestart=true");
    expect(lateLines[0]).toContain("superseded=false");

    // Replayed turn resolves inside ("operator") and can drive a harness + paired PC.
    const replayedTurn = readTurnOrigin({
      sessionKey: ROLLER,
      inputProvenance: run.inputProvenance,
    });
    expect(replayedTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(turnIsInside(replayedTurn)).toBe(true);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER,
        sender: { sessionKey: ROLLER, sandboxed: false, origin: replayedTurn },
      }),
    ).toBeUndefined();
    expect(
      resolveOperatorDeviceRefusal(
        {
          sessionKey: ROLLER,
          origin: replayedTurn,
          turnAct: true,
        },
        "computer",
      ),
    ).toBeUndefined();

    // One hop further: roller reports to Arc lead -> Arc lead can still message its coder.
    const nextHopTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: ROLLER,
        sourceTool: "teammate",
        ...turnProvenanceStamp(replayedTurn),
      },
    });
    expect(nextHopTurn).toMatchObject({ origin: "operator", passedOn: true });
    expect(turnIsInside(nextHopTurn)).toBe(true);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: nextHopTurn },
      }),
    ).toBeUndefined();
  });

  it("flags a queued message overtaken by a newer delivery from the same sender (ignoring other senders) with an O(1) index", async () => {
    const db = getPlayerOneDb();
    let nowMs = SENT_1134 - 20 * 60_000;
    const dispatched1: SubagentRunParams[] = [];
    const gw1 = startGatewayInstance({
      clock: () => nowMs,
      processStartedAt: SENT_1134 - 60 * 60_000,
      dispatched: dispatched1,
      // Hold ROLLER's running turn open so 11:34 stays in FIFO behind it (matching mai's 3-hour steered turn).
      waitForRun: () => new Promise(() => undefined),
    });

    // Active turn already running on ROLLER (consumeOnClaim settles its own queue row on claim).
    gw1.store.enqueue(
      {
        sessionKey: ROLLER,
        idempotencyKey: "active-turn:b19dd4ff",
        steerMode: "defer",
        consumeOnClaim: true,
        input: {
          kind: "system",
          type: "gateway-restart",
          text: "Continue prior turn.",
        },
      },
      { now: nowMs },
    );
    gw1.service.start();
    await vi.waitFor(() => {
      expect(dispatched1).toHaveLength(1);
    });

    // Moss's 11:34 message hits origin_mismatch on steer and falls back to FIFO behind the active run.
    nowMs = SENT_1134;
    fixture.setSteerHandler((_sessionId, text, opts) => {
      if (text.includes("ef55ed27ca")) {
        return false;
      }
      queueMicrotask(() => opts?.onDrained?.());
      return true;
    });
    const olderMoss = await gw1.service.deliver(
      teammateSendRow({
        idempotencyKey: "teammate:toolu_01FfBvCYkpHxoGRRiLjHFioY",
        text: "Moss: #839 merged. Prep now on ef55ed27ca.",
        origin: "operator",
      }),
    );
    expect(olderMoss.status).toBe("queued");

    // Later Moss message (11:55:52) steers into the active run and drains -> settles processed.
    nowMs = SENT_1155;
    const newerMoss = await gw1.service.deliver(
      teammateSendRow({
        idempotencyKey: "teammate:toolu_0165P88c3bcUYbXKkpowjGpq",
        text: "Moss: roll 42 target is a046ac5293.",
        origin: "operator",
      }),
    );
    expect(newerMoss.status).toBe("queued");
    await vi.waitFor(() => {
      expect(
        gw1.store.deliveryStatus({
          sessionKey: ROLLER,
          idempotencyKey: "teammate:toolu_0165P88c3bcUYbXKkpowjGpq",
        }).status,
      ).toBe("processed");
    });

    // A newer message from a DIFFERENT sender (Mai at 14:00) also steers and drains.
    nowMs = SENT_1400;
    await gw1.service.deliver(
      teammateSendRow({
        idempotencyKey: "teammate:mai_1400",
        text: "Mai: noted, standing by.",
        fromSessionKey: MAI,
        fromAgentId: "main",
        origin: "operator",
      }),
    );
    await vi.waitFor(() => {
      expect(
        gw1.store.deliveryStatus({
          sessionKey: ROLLER,
          idempotencyKey: "teammate:mai_1400",
        }).status,
      ).toBe("processed");
    });
    expect(
      gw1.store.deliveryStatus({
        sessionKey: ROLLER,
        idempotencyKey: "teammate:toolu_01FfBvCYkpHxoGRRiLjHFioY",
      }).status,
    ).toBe("queued");
    gw1.service.stop();

    // Restart at 14:03:44, no active run; 11:34 row replays at 14:04:03.
    fixture.setSteerHandler(() => false);
    nowMs = REPLAY_1404;
    const dispatched2: SubagentRunParams[] = [];
    const gw2 = startGatewayInstance({
      clock: () => nowMs,
      processStartedAt: BOOT_1403,
      dispatched: dispatched2,
    });
    gw2.service.start();
    await gw2.service.drainNow();
    await gw2.service.waitForIdle();

    expect(dispatched2).toHaveLength(1);
    const replayed = dispatched2[0];
    expect(replayed.message).toContain(
      "[Delayed queued message: sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); " +
        "crossed gateway restart; superseded by 2026-12-02T10:55:52.000Z message.",
    );
    // Must cite Moss's 11:55:52 message, NOT Mai's 14:00:00 message.
    expect(replayed.message).not.toContain("2026-12-02T13:00:00.000Z");

    const lateLines = gw2.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(`evt=${SESSION_INPUT_LATE_EVENT} `));
    expect(lateLines).toHaveLength(1);
    expect(lateLines[0]).toContain("superseded=true");
    expect(lateLines[0]).toContain("supersededByAt=2026-12-02T10:55:52.000Z");

    // Prove O(1) indexed query plan (no full table scan).
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT latest_created_at FROM session_input_sender_watermarks WHERE session_key = ? AND source_session_key = ?",
      )
      .all(ROLLER, OPS_LEAD) as Array<{ detail?: string }>;
    const detail = plan.map((row) => row.detail ?? "").join(" ");
    expect(detail).toMatch(/SEARCH session_input_sender_watermarks USING (PRIMARY KEY|INDEX)/u);
    expect(detail).not.toContain("SCAN");
  });

  it("keeps unstamped inter_session from an operator-owned session outside on replay and one hop further (fail-closed, no laundering)", async () => {
    const storeBeforeRestart = createSessionInputQueueStore(getPlayerOneDb());
    // Exact 11:34 pre-#839 / fail-closed shape: from operator-owned OPS_LEAD, but no origin field.
    storeBeforeRestart.enqueue(
      teammateSendRow({
        idempotencyKey: "teammate:unstamped_1134",
        text: "Moss: unstamped legacy or fail-closed order.",
        origin: undefined,
      }),
      { now: SENT_1134 },
    );

    let nowMs = REPLAY_1404;
    const dispatched: SubagentRunParams[] = [];
    const gw = startGatewayInstance({
      clock: () => nowMs,
      processStartedAt: BOOT_1403,
      dispatched,
    });
    gw.service.start();
    await gw.service.drainNow();
    await gw.service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    const run = dispatched[0];
    // Banner still fires so the receiver sees it is stale.
    expect(run.message).toContain("sent 2026-12-02T10:34:11.520Z (2 h 30 min ago); crossed gateway restart");
    // Origin MUST remain absent (never laundered to OPS_LEAD's sessionOrigin "operator").
    expect(run.inputProvenance?.origin).toBeUndefined();

    const replayedTurn = readTurnOrigin({
      sessionKey: ROLLER,
      inputProvenance: run.inputProvenance,
    });
    expect(replayedTurn.origin).toBeUndefined();
    expect(turnIsInside(replayedTurn)).toBe(false);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER,
        sender: { sessionKey: ROLLER, sandboxed: false, origin: replayedTurn },
      }),
    ).toBeDefined();
    expect(
      resolveOperatorDeviceRefusal(
        {
          sessionKey: ROLLER,
          origin: replayedTurn,
          turnAct: true,
        },
        "computer",
      ),
    ).toBeDefined();

    // One hop further stays outside too.
    const nextHopTurn = readTurnOrigin({
      sessionKey: ARC_LEAD,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: ROLLER,
        sourceTool: "teammate",
        ...turnProvenanceStamp(replayedTurn),
      },
    });
    expect(nextHopTurn.origin).toBeUndefined();
    expect(turnIsInside(nextHopTurn)).toBe(false);
    expect(
      await harnessTargetRefusal({
        cfg,
        targetSessionKey: CODER,
        sender: { sessionKey: ARC_LEAD, sandboxed: false, origin: nextHopTurn },
      }),
    ).toBeDefined();
  });

  it("adds banner on delayed non-restart steer (50 min) and omits banner on fresh (< 60 s) non-superseded sends", async () => {
    const base = Date.parse("2026-12-02T08:25:42.000Z");
    let nowMs = base + 50 * 60_000;
    const dispatched: SubagentRunParams[] = [];
    const gw = startGatewayInstance({
      clock: () => nowMs,
      processStartedAt: base - 60_000,
      dispatched,
    });

    gw.store.enqueue(
      teammateSendRow({
        idempotencyKey: "teammate:delayed_steer_50m",
        text: "Moss: delayed 50 min order.",
        origin: "operator",
      }),
      { now: base },
    );
    fixture.setSteerHandler((_sessionId, _text, opts) => {
      queueMicrotask(() => opts?.onDrained?.());
      return true;
    });
    gw.service.start();
    await gw.service.drainNow();
    await gw.service.waitForIdle();

    expect(fixture.steerCalls).toHaveLength(1);
    expect(fixture.steerCalls[0]?.text).toContain(
      "[Delayed queued message: sent 2026-12-02T08:25:42.000Z (50 min ago); no gateway restart.",
    );
    expect(fixture.steerCalls[0]?.displayText).toBe(fixture.steerCalls[0]?.text);
    const lateLines = gw.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(`evt=${SESSION_INPUT_LATE_EVENT} `));
    expect(lateLines).toHaveLength(1);
    expect(lateLines[0]).toContain("crossedRestart=false");

    // Fresh (< 60 s) message from a new sender: no banner, no evt=session-input-late.
    nowMs = base + 55 * 60_000;
    fixture.setSteerHandler(() => false);
    gw.store.enqueue(
      teammateSendRow({
        idempotencyKey: "teammate:fresh_5s",
        text: "Arc lead: fresh check-in.",
        fromSessionKey: ARC_LEAD,
        fromAgentId: "arc-manager",
        origin: "operator",
      }),
      { now: nowMs - 5_000 },
    );
    await gw.service.drainNow();
    await gw.service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toBe("Arc lead: fresh check-in.");
    const lateLinesAfterFresh = gw.logger.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(`evt=${SESSION_INPUT_LATE_EVENT} `));
    expect(lateLinesAfterFresh).toHaveLength(1);
  });
});

describe("a team message that joins a running turn says how many earlier ones of its sender still wait", () => {
  const T0 = Date.parse("2026-12-02T08:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const one = (sent: string) =>
    `[Earlier message waiting: 1 earlier message from this sender (sent ${sent}) was still waiting when this one was passed on. If you haven't had it yet, it comes separately.]`;
  const clock = { ms: T0 };

  // ROLLER's turn stays open. A text with "refused" never joins it (as an origin refusal), any other text joins and drains.
  async function busyRoller() {
    clock.ms = T0;
    const dispatched: SubagentRunParams[] = [];
    const gw = startGatewayInstance({
      clock: () => clock.ms,
      processStartedAt: T0 - 60 * 60_000,
      dispatched,
      waitForRun: () => new Promise(() => undefined),
    });
    gw.store.enqueue(
      {
        sessionKey: ROLLER,
        idempotencyKey: "active-turn",
        steerMode: "defer",
        consumeOnClaim: true,
        input: { kind: "system", type: "gateway-restart", text: "Continue prior turn." },
      },
      { now: T0 },
    );
    gw.service.start();
    await vi.waitFor(() => {
      expect(dispatched).toHaveLength(1);
    });
    fixture.setSteerHandler((_sessionId, text, opts) => {
      if (text.includes("refused")) {
        (opts as { onRejected?: (reason: string) => void } | undefined)?.onRejected?.("origin_mismatch");
        return false;
      }
      queueMicrotask(() => opts?.onDrained?.());
      return true;
    });
    return gw;
  }

  async function sendAt(
    gw: Awaited<ReturnType<typeof busyRoller>>,
    atMs: number,
    row: Parameters<typeof teammateSendRow>[0],
  ) {
    clock.ms = atMs;
    await gw.service.deliver(teammateSendRow({ origin: "operator", ...row }));
  }

  async function joined(gw: Awaited<ReturnType<typeof busyRoller>>, idempotencyKey: string) {
    await vi.waitFor(() => {
      expect(gw.store.deliveryStatus({ sessionKey: ROLLER, idempotencyKey }).status).toBe("processed");
    });
  }

  const joinedText = (body: string) => fixture.steerCalls.filter((call) => call.text.includes(body)).at(-1)?.text;

  it("puts the line in front of a message that joins while one earlier from the same sender waits", async () => {
    const gw = await busyRoller();
    await sendAt(gw, T0 + 1_000, { idempotencyKey: "a", text: "A refused: merge conditions." });
    await sendAt(gw, T0 + 120_000, { idempotencyKey: "b", text: "B: release now." });
    await joined(gw, "b");

    expect(joinedText("B: release now.")).toBe(`${one(iso(T0 + 1_000))}\n\nB: release now.`);
    expect(gw.store.deliveryStatus({ sessionKey: ROLLER, idempotencyKey: "a" }).status).toBe("queued");
  });

  it("counts several and names the oldest send time, never the waiting text", async () => {
    const gw = await busyRoller();
    await sendAt(gw, T0 + 1_000, { idempotencyKey: "a1", text: "A1 refused: secret condition one." });
    await sendAt(gw, T0 + 2_000, { idempotencyKey: "a2", text: "A2 refused: secret condition two." });
    await sendAt(gw, T0 + 120_000, { idempotencyKey: "b", text: "B: release now." });
    await joined(gw, "b");

    const text = joinedText("B: release now.");
    expect(text).toBe(
      `[Earlier message waiting: 2 earlier messages from this sender (the oldest sent ${iso(T0 + 1_000)}) were still waiting when this one was passed on. Any you haven't had yet come separately.]\n\nB: release now.`,
    );
    expect(text).not.toContain("secret condition");
  });

  it("leaves a message unchanged when nothing waits, and does not count another sender's waiting message", async () => {
    const gw = await busyRoller();
    await sendAt(gw, T0 + 1_000, { idempotencyKey: "alone", text: "Alone: first message." });
    await joined(gw, "alone");
    expect(joinedText("Alone: first message.")).toBe("Alone: first message.");

    await sendAt(gw, T0 + 2_000, {
      idempotencyKey: "primary",
      text: "Primary refused: other sender.",
      fromSessionKey: MAI,
      fromAgentId: "main",
    });
    await sendAt(gw, T0 + 3_000, { idempotencyKey: "b", text: "B: not overtaking Primary." });
    await joined(gw, "b");
    expect(joinedText("B: not overtaking Primary.")).toBe("B: not overtaking Primary.");
  });

  it("reads nothing for a message with no sender key, and reads once for a team message", async () => {
    const gw = await busyRoller();
    const read = vi.spyOn(gw.store, "earlierWaitingFromSender");
    clock.ms = T0 + 1_000;
    await gw.service.deliver({
      sessionKey: ROLLER,
      idempotencyKey: "plain",
      steerMode: "interrupt",
      // A team message whose provenance names no sending session: it may interrupt, and carries no sender key.
      input: {
        kind: "user",
        text: "Plain: no sender.",
        inputProvenance: { kind: "inter_session", sourceChannel: "webchat", sourceTool: "teammate" },
      },
    });
    await joined(gw, "plain");
    expect(read).not.toHaveBeenCalled();
    expect(joinedText("Plain: no sender.")).toBe("Plain: no sender.");

    await sendAt(gw, T0 + 2_000, { idempotencyKey: "team", text: "Team: has a sender." });
    await joined(gw, "team");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("lets the message join without the line when the count fails", async () => {
    const gw = await busyRoller();
    vi.spyOn(gw.store, "earlierWaitingFromSender").mockImplementation(() => {
      throw new Error("unreadable row with a private words");
    });
    await sendAt(gw, T0 + 1_000, { idempotencyKey: "a", text: "A refused: waits." });
    await sendAt(gw, T0 + 2_000, { idempotencyKey: "b", text: "B: still joins." });
    await joined(gw, "b");

    expect(joinedText("B: still joins.")).toBe("B: still joins.");
    const warnings = gw.logger.warn.mock.calls.map(([line]) => String(line));
    expect(warnings.some((line) => line.includes("earlier waiting messages not counted"))).toBe(true);
    expect(warnings.join("\n")).not.toContain("private words");
  });

  it("keeps the line true when the earlier message then arrives on its own, with its own delayed banner", async () => {
    const gw = await busyRoller();
    await sendAt(gw, T0 + 1_000, { idempotencyKey: "a", text: "A refused: merge conditions." });
    await sendAt(gw, T0 + 120_000, { idempotencyKey: "b", text: "B: release now." });
    await joined(gw, "b");
    expect(joinedText("B: release now.")).toContain(one(iso(T0 + 1_000)));
    gw.service.stop();

    fixture.setSteerHandler(() => false);
    clock.ms = T0 + 2 * 60 * 60_000;
    const dispatched: SubagentRunParams[] = [];
    const gw2 = startGatewayInstance({ clock: () => clock.ms, processStartedAt: clock.ms - 60_000, dispatched });
    gw2.service.start();
    await gw2.service.drainNow();
    await gw2.service.waitForIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.message).toContain(`superseded by ${iso(T0 + 120_000)} message`);
    expect(dispatched[0]?.message).toContain("A refused: merge conditions.");
    expect(dispatched[0]?.message).not.toContain("Earlier message waiting");
  });
});
