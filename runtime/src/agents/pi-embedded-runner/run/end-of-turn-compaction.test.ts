import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCompactingEpisodeId, resetCompactingSessionsForTest } from "../../../gateway/session-activity.js";
import { subscribeDomainEvents } from "../../../infra/domain-events/bus.js";
import { markGatewayDraining, resetAllLanes } from "../../../process/command-queue.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../../test-helpers/state-dir-env.js";
import { resetCompactionActivityForTest } from "../../compaction-activity.js";
import { listCompactionsRefusedAtRestart } from "../../compaction-refused-at-restart.js";
import {
  requestSessionCompaction,
  type SessionCompactionDeps,
  type SessionCompactionRequest,
} from "../../compaction-request.js";
import { latchCompactionRequest, releaseCompactionRequest } from "../../compaction-service.js";
import type { CompactOnlyOutcome } from "./compact-only.js";
import { openCompactionCallSignal } from "./compaction-call-signal.js";
import {
  queueEndOfTurnCompaction,
  type EndOfTurnCompactionDeps,
  type EndOfTurnCompactionParams,
} from "./end-of-turn-compaction.js";
import type { SessionLastTurn } from "./session-last-turn.js";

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

describe("a compaction queued after the turn is one episode, under one id", () => {
  // The chat names the compaction's card by the id its chat.compaction.start
  // carries. The run that only compacts, and the separate compactor after it,
  // are handed that id and write every entry under it (the run's own call
  // joins the latched episode: run/compaction-call-signal.ts).
  const lastTurn = {
    sessionId: "session-1",
    sessionKey: params.sessionKey,
    agentId: "main",
    sessionFile: "/state/session-1.jsonl",
    workspaceDir: "/workspace",
    agentDir: "/state/agent",
    provider: "anthropic",
    model: "claude-test",
  } satisfies SessionLastTurn;

  let announced: Array<{ type: string; episodeId: unknown }> = [];
  let stop: () => void = () => undefined;
  /** What the run that only compacts was handed, and the episode the session was compacting under once its call started. */
  let compactOnly: Array<{ episodeId: string; latched: string | undefined }> = [];

  beforeEach(() => {
    resetCompactingSessionsForTest();
    resetCompactionActivityForTest();
    announced = [];
    compactOnly = [];
    stop = subscribeDomainEvents((event) => {
      if (event.type === "chat.compaction.start" || event.type === "chat.compaction.end") {
        announced.push({ type: event.type, episodeId: (event.payload as { episodeId?: unknown }).episodeId });
      }
    });
  });

  afterEach(() => stop());

  /** The live service and latch, with a run that only compacts which makes its call as an attempt does. */
  function liveDeps(outcome: CompactOnlyOutcome) {
    const deps = {
      request: requestSessionCompaction,
      sessionDeps: (own: Pick<SessionCompactionDeps, "fallback" | "onCompacted">): SessionCompactionDeps => ({
        ...liveSide,
        readLastTurn: () => lastTurn,
        latchRequest: (sessionKey, origin) => latchCompactionRequest({ sessionKey, origin }),
        releaseRequest: releaseCompactionRequest,
        runCompactOnly: async ({ episodeId }) => {
          openCompactionCallSignal({ sessionKey: params.sessionKey, runId: `compact-${episodeId}` });
          compactOnly.push({ episodeId, latched: readCompactingEpisodeId(params.sessionKey) });
          return outcome;
        },
        ...own,
      }),
      compact: vi.fn(async (_compactor: { operationId?: string }) => ({ ok: true, compacted: true })),
      countCompaction: vi.fn(async () => undefined),
    } satisfies EndOfTurnCompactionDeps;
    return deps;
  }

  it("names the run that only compacts by the id its start carries", async () => {
    await queueEndOfTurnCompaction(params, liveDeps({ compacted: true }));

    const [start] = announced;
    expect(start?.type).toBe("chat.compaction.start");
    expect(announced).toEqual([start, { type: "chat.compaction.end", episodeId: start?.episodeId }]);
    expect(compactOnly).toEqual([{ episodeId: start?.episodeId, latched: start?.episodeId }]);
  });

  it("hands the separate compactor the same id when the run made no compaction", async () => {
    const deps = liveDeps({ compacted: false, reason: "call_not_made" });

    await queueEndOfTurnCompaction(params, deps);

    const [start] = announced;
    expect(announced).toEqual([start, { type: "chat.compaction.end", episodeId: start?.episodeId }]);
    expect(compactOnly.map((run) => run.episodeId)).toEqual([start?.episodeId]);
    expect(deps.compact).toHaveBeenCalledOnce();
    expect(deps.compact.mock.calls[0]?.[0].operationId).toBe(start?.episodeId);
  });
});

describe("a compaction a stopping gateway does not make", () => {
  let snapshot: ReturnType<typeof snapshotStateDirEnv>;
  let stateDir = "";

  beforeEach(() => {
    snapshot = snapshotStateDirEnv();
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "end-of-turn-stopping-"));
    setStateDirEnv(stateDir);
  });

  afterEach(() => {
    resetAllLanes();
    restoreStateDirEnv(snapshot);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const notCompacted = { status: "not_compacted", episodeId: "episode-1", reason: "run_failed" } as const;

  it("is noted for the next start, with who asked", async () => {
    markGatewayDraining("restart");
    await queueEndOfTurnCompaction(
      { ...params, askedBy: "agent", confirmedPins: ["pin-1"] },
      fakeDeps(notCompacted).deps,
    );
    expect(listCompactionsRefusedAtRestart()).toEqual([
      {
        sessionKey: "agent:main:main",
        sessionId: "session-1",
        source: "agent",
        confirmedPins: ["pin-1"],
        refusedAt: expect.any(Number),
      },
    ]);
  });

  it("is noted once for a session when asking for it throws", async () => {
    markGatewayDraining("stop");
    const { deps } = fakeDeps();
    deps.request.mockRejectedValue(new Error("draining"));
    await queueEndOfTurnCompaction(params, deps);
    await queueEndOfTurnCompaction(params, deps);
    expect(listCompactionsRefusedAtRestart()).toMatchObject([{ sessionKey: "agent:main:main", source: "auto" }]);
  });

  it("is not noted when it was made, when there was nothing to compact, or when the gateway is not stopping", async () => {
    await queueEndOfTurnCompaction(params, fakeDeps(notCompacted).deps);
    markGatewayDraining("restart");
    await queueEndOfTurnCompaction(params, fakeDeps({ ...notCompacted, declined: true }).deps);
    await queueEndOfTurnCompaction(
      params,
      fakeDeps({ status: "compacted", episodeId: "episode-1", by: "cache_call" }).deps,
    );
    expect(listCompactionsRefusedAtRestart()).toEqual([]);
  });
});
