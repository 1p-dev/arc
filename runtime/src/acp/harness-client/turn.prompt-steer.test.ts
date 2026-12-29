import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import type { HarnessLiveSession, TurnSink } from "./live-session.js";
import { runHarnessTurn } from "./turn.js";

/**
 * Unit tests for `runHarnessTurn` with declared `session-prompt` steering (`ANTIGRAVITY_HARNESS`): verifies exact
 * `usage` accounting on the final `done` event across early handoff, the natural-finish race, `-32603` refusal,
 * and abort during handoff.
 */

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeSession() {
  let sink: TurnSink | undefined;
  const requests: Array<{
    method: string;
    params: Record<string, unknown>;
    deferred: Deferred<unknown>;
  }> = [];
  const notifications: string[] = [];

  const session = {
    plan: {
      sessionKey: "agent:agy-test:acp:turn-steer",
      definition: ANTIGRAVITY_HARNESS,
      cwd: "/tmp/scratch",
      additionalDirectories: [],
      mode: "persistent" as const,
      readOnly: false,
      mcpServers: [],
    },
    setSink(next: TurnSink | undefined) {
      sink = next;
    },
    request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      const d = deferred<unknown>();
      requests.push({ method, params, deferred: d });
      return d.promise as Promise<T>;
    },
    async notify(method: string) {
      notifications.push(method);
    },
    turnEnded: vi.fn(),
    markGone: vi.fn(),
    endProcesses: vi.fn(async () => {}),
    async steerTurn(text: string, withdrawn?: () => boolean) {
      if (!sink?.steerPrompt) {
        return "no-turn" as const;
      }
      return await sink.steerPrompt(text, withdrawn);
    },
  };

  return {
    session: session as unknown as HarnessLiveSession,
    requests,
    notifications,
    emitUpdate: (update: unknown) => sink?.update(update),
    emitLost: (reason: string) => sink?.lost(reason),
    steerTurn: (text: string, withdrawn?: () => boolean) => session.steerTurn(text, withdrawn),
  };
}

async function collect(iter: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of iter) {
    out.push(event);
  }
  return out;
}

describe("runHarnessTurn session-prompt steering usage and edge cases", () => {
  it("counts combined usage once when prompt 1 yields early without usage and prompt 2 settles with combined usage", async () => {
    const fake = makeFakeSession();
    const eventsPromise = collect(runHarnessTurn({ session: fake.session, prompt: [{ type: "text", text: "count" }] }));
    expect(fake.requests).toHaveLength(1);

    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "1\n" },
    });

    const steerPromise = fake.steerTurn("stop and say STEERED_OK");
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1]?.method).toBe("session/prompt");

    // Prompt 1 yields early with `stopReason: "end_turn"` and no usage (exact agy acp 1.5.18 trace).
    fake.requests[0].deferred.resolve({ stopReason: "end_turn" });
    expect(await steerPromise).toBe("injected");

    // Step 1 tail + steered reply stream on the same turn.
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "2\n" },
    });
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "STEERED_OK" },
    });

    // Prompt 2 settles with combined usage across both steps.
    fake.requests[1].deferred.resolve({
      stopReason: "end_turn",
      usage: {
        inputTokens: 12212,
        outputTokens: 496,
        cachedReadTokens: 7552,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 20260,
      },
    });

    const events = await eventsPromise;
    expect(events.filter((e) => e.type === "done")).toEqual([
      {
        type: "done",
        stopReason: "end_turn",
        usage: {
          calls: 1,
          input: 12212,
          output: 496,
          cacheRead: 7552,
          cacheWrite: 0,
          costUsd: 0,
        },
      },
    ]);
    expect(fake.notifications).toEqual([]);
  });

  it("accumulates usage from both prompts when prompt 1 finishes naturally right as prompt 2 is sent", async () => {
    const fake = makeFakeSession();
    const eventsPromise = collect(runHarnessTurn({ session: fake.session, prompt: [{ type: "text", text: "first" }] }));

    const steerPromise = fake.steerTurn("second");
    expect(fake.requests).toHaveLength(2);

    // Race: prompt 1 already completed on the server with its own usage before prompt 2 arrived.
    fake.requests[0].deferred.resolve({
      stopReason: "end_turn",
      usage: {
        inputTokens: 1000,
        outputTokens: 100,
        cachedReadTokens: 200,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 1300,
      },
    });
    expect(await steerPromise).toBe("injected");

    // Prompt 2 runs as a continuation and reports its own usage.
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "answered second" },
    });
    fake.requests[1].deferred.resolve({
      stopReason: "end_turn",
      usage: {
        inputTokens: 500,
        outputTokens: 50,
        cachedReadTokens: 800,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 1350,
      },
    });

    const events = await eventsPromise;
    expect(events.filter((e) => e.type === "done")).toEqual([
      {
        type: "done",
        stopReason: "end_turn",
        usage: {
          calls: 2,
          input: 1500,
          output: 150,
          cacheRead: 1000,
          cacheWrite: 0,
          costUsd: 0,
        },
      },
    ]);
  });

  it("aborts handoff and returns failed on a -32603 permission-wait refusal without invoking onFailure or ending prompt 1", async () => {
    const fake = makeFakeSession();
    const onFailure = vi.fn();
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "run tool" }],
        onFailure,
      }),
    );

    const steerPromise = fake.steerTurn("never mind");
    expect(fake.requests).toHaveLength(2);

    fake.requests[1].deferred.reject(
      Object.assign(
        new Error(
          "Can't add this prompt to session s1: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again",
        ),
        { code: -32603 },
      ),
    );
    expect(await steerPromise).toBe("failed");
    expect(onFailure).not.toHaveBeenCalled();

    // Prompt 1 remains owned and finishes cleanly with its own usage.
    fake.requests[0].deferred.resolve({
      stopReason: "end_turn",
      usage: {
        inputTokens: 9572,
        outputTokens: 38,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 9610,
      },
    });

    const events = await eventsPromise;
    expect(events.filter((e) => e.type === "done")).toEqual([
      {
        type: "done",
        stopReason: "end_turn",
        usage: {
          calls: 1,
          input: 9572,
          output: 38,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd: 0,
        },
      },
    ]);
  });

  it("resolves an in-flight steer handoff as failed immediately if the turn is aborted", async () => {
    const fake = makeFakeSession();
    const abort = new AbortController();
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "work" }],
        signal: abort.signal,
        cancelGraceMs: 50,
      }),
    );

    const steerPromise = fake.steerTurn("steer during abort");
    abort.abort();

    expect(await steerPromise).toBe("failed");
    fake.requests[0].deferred.resolve({ stopReason: "cancelled" });
    fake.requests[1].deferred.resolve({ stopReason: "cancelled" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
    expect(fake.notifications).toEqual(["session/cancel"]);
  });

  it("sends nothing when withdrawn turns true while awaiting an in-flight steer handoff", async () => {
    const fake = makeFakeSession();
    const eventsPromise = collect(runHarnessTurn({ session: fake.session, prompt: [{ type: "text", text: "work" }] }));
    expect(fake.requests).toHaveLength(1);

    const firstSteer = fake.steerTurn("first");
    expect(fake.requests).toHaveLength(2);

    let withdrawn = false;
    const secondSteer = fake.steerTurn("stale lock grant", () => withdrawn);
    // Second steer waits behind the first handoff; the claim ends before handoff finishes.
    withdrawn = true;
    fake.requests[0].deferred.resolve({ stopReason: "end_turn" });

    expect(await firstSteer).toBe("injected");
    expect(await secondSteer).toBe("no-turn");
    expect(fake.requests).toHaveLength(2);

    fake.requests[1].deferred.resolve({ stopReason: "end_turn" });
    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
  });

  it("fails a turn whose connection was lost with the client's reason as a structured endReason", async () => {
    const fake = makeFakeSession();
    const eventsPromise = collect(runHarnessTurn({ session: fake.session, prompt: [{ type: "text", text: "work" }] }));

    fake.emitLost("the link to Sidekick on Sam's Mac was lost");

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      message: `${ANTIGRAVITY_HARNESS.displayName} ended mid-turn: the link to Sidekick on Sam's Mac was lost.`,
      endReason: "the link to Sidekick on Sam's Mac was lost",
    });
  });
});
