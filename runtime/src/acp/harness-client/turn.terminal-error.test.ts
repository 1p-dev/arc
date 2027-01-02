import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import type { HarnessLiveSession, TurnSink } from "./live-session.js";

vi.mock("../../agents/harnesses/sign-in.js", () => ({
  harnessSignIn: () => undefined,
}));

const { runHarnessTurn } = await import("./turn.js");

/**
 * T-1213 Part A: Antigravity CLI (`agy acp 1.5.18`) surfaces upstream 4xx/5xx provider errors (such as
 * `⚠ NOT_FOUND (code 404): Requested entity was not found.`) as an ordinary `agent_message_chunk` followed by a
 * normal `stopReason: "end_turn"` instead of a JSON-RPC error. Only adapters that declare `acp.terminalErrorChunks`
 * turn that terminal chunk into a failed turn (`finishWithError`) so the session is marked failed and its parent
 * relay notifies the lead.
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

function makeFakeSession(definition: HarnessDefinition) {
  let sink: TurnSink | undefined;
  const requests: Array<{
    method: string;
    params: Record<string, unknown>;
    deferred: Deferred<unknown>;
  }> = [];
  const turnEnded = vi.fn();

  const session = {
    plan: {
      sessionKey: `agent:${definition.id}:acp:terminal-error`,
      definition,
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
    notify: () => Promise.resolve(),
    turnEnded,
    markGone: vi.fn(),
    endProcesses: vi.fn(() => Promise.resolve()),
  };

  return {
    session: session as unknown as HarnessLiveSession,
    requests,
    turnEnded,
    emitUpdate: (update: unknown) => sink?.update(update),
  };
}

async function collect(iter: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of iter) {
    out.push(event);
  }
  return out;
}

describe("runHarnessTurn terminal error chunk handling (T-1213 Part A)", () => {
  it("fails an Antigravity turn whose final text chunk starts with agy's 4xx/5xx error line despite end_turn", async () => {
    const fake = makeFakeSession(ANTIGRAVITY_HARNESS);
    const onFailure = vi.fn();
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "fetch latest main" }],
        onFailure,
      }),
    );

    fake.emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "Run git fetch",
      kind: "execute",
      status: "completed",
    });
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" },
    });
    fake.requests[0]?.deferred.resolve({
      stopReason: "end_turn",
      usage: { inputTokens: 63464, outputTokens: 4428, cachedReadTokens: 299098 },
    });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      message:
        "Antigravity CLI's provider answered with a server error (NOT_FOUND, code 404), which usually passes, and the turn ended there. The conversation is kept: send a message to resume it. If it keeps coming back, choose another model. Underlying error: ⚠ NOT_FOUND (code 404): Requested entity was not found.",
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("also fails an Antigravity turn on a 5xx provider error line", async () => {
    const fake = makeFakeSession(ANTIGRAVITY_HARNESS);
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "work" }],
      }),
    );

    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "⚠ INTERNAL (code 500): Internal error encountered." },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      message: expect.stringMatching(
        /server error \(INTERNAL, code 500\).*send a message to resume it.*Internal error encountered\.$/u,
      ),
    });
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it.each([
    [
      "the plan's quota",
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 115h45m32s.",
    ],
    [
      "the other makers' quota",
      "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h20m.",
    ],
  ])("fails an Antigravity turn that ends on %s, with the line and its limit", async (_name, line) => {
    const fake = makeFakeSession(ANTIGRAVITY_HARNESS);
    const onFailure = vi.fn();
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "work" }],
        onFailure,
        limitOf: () => ({ resetsAt: Date.parse("2026-12-08T00:00:00Z") }),
      }),
    );
    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `\n${line}\n` },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    expect((await eventsPromise).at(-1)).toEqual({
      type: "error",
      code: "ACP_TURN_FAILED",
      message: line,
      limitText: "Antigravity CLI reached its usage limit; it resets at 2026-12-08T00:00:00.000Z.",
    });
    expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: line }));
    expect(fake.turnEnded).toHaveBeenCalledWith("failed");
  });

  it("does not fail when the error text appears mid-sentence, has a non-4xx/5xx code, or is followed by normal output", async () => {
    for (const chunks of [
      ["I saw ⚠ NOT_FOUND (code 404): Requested entity was not found. in the logs."],
      ["⚠ OK (code 200): All good."],
      ["The log says: ⚠ Individual quota reached. Resets in 2h54m."],
      ["⚠ Individual quota reached is what the page now says."],
      ["\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n", "Recovered and finished the task."],
    ]) {
      const fake = makeFakeSession(ANTIGRAVITY_HARNESS);
      const eventsPromise = collect(
        runHarnessTurn({
          session: fake.session,
          prompt: [{ type: "text", text: "work" }],
        }),
      );
      for (const text of chunks) {
        fake.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        });
      }
      fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

      const events = await eventsPromise;
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
      expect(fake.turnEnded).toHaveBeenCalledWith("done");
    }
  });

  it("never matches terminal error text on harnesses without terminalErrorChunks (such as Claude)", async () => {
    const fake = makeFakeSession(CLAUDE_HARNESS);
    const eventsPromise = collect(
      runHarnessTurn({
        session: fake.session,
        prompt: [{ type: "text", text: "quote the error" }],
      }),
    );

    fake.emitUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" },
    });
    fake.requests[0]?.deferred.resolve({ stopReason: "end_turn" });

    const events = await eventsPromise;
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(fake.turnEnded).toHaveBeenCalledWith("done");
  });
});
