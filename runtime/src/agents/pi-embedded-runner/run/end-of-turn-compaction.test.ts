import { describe, expect, it, vi } from "vitest";
import type { SessionCompactionDeps, SessionCompactionRequest } from "../../compaction-request.js";
import {
  queueEndOfTurnCompaction,
  type EndOfTurnCompactionDeps,
  type EndOfTurnCompactionParams,
} from "./end-of-turn-compaction.js";

// The trigger crossed on a turn's last reply: a run that only compacts, asked
// of the compaction service as the turn's run ends
// (session-compaction-strategies, section 03, "Where it compacts").

const params: EndOfTurnCompactionParams = {
  sessionKey: "agent:main:main",
  sessionId: "session-1",
  route: { provider: "anthropic", model: "claude-test", authProfileId: "profile-a" },
  compactor: {
    sessionId: "session-1",
    sessionFile: "/state/session-1.jsonl",
    workspaceDir: "/workspace",
    trigger: "local_player_one",
    currentTokenCount: 111_000,
  },
};

const liveSide: SessionCompactionDeps = {
  offerToRunningTurn: () => ({ accepted: true }),
  turnUnderWay: () => false,
  readLastTurn: () => undefined,
  latchRequest: () => ({ episodeId: "episode-1", started: true }),
  releaseRequest: () => undefined,
  runCompactOnly: async () => ({ compacted: true }),
};

function fakeDeps(outcome: Awaited<ReturnType<EndOfTurnCompactionDeps["request"]>> = { status: "joined_turn" }) {
  let given: { request: SessionCompactionRequest; deps: SessionCompactionDeps } | undefined;
  const deps = {
    request: vi.fn(async (request: SessionCompactionRequest, sessionDeps: SessionCompactionDeps) => {
      given = { request, deps: sessionDeps };
      return outcome;
    }),
    sessionDeps: vi.fn((own: Pick<SessionCompactionDeps, "fallback" | "onCompacted">) => ({ ...liveSide, ...own })),
    compact: vi.fn(async () => ({ ok: true, compacted: true, result: { tokensAfter: 30_000 } })),
    countCompaction: vi.fn(async () => undefined),
  } satisfies EndOfTurnCompactionDeps;
  return { deps, given: () => given! };
}

describe("queueEndOfTurnCompaction", () => {
  it("asks the service for the session's compaction before it returns, on the route of the turn's last reply", () => {
    const { deps, given } = fakeDeps();

    void queueEndOfTurnCompaction(params, deps);

    // Asked synchronously, so the run that only compacts is on the lane
    // behind the turn before the turn's run goes on.
    expect(deps.request).toHaveBeenCalledOnce();
    expect(given().request).toEqual({
      sessionKey: "agent:main:main",
      sessionId: "session-1",
      source: "auto",
      // Recorded on the episode's requested entry, so the list of compactions says the trigger started it.
      autoCause: "trigger",
      route: { provider: "anthropic", model: "claude-test", authProfileId: "profile-a" },
    });
  });

  it("keeps the source of a compaction the operator or the agent asked of a turn that did not serve it", async () => {
    for (const askedBy of ["user", "agent"] as const) {
      const { deps, given } = fakeDeps();

      void queueEndOfTurnCompaction({ ...params, askedBy }, deps);
      await given().deps.fallback!("episode-8");

      expect(given().request).toEqual({
        sessionKey: "agent:main:main",
        sessionId: "session-1",
        source: askedBy,
        route: params.route,
      });
      expect(deps.compact).toHaveBeenCalledWith({
        ...params.compactor,
        operationId: "episode-8",
        requestSource: askedBy,
      });
    }
  });

  it("never joins a running turn: the turn it follows has ended", () => {
    const { deps, given } = fakeDeps();

    void queueEndOfTurnCompaction(params, deps);

    expect(given().deps.offerToRunningTurn(["agent:main:main"])).toEqual({ accepted: false, reason: "no_live_run" });
  });

  it("falls back to the separate compactor under the same episode, as the runtime's own compaction", async () => {
    const { deps, given } = fakeDeps();

    void queueEndOfTurnCompaction(params, deps);
    const result = await given().deps.fallback!("episode-7");

    expect(deps.compact).toHaveBeenCalledWith({
      ...params.compactor,
      operationId: "episode-7",
      requestSource: "auto",
      autoCause: "trigger",
    });
    expect(result).toEqual({ ok: true, compacted: true, tokensAfter: 30_000 });
  });

  it("reports a fallback that failed as not compacted, with its reason", async () => {
    const { deps, given } = fakeDeps();
    deps.compact.mockResolvedValueOnce({ ok: false, compacted: true, reason: "provider error" } as never);

    void queueEndOfTurnCompaction(params, deps);

    expect(await given().deps.fallback!("episode-8")).toEqual({
      ok: false,
      compacted: false,
      reason: "provider error",
    });
  });

  it("counts a compaction it made on the session's record", async () => {
    const { deps, given } = fakeDeps();

    void queueEndOfTurnCompaction(params, deps);
    await given().deps.onCompacted?.(30_000);

    expect(deps.countCompaction).toHaveBeenCalledWith({ config: undefined, sessionKey: "agent:main:main" });
  });

  it("settles once the compaction does, and never throws when the service does", async () => {
    const { deps } = fakeDeps();
    deps.request.mockRejectedValueOnce(new Error("lane withdrawn"));

    await expect(queueEndOfTurnCompaction(params, deps)).resolves.toBeUndefined();
  });
});
