import { afterEach, describe, expect, it, vi } from "vitest";
import { noteIdleTurnEnded, noteIdleTurnQueued } from "../agents/compaction-idle-turns.js";
import type { SessionCompactionOutcome, SessionCompactionRequest } from "../agents/compaction-request.js";
import { LONGEST_PROMPT_CACHE_LIFETIME_MS } from "../agents/pi-embedded-runner/prompt-cache-lifetime.js";
import type { RunEmbeddedPiAgentParams } from "../agents/pi-embedded-runner/run/params.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { idleSessionSnapshot } from "./idle-compaction-session.js";
import {
  createIdleCompactionTimer,
  type IdleCompactionTimerDeps,
  installIdleCompactionTimer,
  readIdleCompactionChecks,
} from "./idle-compaction.js";

/**
 * The idle timer's shell, with a fake clock and the real read of a session's
 * compaction settings over fixture rows: arming at a turn's end, cancelling
 * when a turn is queued, the check when it fires, the re-arm after a restart,
 * and the kinds of chat it never arms for
 * (private-repo/1p/plans/session-compaction-strategies/sections/09-testing.md#what-the-tests-hold).
 */

const MINUTE_MS = 60_000;
const START = 1_800_000_000_000;
const CHAT = "agent:main:chat:idle";
const STARTED_AT = START - 30_000;

/** Claude on an hour's cache, a 200,000-token window. */
const CONFIG = {
  models: {
    providers: {
      anthropic: {
        baseUrl: "https://models.invalid",
        api: "anthropic-messages",
        models: [
          {
            id: "claude-test",
            name: "Claude test",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 32_000,
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      compaction: { mode: "safeguard" },
      models: { "anthropic/claude-test": { params: { cacheRetention: "long" } } },
    },
  },
} as unknown as PlayerOneConfig;

function row(
  over: { startedAt?: number; promptTokens?: number; turn?: Record<string, unknown> } & Partial<SessionEntry> = {},
): SessionEntry {
  const { startedAt = STARTED_AT, promptTokens = 150_000, turn = {}, ...rest } = over; // secret-scan-ok -- token count
  return {
    sessionId: "s-1",
    updatedAt: startedAt,
    modelProvider: "anthropic",
    model: "claude-test",
    // A base of 20,000: the threshold at 40% is 92,000.
    measuredBasePrompt: { tokens: 20_000, provider: "anthropic", model: "claude-test" },
    lastTurn: {
      sessionId: "s-1",
      // The operator's own turn in the web chat, which is what has idle on by default.
      turn: {
        sessionId: "s-1",
        sessionFile: "/sessions/s-1.jsonl",
        workspaceDir: "/workspace",
        trigger: "user",
        senderIsOwner: true,
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        ...turn,
      },
      request: {
        startedAt,
        provider: "anthropic",
        model: "claude-test",
        api: "anthropic-messages",
        authProfileId: "anthropic:work",
        promptTokens,
      },
    },
    ...rest,
  } as SessionEntry;
}

type Scheduled = { run: () => void; at: number; cancelled: boolean; ran: boolean };

function harness(initialRows: Record<string, SessionEntry>, startAt = START) {
  const rows = new Map(Object.entries(initialRows));
  const clock = { now: startAt };
  const scheduled: Scheduled[] = [];
  const compact = vi.fn(
    async (_request: SessionCompactionRequest): Promise<SessionCompactionOutcome> => ({
      status: "compacted",
      episodeId: "cmp-1",
      by: "cache_call",
    }),
  );
  const compactedSince = vi.fn((_params: { transcriptPath: string; startedAt: number }): boolean | "unknown" => false);
  const listRecentSessions = vi.fn(async (_since: number) =>
    [...rows.keys()].map((sessionKey) => ({ sessionKey, agentId: "main" })),
  );
  const deps: IdleCompactionTimerDeps = {
    now: () => clock.now,
    schedule: (run, delayMs) => {
      const item: Scheduled = { run, at: clock.now + delayMs, cancelled: false, ran: false };
      scheduled.push(item);
      return () => {
        item.cancelled = true;
      };
    },
    readSession: ({ sessionKey }) =>
      idleSessionSnapshot({
        cfg: CONFIG,
        sessionKey,
        entry: rows.get(sessionKey),
        agentId: "main",
        transcriptPath: "/sessions/s-1.jsonl",
      }),
    compactedSince,
    compact,
    listRecentSessions,
  };
  const timer = createIdleCompactionTimer(deps);
  const advanceTo = async (at: number) => {
    clock.now = at;
    for (const item of scheduled) {
      if (!item.cancelled && !item.ran && item.at <= at) {
        item.ran = true;
        item.run();
      }
    }
    await timer.settled();
  };
  const live = () => scheduled.filter((item) => !item.cancelled && !item.ran);
  return { timer, rows, clock, compact, compactedSince, listRecentSessions, advanceTo, live };
}

let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
});

describe("arming the idle check", () => {
  it("arms at a turn's end for a chat over its threshold, to fire 54 minutes after its last request on an hour", () => {
    const { timer, live } = harness({ [CHAT]: row() });
    timer.observer.turnEnded({ sessionKey: CHAT });
    expect(timer.checks(CHAT)).toEqual({
      nextCheck: { at: STARTED_AT + 54 * MINUTE_MS, lastRequestStartedAt: STARTED_AT },
    });
    expect(live()).toHaveLength(1);
    expect(live()[0]?.at).toBe(STARTED_AT + 54 * MINUTE_MS);
  });

  it("arms nothing for a chat under its threshold with the base counted, or one turned off", () => {
    const { timer } = harness({
      under: row({ promptTokens: 91_999 }), // secret-scan-ok -- token count
      off: row({ compaction: { idle: { enabled: false } } }),
    });
    expect(timer.arm({ sessionKey: "under" })).toEqual({ arm: false, reason: "under_threshold" });
    expect(timer.arm({ sessionKey: "off" })).toEqual({ arm: false, reason: "off" });
  });

  it("arms nothing by default for a sub-agent's session, a scheduled task's or one a manager leads", () => {
    const { timer } = harness({
      "agent:main:subagent:worker-1": row(),
      "agent:main:cron:job-1": row(),
      "agent:main:chat:spawned": row({ spawnedBy: "agent:main:main" }),
    });
    for (const sessionKey of ["agent:main:subagent:worker-1", "agent:main:cron:job-1", "agent:main:chat:spawned"]) {
      expect(timer.arm({ sessionKey })).toEqual({ arm: false, reason: "chat_kind" });
    }
    expect(timer.checks("agent:main:subagent:worker-1")).toEqual({});
  });

  it("arms nothing by default for a chat an app on the HTTP API, a hook or a channel contact drives", () => {
    const { timer } = harness({
      "agent:main:openai:5f7c": row({
        turn: { inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } },
      }),
      "agent:main:hook:2c9e": row({ turn: { trigger: "cron" } }),
      "agent:main:telegram:direct:77": row({ turn: { senderIsOwner: false } }),
    });
    for (const sessionKey of ["agent:main:openai:5f7c", "agent:main:hook:2c9e", "agent:main:telegram:direct:77"]) {
      expect(timer.arm({ sessionKey })).toEqual({ arm: false, reason: "chat_kind" });
    }
  });

  it("arms a sub-agent's session whose own setting turns idle on", () => {
    const { timer } = harness({ "agent:main:subagent:worker-1": row({ compaction: { idle: { enabled: true } } }) });
    expect(timer.arm({ sessionKey: "agent:main:subagent:worker-1" })).toMatchObject({ arm: true });
  });

  it("cancels the check when a turn is queued, and the turn's end arms it for that turn's request", () => {
    const { timer, rows, live } = harness({ [CHAT]: row() });
    timer.observer.turnEnded({ sessionKey: CHAT });
    timer.observer.turnQueued({ sessionKey: CHAT });
    expect(timer.checks(CHAT)).toEqual({});
    expect(live()).toHaveLength(0);
    const newer = START + 5 * MINUTE_MS;
    rows.set(CHAT, row({ startedAt: newer }));
    timer.observer.turnEnded({ sessionKey: CHAT });
    expect(timer.checks(CHAT).nextCheck).toEqual({ at: newer + 54 * MINUTE_MS, lastRequestStartedAt: newer });
    expect(live()).toHaveLength(1);
  });
});

describe("the check when it fires", () => {
  it("compacts on the last reply's route and account through the compaction service, and keeps the outcome", async () => {
    const { timer, compact, compactedSince, advanceTo } = harness({ [CHAT]: row() });
    timer.observer.turnEnded({ sessionKey: CHAT });
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(compactedSince).toHaveBeenCalledWith({ transcriptPath: "/sessions/s-1.jsonl", startedAt: STARTED_AT });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: CHAT,
      sessionId: "s-1",
      source: "auto",
      autoCause: "idle",
      route: { provider: "anthropic", model: "claude-test", authProfileId: "anthropic:work" },
      onlyRoute: true,
      joinRunningTurn: false,
    });
    expect(timer.checks(CHAT)).toEqual({ lastCheck: { at: STARTED_AT + 54 * MINUTE_MS, outcome: "compacted" } });
  });

  it("compacts on the old model when the session's pin moved since, where the cache is", async () => {
    const { timer, rows, compact, advanceTo } = harness({ [CHAT]: row() });
    timer.observer.turnEnded({ sessionKey: CHAT });
    rows.set(CHAT, { ...row(), modelProvider: "openai", model: "gpt-new" });
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(compact.mock.calls[0]?.[0].route).toEqual({
      provider: "anthropic",
      model: "claude-test",
      authProfileId: "anthropic:work",
    });
  });

  it("skips a session compacted since its last request, and asks the service nothing", async () => {
    const { timer, compact, compactedSince, advanceTo } = harness({ [CHAT]: row() });
    compactedSince.mockReturnValue(true);
    timer.observer.turnEnded({ sessionKey: CHAT });
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(compact).not.toHaveBeenCalled();
    expect(timer.checks(CHAT).lastCheck).toMatchObject({ outcome: "skipped", reason: "compacted_since" });
  });

  it("skips when the row holds another request than the one it was armed for", async () => {
    const { timer, rows, compact, advanceTo } = harness({ [CHAT]: row() });
    timer.observer.turnEnded({ sessionKey: CHAT });
    rows.set(CHAT, row({ startedAt: START + MINUTE_MS }));
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(compact).not.toHaveBeenCalled();
    expect(timer.checks(CHAT).lastCheck).toMatchObject({ outcome: "skipped", reason: "request_changed" });
  });

  it("keeps the service's reason when a turn is under way or the route is down, with one attempt", async () => {
    const { timer, compact, advanceTo } = harness({ [CHAT]: row() });
    compact.mockResolvedValueOnce({ status: "not_compacted", reason: "turn_under_way" });
    timer.observer.turnEnded({ sessionKey: CHAT });
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    await advanceTo(STARTED_AT + 56 * MINUTE_MS);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(timer.checks(CHAT)).toEqual({
      lastCheck: { at: STARTED_AT + 54 * MINUTE_MS, outcome: "skipped", reason: "turn_under_way" },
    });
  });

  it("takes a failure for a skip and never throws", async () => {
    const { timer, compact, advanceTo } = harness({ [CHAT]: row() });
    compact.mockRejectedValueOnce(new TypeError("boom"));
    timer.observer.turnEnded({ sessionKey: CHAT });
    await advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(timer.checks(CHAT).lastCheck).toMatchObject({ outcome: "skipped", reason: "check_failed" });
  });
});

describe("after a gateway restart", () => {
  it("arms the check again from the rows active within the longest cache lifetime, at the same time", async () => {
    const before = harness({ [CHAT]: row() });
    before.timer.observer.turnEnded({ sessionKey: CHAT });
    const armedBefore = before.timer.checks(CHAT).nextCheck;
    before.timer.stop();

    const restartedAt = START + 20 * MINUTE_MS;
    const after = harness({ [CHAT]: row() }, restartedAt);
    await expect(after.timer.rearmAll()).resolves.toEqual({ scanned: 1, armed: 1, due: 0, cold: 0 });
    expect(after.listRecentSessions).toHaveBeenCalledWith(restartedAt - LONGEST_PROMPT_CACHE_LIFETIME_MS);
    expect(after.timer.checks(CHAT).nextCheck).toEqual(armedBefore);
    await after.advanceTo(STARTED_AT + 54 * MINUTE_MS);
    expect(after.compact).toHaveBeenCalledTimes(1);
  });

  it("does not compact a session whose cache went cold while the gateway was down", async () => {
    const restartedAt = STARTED_AT + 58 * MINUTE_MS;
    const { timer, compact, advanceTo } = harness(
      { [CHAT]: row(), warm: row({ startedAt: restartedAt - MINUTE_MS }) },
      restartedAt,
    );
    await expect(timer.rearmAll()).resolves.toEqual({ scanned: 2, armed: 1, due: 0, cold: 0 });
    expect(timer.checks(CHAT)).toEqual({});
    // The warm chat's own check, 54 minutes after its request a minute before the restart.
    await advanceTo(restartedAt + 53 * MINUTE_MS);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0].sessionKey).toBe("warm");
  });

  it("fires at once for a session past its time whose request the cut still counts on", async () => {
    const restartedAt = STARTED_AT + 55 * MINUTE_MS;
    const { timer, compact, advanceTo } = harness({ [CHAT]: row() }, restartedAt);
    await expect(timer.rearmAll()).resolves.toEqual({ scanned: 1, armed: 1, due: 1, cold: 0 });
    expect(timer.checks(CHAT).nextCheck?.at).toBe(restartedAt);
    await advanceTo(restartedAt);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("spreads the checks that fell due meanwhile three at a time, and drops those that would be cold by their turn", async () => {
    const restartedAt = STARTED_AT + 55 * MINUTE_MS;
    // Seven chats whose checks fell due while the gateway was down, their
    // caches going cold 35, 40, 45 ... 65 seconds after the restart.
    const keys = Array.from({ length: 7 }, (_, index) => `agent:main:chat:due-${index}`);
    const rows = Object.fromEntries(
      keys.map((key, index) => [key, row({ startedAt: restartedAt - 57 * MINUTE_MS + 35_000 + index * 5_000 })]),
    );
    const { timer, compact, advanceTo } = harness(rows, restartedAt);
    await expect(timer.rearmAll()).resolves.toEqual({ scanned: 7, armed: 6, due: 7, cold: 1 });
    // Three start now. The fourth's turn, at 20 seconds, leaves it 30 before
    // its cache goes cold at 50, too little, so it is dropped and the next
    // three take the second batch.
    const startsAfterRestart = keys.map((key) => {
      const at = timer.checks(key).nextCheck?.at;
      return at === undefined ? "none" : at - restartedAt;
    });
    expect(startsAfterRestart).toEqual([0, 0, 0, "none", 20_000, 20_000, 20_000]);
    await advanceTo(restartedAt);
    expect(compact).toHaveBeenCalledTimes(3);
    await advanceTo(restartedAt + 20_000);
    expect(compact).toHaveBeenCalledTimes(6);
    expect(compact.mock.calls.map((call) => call[0].sessionKey)).not.toContain(keys[3]);
  });
});

describe("the turns the runner reports", () => {
  const turn = (over: Partial<RunEmbeddedPiAgentParams>) =>
    ({ sessionId: "s-1", sessionKey: CHAT, prompt: "", runId: "r", timeoutMs: 1, ...over }) as RunEmbeddedPiAgentParams;

  it("a heartbeat's turn never arms a check of its own, and leaves the operator's armed for its request", () => {
    const { timer } = harness({ [CHAT]: row() });
    uninstall = installIdleCompactionTimer(timer);
    noteIdleTurnEnded(turn({ trigger: "user" }));
    const armed = readIdleCompactionChecks([CHAT]).nextCheck;
    expect(armed?.lastRequestStartedAt).toBe(STARTED_AT);
    noteIdleTurnQueued(turn({ trigger: "heartbeat" }));
    expect(readIdleCompactionChecks([CHAT])).toEqual({});
    // The heartbeat wrote no last request (run/session-last-turn.ts), so its end arms the operator's again.
    noteIdleTurnEnded(turn({ trigger: "heartbeat" }));
    expect(readIdleCompactionChecks([CHAT]).nextCheck).toEqual(armed);
  });

  it("a session only a heartbeat has run holds no last request and gets no check", () => {
    const { timer } = harness({ [CHAT]: row({ lastTurn: undefined }) });
    uninstall = installIdleCompactionTimer(timer);
    noteIdleTurnEnded(turn({ trigger: "heartbeat" }));
    expect(readIdleCompactionChecks([CHAT])).toEqual({});
  });

  it("ignores a run that only compacts, so idle's own run neither cancels nor re-arms", () => {
    const { timer } = harness({ [CHAT]: row() });
    uninstall = installIdleCompactionTimer(timer);
    noteIdleTurnEnded(turn({ trigger: "user" }));
    noteIdleTurnQueued(turn({ compactOnly: { operationId: "cmp-1", requestSource: "auto" } }));
    expect(readIdleCompactionChecks([CHAT]).nextCheck).toBeDefined();
  });

  it("reaches no timer once the gateway has stopped it", () => {
    const { timer, live } = harness({ [CHAT]: row() });
    installIdleCompactionTimer(timer)();
    noteIdleTurnEnded(turn({ trigger: "user" }));
    expect(live()).toHaveLength(0);
    expect(readIdleCompactionChecks([CHAT])).toEqual({});
  });
});
