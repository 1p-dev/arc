import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markSessionCompacting, resetCompactingSessionsForTest } from "../gateway/session-activity.js";
import { subscribeDomainEvents } from "../infra/domain-events/bus.js";
import type { DomainEvent } from "../infra/domain-events/types.js";
import {
  closeCompactionActivity,
  openCompactionActivity,
  resetCompactionActivityForTest,
} from "./compaction-activity.js";
import {
  requestSessionCompaction,
  type SessionCompactionDeps,
  type SessionCompactionRequest,
} from "./compaction-request.js";
import { latchCompactionRequest, recordCompactionEdge, releaseCompactionRequest } from "./compaction-service.js";
import type { SessionLastTurn } from "./pi-embedded-runner/run/session-last-turn.js";

// A chat's compaction is announced once when its episode opens and once when
// it ends, whoever started it and however it ends: the chat settings modal's
// "Compact now" shows a compaction from start to end from these alone.

const SESSION_KEY = "agent:main:main";

let events: DomainEvent[] = [];
let stop: () => void = () => undefined;

function announced(): Array<{ type: string; payload: unknown }> {
  return events
    .filter((event) => event.type === "chat.compaction.start" || event.type === "chat.compaction.end")
    .map((event) => ({ type: event.type, payload: event.payload }));
}

beforeEach(() => {
  resetCompactionActivityForTest();
  resetCompactingSessionsForTest();
  events = [];
  stop = subscribeDomainEvents((event) => {
    events.push(event);
  });
});

afterEach(() => {
  stop();
});

describe("openCompactionActivity and closeCompactionActivity", () => {
  it("announce an episode once at its start and once at its end, on the chat's own key", () => {
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-1", requestSource: "auto", autoCause: "trigger" });
    // The executor's own edges, while the session is still marked compacting.
    markSessionCompacting(SESSION_KEY, true, Date.now(), "ep-1-executor");
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-1-executor" });
    closeCompactionActivity({ sessionKey: SESSION_KEY, outcome: { completed: true } });
    closeCompactionActivity({ sessionKey: SESSION_KEY, outcome: { completed: false, reason: "failed" } });

    expect(announced()).toEqual([
      {
        type: "chat.compaction.start",
        payload: { sessionKey: SESSION_KEY, episodeId: "ep-1", requestSource: "auto", autoCause: "trigger" },
      },
      { type: "chat.compaction.end", payload: { sessionKey: SESSION_KEY, episodeId: "ep-1", completed: true } },
    ]);
    expect(events.every((event) => event.entityId === SESSION_KEY)).toBe(true);
  });

  it("leave an episode a request holds to that request", () => {
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-held", heldByRequest: true });
    closeCompactionActivity({ sessionKey: SESSION_KEY, outcome: { completed: false, reason: "call_not_made" } });
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-fallback" });
    expect(announced()).toHaveLength(1);

    closeCompactionActivity({
      sessionKey: SESSION_KEY,
      outcome: { completed: false, benign: true, reason: "nothing_to_compact" },
      byRequest: true,
    });
    expect(announced()[1]).toEqual({
      type: "chat.compaction.end",
      payload: {
        sessionKey: SESSION_KEY,
        episodeId: "ep-held",
        completed: false,
        benign: true,
        reason: "nothing_to_compact",
      },
    });
  });

  it("close only the episode an executor names, so its exit never ends another's", () => {
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "run-1:cache-call" });
    closeCompactionActivity({
      sessionKey: SESSION_KEY,
      episodeId: "run-1:diag",
      outcome: { completed: false, reason: "ended_without_outcome" },
    });
    expect(announced()).toHaveLength(1);
  });

  it("end an episode left open with no latch before the next one starts, so a new compaction always shows", () => {
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-left-open" });
    openCompactionActivity({ sessionKey: SESSION_KEY, episodeId: "ep-next" });

    expect(announced().map((event) => [event.type, (event.payload as { episodeId: string }).episodeId])).toEqual([
      ["chat.compaction.start", "ep-left-open"],
      ["chat.compaction.end", "ep-left-open"],
      ["chat.compaction.start", "ep-next"],
    ]);
    expect(announced()[1]?.payload).toMatchObject({ completed: false, reason: "interrupted" });
  });

  it("read every spelling of one chat's key as one episode, published under the canonical key", () => {
    // The request latched under the canonical key; the run that only compacts
    // writes its edges under another spelling of it.
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY, origin: { requestSource: "user" } });
    recordCompactionEdge({ sessionKey: "agent:main:Main", operationId: record.episodeId, state: "running" });
    recordCompactionEdge({
      sessionKey: "agent:main:Main",
      operationId: record.episodeId,
      state: "skipped",
      reason: "x",
    });
    releaseCompactionRequest(SESSION_KEY, record.episodeId, { completed: true });

    expect(announced().map((event) => event.type)).toEqual(["chat.compaction.start", "chat.compaction.end"]);
    expect(announced()[1]?.payload).toEqual({ sessionKey: SESSION_KEY, episodeId: record.episodeId, completed: true });

    // With no request, an episode opened under one spelling closes under another.
    recordCompactionEdge({ sessionKey: "agent:main:Main", operationId: "run-2:diag", state: "running" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "run-2:diag", state: "completed" });
    expect(announced().slice(2)).toEqual([
      { type: "chat.compaction.start", payload: { sessionKey: SESSION_KEY, episodeId: "run-2:diag" } },
      { type: "chat.compaction.end", payload: { sessionKey: SESSION_KEY, episodeId: "run-2:diag", completed: true } },
    ]);
  });

  it("name why the runtime asked only for the runtime's own request", () => {
    openCompactionActivity({
      sessionKey: SESSION_KEY,
      episodeId: "ep-1",
      requestSource: "agent",
      autoCause: "trigger",
    });
    expect(announced()[0]?.payload).toEqual({ sessionKey: SESSION_KEY, episodeId: "ep-1", requestSource: "agent" });
  });
});

describe("the compaction service announces every episode", () => {
  it("from its first open edge to its first terminal edge, when no request holds it", () => {
    recordCompactionEdge({
      sessionKey: SESSION_KEY,
      operationId: "run-1:diag",
      state: "requested",
      request: { requestSource: "auto", autoCause: "overflow", requestedAt: "2026-11-13T10:00:00.000Z" },
    });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "run-1:diag", state: "running" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "run-1:diag", state: "completed" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "run-1:local", state: "completed" });

    expect(announced()).toEqual([
      {
        type: "chat.compaction.start",
        payload: { sessionKey: SESSION_KEY, episodeId: "run-1:diag", requestSource: "auto", autoCause: "overflow" },
      },
      { type: "chat.compaction.end", payload: { sessionKey: SESSION_KEY, episodeId: "run-1:diag", completed: true } },
    ]);
  });

  it.each([
    ["a skip because nothing needed it, as benign", "skipped", "no real conversation messages", true],
    // pi refuses a cut that leaves nothing before it (roll 35: a chat whose only older turn is one long message).
    ["pi's own refusal of an empty cut, as benign", "skipped", "nothing to compact", true],
    ["a skip that could not reduce the thread", "skipped", "keep_recent_consumed_history", false],
    ["a failure, with its reason", "failed", "interrupted_by_restart", false],
    ["a cancel, by its state", "cancelled", undefined, false],
  ] as const)("ends with %s", (_rule, state, reason, benign) => {
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "ep", state: "running" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: "ep", state, ...(reason ? { reason } : {}) });

    expect(announced()[1]?.payload).toEqual({
      sessionKey: SESSION_KEY,
      episodeId: "ep",
      completed: false,
      ...(state === "skipped" ? { declined: true } : {}),
      ...(benign ? { benign: true } : {}),
      reason: reason ?? state,
    });
  });

  it("at the latch for a request, and at its release with the outcome, whatever its edges say", () => {
    const record = latchCompactionRequest({ sessionKey: SESSION_KEY, origin: { requestSource: "user" } });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: record.episodeId, state: "running" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: record.episodeId, state: "failed", reason: "x" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: record.episodeId, state: "running" });
    recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: record.episodeId, state: "completed" });
    expect(announced()).toEqual([
      {
        type: "chat.compaction.start",
        payload: { sessionKey: SESSION_KEY, episodeId: record.episodeId, requestSource: "user" },
      },
    ]);

    releaseCompactionRequest(SESSION_KEY, record.episodeId, { completed: true });
    releaseCompactionRequest(SESSION_KEY, record.episodeId, { completed: false, reason: "again" });
    expect(announced().slice(1)).toEqual([
      {
        type: "chat.compaction.end",
        payload: { sessionKey: SESSION_KEY, episodeId: record.episodeId, completed: true },
      },
    ]);
  });
});

describe("requestSessionCompaction announces its episode's end on every exit", () => {
  function request(overrides: Partial<SessionCompactionRequest> = {}): SessionCompactionRequest {
    return { sessionKey: SESSION_KEY, sessionId: "session-1", source: "user", ...overrides };
  }

  function liveLatch(overrides: Partial<SessionCompactionDeps> = {}): SessionCompactionDeps {
    return {
      offerToRunningTurn: () => ({ accepted: false, reason: "no_live_run" }),
      turnUnderWay: () => false,
      readLastTurn: () =>
        ({
          sessionId: "session-1",
          sessionKey: SESSION_KEY,
          sessionFile: "/tmp/session-1.jsonl",
          workspaceDir: "/tmp/workspace",
          provider: "anthropic",
          model: "claude-test",
        }) as SessionLastTurn,
      latchRequest: (sessionKey, origin) => latchCompactionRequest({ sessionKey, origin }),
      releaseRequest: releaseCompactionRequest,
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: true,
        tokensAfter: 9_000,
      })),
      ...overrides,
    };
  }

  function ends() {
    return announced().filter((event) => event.type === "chat.compaction.end");
  }

  it("opens before the call and closes once it is stored", async () => {
    let startedBeforeTheCall = false;
    const deps = liveLatch({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async ({ episodeId }) => {
        startedBeforeTheCall = announced().some((event) => event.type === "chat.compaction.start");
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "running" });
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "completed" });
        return { compacted: true };
      }),
    });

    const outcome = await requestSessionCompaction(request({ source: "auto", autoCause: "trigger" }), deps);

    expect(startedBeforeTheCall).toBe(true);
    expect(announced()).toEqual([
      {
        type: "chat.compaction.start",
        payload: {
          sessionKey: SESSION_KEY,
          episodeId: "episodeId" in outcome ? outcome.episodeId : "",
          requestSource: "auto",
          autoCause: "trigger",
        },
      },
      {
        type: "chat.compaction.end",
        payload: {
          sessionKey: SESSION_KEY,
          episodeId: "episodeId" in outcome ? outcome.episodeId : "",
          completed: true,
        },
      },
    ]);
  });

  it("ends a run that makes nothing, with no fallback, as not compacted with its reason", async () => {
    const deps = liveLatch({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "call_not_made",
      })),
    });

    await requestSessionCompaction(request({ source: "auto", autoCause: "idle", onlyRoute: true }), deps);

    expect(ends()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ completed: false, reason: "call_not_made" }) }),
    ]);
  });

  it("ends once after a declined call and a fallback that had nothing to compact, as benign", async () => {
    const deps = liveLatch({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async ({ episodeId }) => {
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "skipped", reason: "x" });
        return { compacted: false, reason: "not_stored" };
      }),
      fallback: async (episodeId) => {
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "running" });
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "skipped" });
        return { ok: true, compacted: false };
      },
    });

    await requestSessionCompaction(request(), deps);

    expect(announced().filter((event) => event.type === "chat.compaction.start")).toHaveLength(1);
    expect(ends()).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ completed: false, benign: true, reason: "nothing_to_compact" }),
      }),
    ]);
  });

  it("ends a compactor's refusal as declined with its reason, never as nothing to compact", async () => {
    const deps = liveLatch({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "call_not_made",
      })),
      fallback: async (episodeId) => {
        recordCompactionEdge({ sessionKey: SESSION_KEY, operationId: episodeId, state: "running" });
        recordCompactionEdge({
          sessionKey: SESSION_KEY,
          operationId: episodeId,
          state: "skipped",
          reason: "base_prompt_exceeds_model_window",
        });
        return { ok: true, compacted: false, reason: "base_prompt_exceeds_model_window" };
      },
    });

    await requestSessionCompaction(request(), deps);

    expect(ends()).toHaveLength(1);
    expect(ends()[0]?.payload).toEqual({
      sessionKey: SESSION_KEY,
      episodeId: expect.any(String),
      completed: false,
      declined: true,
      reason: "base_prompt_exceeds_model_window",
    });
  });

  it("ends a request that throws as failed", async () => {
    const deps = liveLatch({
      runCompactOnly: vi.fn<SessionCompactionDeps["runCompactOnly"]>(async () => ({
        compacted: false,
        reason: "call_not_made",
      })),
      fallback: async () => {
        throw new Error("compactor broke");
      },
    });

    await expect(requestSessionCompaction(request(), deps)).rejects.toThrow("compactor broke");

    expect(ends()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ completed: false, reason: "failed" }) }),
    ]);
  });

  it("announces nothing for a request that joins a running turn or a compaction under way", async () => {
    await requestSessionCompaction(request(), liveLatch({ offerToRunningTurn: () => ({ accepted: true }) }));
    expect(announced()).toEqual([]);

    latchCompactionRequest({ sessionKey: SESSION_KEY });
    events = [];
    await requestSessionCompaction(request(), liveLatch());
    expect(announced()).toEqual([]);
  });
});
