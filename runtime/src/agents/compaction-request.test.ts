import { describe, expect, it, vi } from "vitest";
import { captureVerboseLogs } from "../../test/helpers/extensions/log-capture.js";
import {
  chooseCompactOnlyTurn,
  requestSessionCompaction,
  type SessionCompactionDeps,
  type SessionCompactionRequest,
} from "./compaction-request.js";
import type { SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";

/**
 * "Compact now", `/compact` and idle ask the compaction service for one
 * compaction (private-repo/1p/plans/session-compaction-strategies/sections/05-outside-a-live-turn.md):
 * with a turn running it joins that turn at its next seam, with none a run that
 * only compacts repeats the session's last turn, and with one under way the
 * request joins it. The effects are handed in, so each branch is read off values.
 */

const SESSION_KEY = "agent:main:aa:chat";
const SESSION_ID = "session-1";

function lastTurn(overrides: Partial<SessionLastTurn> = {}): SessionLastTurn {
  return {
    sessionId: SESSION_ID,
    sessionKey: SESSION_KEY,
    sessionFile: "/tmp/session-1.jsonl",
    workspaceDir: "/tmp/workspace",
    provider: "anthropic",
    model: "claude-test",
    ...overrides,
  };
}

function request(overrides: Partial<SessionCompactionRequest> = {}): SessionCompactionRequest {
  return { sessionKey: SESSION_KEY, sessionId: SESSION_ID, source: "user", ...overrides };
}

function baseDeps() {
  const latched = new Set<string>();
  const base = {
    offerToRunningTurn: vi.fn<SessionCompactionDeps["offerToRunningTurn"]>(() => ({
      accepted: false,
      reason: "no_live_run",
    })),
    turnUnderWay: vi.fn<SessionCompactionDeps["turnUnderWay"]>(() => false),
    readLastTurn: vi.fn<SessionCompactionDeps["readLastTurn"]>(() => lastTurn()),
    latchRequest: vi.fn<SessionCompactionDeps["latchRequest"]>((sessionKey) => {
      if (latched.has(sessionKey)) {
        return { episodeId: "cmp-first", started: false };
      }
      latched.add(sessionKey);
      return { episodeId: "cmp-first", started: true };
    }),
    releaseRequest: vi.fn<SessionCompactionDeps["releaseRequest"]>((sessionKey) => {
      latched.delete(sessionKey);
    }),
    runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
      compacted: true,
      tokensAfter: 9_000,
    })),
    fallback: vi.fn<NonNullable<SessionCompactionDeps["fallback"]>>(async () => ({
      ok: true,
      compacted: true,
      tokensAfter: 7_000,
    })),
    onCompacted: vi.fn<NonNullable<SessionCompactionDeps["onCompacted"]>>(),
    onStarted: vi.fn<NonNullable<SessionCompactionDeps["onStarted"]>>(),
  };
  return base;
}

type Effects = ReturnType<typeof baseDeps>;

/** The effects, each a mock, with some replaced; `fallback: undefined` takes the fallback away. */
function deps(overrides: Partial<Effects & SessionCompactionDeps> = {}): Effects & Partial<SessionCompactionDeps> {
  return { ...baseDeps(), ...overrides } as Effects & Partial<SessionCompactionDeps>;
}

describe("a compaction someone asks for", () => {
  it("joins the running turn, which compacts at its next seam, and starts nothing of its own", async () => {
    const effects = deps({
      offerToRunningTurn: vi.fn<SessionCompactionDeps["offerToRunningTurn"]>(() => ({ accepted: true })),
    });

    const outcome = await requestSessionCompaction(request({ aliasKeys: ["agent:main:aa:CHAT"] }), effects);

    expect(outcome).toEqual({ status: "joined_turn" });
    expect(effects.offerToRunningTurn).toHaveBeenCalledWith([SESSION_KEY, "agent:main:aa:CHAT"]);
    expect(effects.latchRequest).not.toHaveBeenCalled();
    expect(effects.runCompactOnly).not.toHaveBeenCalled();
    expect(effects.fallback).not.toHaveBeenCalled();
  });

  it("with no turn running, runs a compaction that repeats the session's last turn, on the new call", async () => {
    const effects = deps();

    const outcome = await requestSessionCompaction(request(), effects);

    expect(outcome).toEqual({ status: "compacted", episodeId: "cmp-first", by: "cache_call", tokensAfter: 9_000 });
    expect(effects.runCompactOnly).toHaveBeenCalledOnce();
    expect(effects.runCompactOnly.mock.calls[0]?.[0]).toMatchObject({ turn: lastTurn(), episodeId: "cmp-first" });
    expect(effects.onStarted).toHaveBeenCalledWith("cmp-first");
    expect(effects.onCompacted).toHaveBeenCalledWith(9_000);
    expect(effects.fallback).not.toHaveBeenCalled();
    // The episode's end goes to the chat with its outcome (compaction-activity.ts).
    expect(effects.releaseRequest).toHaveBeenCalledWith(SESSION_KEY, "cmp-first", { completed: true });
    expect(effects.latchRequest).toHaveBeenCalledWith(SESSION_KEY, { requestSource: "user" });
  });

  it("says the summary call's cache read and write on the compacted line, and returns them", async () => {
    const usage = { input: 1_844, output: 12_373, cacheRead: 697_766, cacheWrite: 0 };
    const effects = deps({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: true,
        tokensAfter: 9_000,
        usage,
      })),
    });
    const logs = captureVerboseLogs();
    try {
      const outcome = await requestSessionCompaction(request({ source: "auto", autoCause: "idle" }), effects);

      expect(outcome).toEqual({
        status: "compacted",
        episodeId: "cmp-first",
        by: "cache_call",
        tokensAfter: 9_000,
        usage,
      });
      const line = logs
        .text()
        .split("\n")
        .find((entry) => entry.includes("evt=compaction_request outcome=compacted by=cache_call"));
      expect(line).toContain("cacheRead=697766 cacheWrite=0 input=1844 output=12373");
      expect(line).toContain("episode=cmp-first");
    } finally {
      logs.restore();
    }
  });

  it("makes no paid call while the chat's account pools can't be read, and ends the episode saying so", async () => {
    const effects = deps({
      accountPoolsUnreadable: vi.fn(() => true),
      inspectPreCompactionCheck: vi.fn(() => ({ state: "none" as const })),
    });

    const outcome = await requestSessionCompaction(request(), effects);

    expect(outcome).toEqual({ status: "not_compacted", episodeId: "cmp-first", reason: "account_pools_unreadable" });
    expect(effects.runCompactOnly).not.toHaveBeenCalled();
    expect(effects.fallback).not.toHaveBeenCalled();
    expect(effects.releaseRequest).toHaveBeenCalledWith(SESSION_KEY, "cmp-first", {
      completed: false,
      reason: "account_pools_unreadable",
    });
  });

  it("joins a compaction already under way, so a second request makes no second compaction", async () => {
    const effects = deps();
    let releaseFirst: () => void = () => undefined;
    effects.runCompactOnly.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ compacted: true });
        }),
    );

    const first = requestSessionCompaction(request(), effects);
    const second = await requestSessionCompaction(request(), effects);
    releaseFirst();

    expect(second).toEqual({ status: "joined", episodeId: "cmp-first" });
    expect(await first).toMatchObject({ status: "compacted", by: "cache_call" });
    expect(effects.runCompactOnly).toHaveBeenCalledOnce();
  });

  it("falls back to the separate compactor, under the same episode, when the run makes no compaction", async () => {
    const effects = deps({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "call_not_made",
      })),
    });

    const outcome = await requestSessionCompaction(request(), effects);

    expect(outcome).toEqual({ status: "compacted", episodeId: "cmp-first", by: "compactor", tokensAfter: 7_000 });
    expect(effects.fallback).toHaveBeenCalledWith("cmp-first");
    expect(effects.onCompacted).toHaveBeenCalledWith(7_000);
  });

  it("reports a compactor that ran and had nothing to compact as a quiet skip, and one that failed as a failure", async () => {
    const quiet = deps({
      fallback: vi.fn<NonNullable<SessionCompactionDeps["fallback"]>>(async () => ({ ok: true, compacted: false })),
    });
    expect(await requestSessionCompaction(request({ instructions: "keep the decisions" }), quiet)).toEqual({
      status: "not_compacted",
      episodeId: "cmp-first",
      reason: "nothing_to_compact",
      declined: true,
      benign: true,
    });

    // pi's own refusal of a cut that leaves nothing before it is nothing to compact, as the chat says (roll 35).
    const emptyCut = deps({
      fallback: vi.fn<NonNullable<SessionCompactionDeps["fallback"]>>(async () => ({
        ok: true,
        compacted: false,
        reason: "nothing to compact",
      })),
    });
    expect(await requestSessionCompaction(request({ instructions: "keep the decisions" }), emptyCut)).toEqual({
      status: "not_compacted",
      episodeId: "cmp-first",
      reason: "nothing to compact",
      declined: true,
      benign: true,
    });

    // A refusal is declined, not benign, and keeps the compactor's reason for the chat to word.
    for (const reason of ["base_prompt_exceeds_model_window", "keep_recent_consumed_history"]) {
      const refused = deps({
        fallback: vi.fn<NonNullable<SessionCompactionDeps["fallback"]>>(async () => ({
          ok: true,
          compacted: false,
          reason,
        })),
      });
      expect(await requestSessionCompaction(request({ instructions: "keep the decisions" }), refused)).toEqual({
        status: "not_compacted",
        episodeId: "cmp-first",
        reason,
        declined: true,
      });
      expect(refused.releaseRequest).toHaveBeenCalledWith(SESSION_KEY, "cmp-first", {
        completed: false,
        reason,
        declined: true,
      });
    }

    const failed = deps({
      fallback: vi.fn<NonNullable<SessionCompactionDeps["fallback"]>>(async () => ({
        ok: false,
        compacted: false,
        reason: "provider unavailable",
      })),
    });
    expect(await requestSessionCompaction(request({ instructions: "keep the decisions" }), failed)).toEqual({
      status: "not_compacted",
      episodeId: "cmp-first",
      reason: "provider unavailable",
    });
  });

  it("falls back when the run throws, and still releases the session", async () => {
    const effects = deps({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => {
        throw new Error("no account");
      }),
    });

    const outcome = await requestSessionCompaction(request(), effects);

    expect(outcome).toMatchObject({ status: "compacted", by: "compactor" });
    expect(effects.releaseRequest).toHaveBeenCalledOnce();
  });

  it("skips, and writes nothing, when the run makes no compaction and the caller gave no fallback", async () => {
    const effects = deps({
      fallback: undefined,
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "route_unavailable",
      })),
    });

    const outcome = await requestSessionCompaction(request({ onlyRoute: true }), effects);

    expect(outcome).toEqual({ status: "not_compacted", episodeId: "cmp-first", reason: "route_unavailable" });
    expect(effects.onCompacted).not.toHaveBeenCalled();
    expect(effects.releaseRequest).toHaveBeenCalledOnce();
    expect(effects.releaseRequest).toHaveBeenCalledWith(SESSION_KEY, "cmp-first", {
      completed: false,
      reason: "route_unavailable",
    });
  });

  it("goes to the separate compactor at once when there are summary instructions, without joining a turn", async () => {
    const effects = deps({
      offerToRunningTurn: vi.fn<SessionCompactionDeps["offerToRunningTurn"]>(() => ({ accepted: true })),
    });

    const outcome = await requestSessionCompaction(request({ instructions: "keep the decisions" }), effects);

    expect(outcome).toMatchObject({ status: "compacted", by: "compactor" });
    expect(effects.offerToRunningTurn).not.toHaveBeenCalled();
    expect(effects.runCompactOnly).not.toHaveBeenCalled();
  });

  it("never repeats a last turn recorded for an earlier transcript of the session", async () => {
    const effects = deps({
      readLastTurn: vi.fn<SessionCompactionDeps["readLastTurn"]>(() => lastTurn({ sessionId: "before-reset" })),
    });

    const outcome = await requestSessionCompaction(request(), effects);

    expect(effects.runCompactOnly).not.toHaveBeenCalled();
    expect(effects.fallback).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ status: "compacted", by: "compactor" });
  });

  it("repeats the caller's record of the last turn over this process's, with the route it names", async () => {
    const stored = lastTurn({ provider: "openai", model: "gpt-test" });
    const effects = deps({ readLastTurn: vi.fn<SessionCompactionDeps["readLastTurn"]>(() => undefined) });
    const asked = request({
      turn: stored,
      route: { provider: "openai", model: "gpt-test", authProfileId: "openai:work" },
      onlyRoute: true,
      source: "auto",
    });

    await requestSessionCompaction(asked, effects);

    expect(effects.runCompactOnly.mock.calls[0]?.[0]).toMatchObject({ turn: stored, request: asked });
  });

  it("for idle, never joins a turn: one running or waiting means a skip, and nothing is latched", async () => {
    const effects = deps({ turnUnderWay: vi.fn<SessionCompactionDeps["turnUnderWay"]>(() => true) });

    const outcome = await requestSessionCompaction(request({ joinRunningTurn: false, source: "auto" }), effects);

    expect(outcome).toEqual({ status: "not_compacted", reason: "turn_under_way" });
    expect(effects.offerToRunningTurn).not.toHaveBeenCalled();
    expect(effects.latchRequest).not.toHaveBeenCalled();
  });

  it("for an operator request with pre-compaction pins, emits one plain notice first, runs one check turn, and passes confirmed pins", async () => {
    const order: string[] = [];
    const pin = {
      id: "text:p1",
      kind: "text" as const,
      value: "Save learnings before compacting.",
      by: { operator: true as const },
      at: 1_000,
      triggers: ["pre-compaction" as const],
    };
    const inspectPreCompactionCheck = vi.fn(() => ({
      state: "eligible" as const,
      pins: [pin],
      loadedTools: ["journal"],
    }));
    const emitPreCompactionNotice = vi.fn(async () => {
      order.push("notice");
    });
    const runPreCompactionCheck = vi.fn(async () => {
      order.push("check");
      return { status: "confirmed" as const, confirmedPins: [pin.id] };
    });
    const effects = deps({
      inspectPreCompactionCheck,
      emitPreCompactionNotice,
      runPreCompactionCheck,
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => {
        order.push("compact");
        return { compacted: true, tokensAfter: 8_500 };
      }),
    });

    const outcome = await requestSessionCompaction(request({ source: "user" }), effects);

    expect(outcome).toEqual({ status: "compacted", episodeId: "cmp-first", by: "cache_call", tokensAfter: 8_500 });
    expect(order).toEqual(["notice", "check", "compact"]);
    expect(emitPreCompactionNotice).toHaveBeenCalledOnce();
    expect(emitPreCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: SESSION_KEY,
        episodeId: "cmp-first",
        event: "started",
      }),
    );
    expect(runPreCompactionCheck).toHaveBeenCalledOnce();
    expect(effects.runCompactOnly.mock.calls[0]?.[0]?.request.confirmedPins).toEqual([pin.id]);
  });

  it("for an operator request without pre-compaction pins, emits no notice and runs no check turn", async () => {
    const inspectPreCompactionCheck = vi.fn(() => ({ state: "none" as const }));
    const emitPreCompactionNotice = vi.fn();
    const runPreCompactionCheck = vi.fn();
    const effects = deps({
      inspectPreCompactionCheck,
      emitPreCompactionNotice,
      runPreCompactionCheck,
    });

    const outcome = await requestSessionCompaction(request({ source: "user" }), effects);

    expect(outcome).toMatchObject({ status: "compacted", by: "cache_call" });
    expect(emitPreCompactionNotice).not.toHaveBeenCalled();
    expect(runPreCompactionCheck).not.toHaveBeenCalled();
  });

  it("still compacts when the pre-compaction check hits its 60 s cap or escapes unconfirmed", async () => {
    const pin = {
      id: "text:p1",
      kind: "text" as const,
      value: "Save learnings before compacting.",
      by: { operator: true as const },
      at: 1_000,
      triggers: ["pre-compaction" as const],
    };
    const emitPreCompactionNotice = vi.fn();
    const runPreCompactionCheck = vi.fn(async () => ({
      status: "escaped" as const,
      reason: "timeout" as const,
      confirmedPins: [],
    }));
    const effects = deps({
      inspectPreCompactionCheck: vi.fn(() => ({
        state: "eligible" as const,
        pins: [pin],
        loadedTools: [],
      })),
      emitPreCompactionNotice,
      runPreCompactionCheck,
    });

    const outcome = await requestSessionCompaction(request({ source: "user" }), effects);

    expect(outcome).toMatchObject({ status: "compacted", by: "cache_call" });
    expect(emitPreCompactionNotice).toHaveBeenCalledOnce();
    expect(runPreCompactionCheck).toHaveBeenCalledOnce();
    expect(effects.runCompactOnly.mock.calls[0]?.[0]?.request.confirmedPins).toBeUndefined();
  });

  it("does not shortcut-join a running turn when pre-compaction pins exist, tells the operator it waits for the current turn, and threads confirmed pins to fallback too", async () => {
    const pin = {
      id: "text:p1",
      kind: "text" as const,
      value: "Save learnings before compacting.",
      by: { operator: true as const },
      at: 1_000,
      triggers: ["pre-compaction" as const],
    };
    const emitPreCompactionNotice = vi.fn();
    const runPreCompactionCheck = vi.fn(async () => ({
      status: "confirmed" as const,
      confirmedPins: [pin.id],
    }));
    const effects = deps({
      turnUnderWay: vi.fn<SessionCompactionDeps["turnUnderWay"]>(() => true),
      offerToRunningTurn: vi.fn<SessionCompactionDeps["offerToRunningTurn"]>(() => ({ accepted: true })),
      inspectPreCompactionCheck: vi.fn(() => ({
        state: "eligible" as const,
        pins: [pin],
        loadedTools: ["oc_subagents"],
      })),
      emitPreCompactionNotice,
      runPreCompactionCheck,
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "call_not_made",
      })),
    });

    const outcome = await requestSessionCompaction(request({ source: "user" }), effects);

    expect(outcome).toEqual({ status: "compacted", episodeId: "cmp-first", by: "compactor", tokensAfter: 7_000 });
    expect(effects.offerToRunningTurn).not.toHaveBeenCalled();
    expect(emitPreCompactionNotice).toHaveBeenCalledOnce();
    expect(emitPreCompactionNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "started",
        text: expect.stringMatching(/waiting for the current turn/i),
      }),
    );
    expect(runPreCompactionCheck).toHaveBeenCalledOnce();
    expect(effects.fallback).toHaveBeenCalledWith("cmp-first", { confirmedPins: [pin.id] });
  });

  it("keeps the running-turn seam join and emits a plain skip-reason notice for skipped or unrunnable sessions", async () => {
    const pin = {
      id: "text:p1",
      kind: "text" as const,
      value: "Save learnings before compacting.",
      by: { operator: true as const },
      at: 1_000,
      triggers: ["pre-compaction" as const],
    };
    const emitSkipped = vi.fn();
    const runCheckSkipped = vi.fn();
    const acpIdleEffects = deps({
      inspectPreCompactionCheck: vi.fn(() => ({
        state: "skipped" as const,
        pins: [pin],
        reason: "acp" as const,
      })),
      emitPreCompactionNotice: emitSkipped,
      runPreCompactionCheck: runCheckSkipped,
    });

    await requestSessionCompaction(request({ source: "user" }), acpIdleEffects);
    expect(runCheckSkipped).not.toHaveBeenCalled();
    expect(emitSkipped).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "skipped",
        reason: "acp",
      }),
    );

    const emitNoTurnJoin = vi.fn();
    const noTurnRunningEffects = deps({
      readLastTurn: vi.fn<SessionCompactionDeps["readLastTurn"]>(() => undefined),
      offerToRunningTurn: vi.fn<SessionCompactionDeps["offerToRunningTurn"]>(() => ({ accepted: true })),
      inspectPreCompactionCheck: vi.fn(() => ({
        state: "eligible" as const,
        pins: [pin],
        loadedTools: [],
      })),
      emitPreCompactionNotice: emitNoTurnJoin,
      runPreCompactionCheck: vi.fn(),
    });

    const joined = await requestSessionCompaction(request({ source: "user" }), noTurnRunningEffects);
    expect(joined).toEqual({ status: "joined_turn" });
    expect(noTurnRunningEffects.offerToRunningTurn).toHaveBeenCalledOnce();
    expect(emitNoTurnJoin).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "skipped",
        reason: "no_last_turn",
      }),
    );

    const emitNoTurnIdle = vi.fn();
    const runCheckNoTurn = vi.fn();
    const noTurnEffects = deps({
      readLastTurn: vi.fn<SessionCompactionDeps["readLastTurn"]>(() => undefined),
      inspectPreCompactionCheck: vi.fn(() => ({
        state: "eligible" as const,
        pins: [pin],
        loadedTools: [],
      })),
      emitPreCompactionNotice: emitNoTurnIdle,
      runPreCompactionCheck: runCheckNoTurn,
    });

    await requestSessionCompaction(request({ source: "user" }), noTurnEffects);
    expect(runCheckNoTurn).not.toHaveBeenCalled();
    expect(emitNoTurnIdle).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "skipped",
        reason: "no_last_turn",
      }),
    );
    expect(noTurnEffects.fallback).toHaveBeenCalledOnce();
  });

  it("skips readLastTurn for instructions when preCheck is none, and fails open if inspectPreCompactionCheck throws", async () => {
    const instructionsEffects = deps({
      inspectPreCompactionCheck: vi.fn(() => ({ state: "none" as const })),
    });
    await requestSessionCompaction(request({ instructions: "keep decisions" }), instructionsEffects);
    expect(instructionsEffects.readLastTurn).not.toHaveBeenCalled();

    const throwingEffects = deps({
      inspectPreCompactionCheck: vi.fn(() => {
        throw new Error("store unreadable");
      }),
    });
    const outcome = await requestSessionCompaction(request({ source: "user" }), throwingEffects);
    expect(outcome).toMatchObject({ status: "compacted", by: "cache_call" });
  });
});

describe("the last turn a run that only compacts repeats", () => {
  it("is the caller's record first, then this process's", () => {
    const given = lastTurn({ model: "given" });
    expect(chooseCompactOnlyTurn({ given, recorded: lastTurn(), sessionId: SESSION_ID })).toEqual({ turn: given });
    expect(chooseCompactOnlyTurn({ recorded: lastTurn(), sessionId: SESSION_ID })).toEqual({ turn: lastTurn() });
  });

  it("is none when nothing was recorded, and none when it belongs to an earlier transcript", () => {
    expect(chooseCompactOnlyTurn({ sessionId: SESSION_ID })).toEqual({ turn: undefined, reason: "no_last_turn" });
    expect(chooseCompactOnlyTurn({ recorded: lastTurn({ sessionId: "old" }), sessionId: SESSION_ID })).toEqual({
      turn: undefined,
      reason: "last_turn_stale",
    });
  });
});
