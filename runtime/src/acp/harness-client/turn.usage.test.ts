import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import type { HarnessLiveSession } from "./live-session.js";
import { runHarnessTurn } from "./turn.js";

/**
 * A prompt's answer carries the harness's own usage report. Only Antigravity CLI's is read (the endpoint never sees
 * its calls); every other harness's usage stays the endpoint's call log alone, so its `done` carries none.
 */

const REPORT = {
  inputTokens: 10_146,
  outputTokens: 33,
  thoughtTokens: 28,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 10_179,
};

function fakeSession(definition: HarnessDefinition, answer: () => Promise<unknown>): HarnessLiveSession {
  return {
    plan: { sessionKey: "agent:agy:acp:1", definition },
    setSink: () => {},
    turnEnded: () => {},
    request: answer,
    notify: async () => {},
    markGone: () => {},
    endProcesses: async () => {},
  } as unknown as HarnessLiveSession;
}

async function events(
  definition: HarnessDefinition,
  answer: () => Promise<unknown>,
  onFailure?: (error: unknown) => void,
) {
  const seen: AcpRuntimeEvent[] = [];
  for await (const event of runHarnessTurn({
    session: fakeSession(definition, answer),
    prompt: [{ type: "text", text: "hi" }],
    ...(onFailure ? { onFailure } : {}),
  })) {
    seen.push(event);
  }
  return seen;
}

describe("a turn's usage from the prompt's answer", () => {
  it("is on Antigravity CLI's `done`", async () => {
    expect(await events(ANTIGRAVITY_HARNESS, async () => ({ stopReason: "end_turn", usage: REPORT }))).toEqual([
      {
        type: "done",
        stopReason: "end_turn",
        usage: { calls: 1, input: 10_146, output: 33, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      },
    ]);
  });

  it("is none when the answer has no usage", async () => {
    expect(await events(ANTIGRAVITY_HARNESS, async () => ({ stopReason: "end_turn" }))).toEqual([
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("is never read for another harness, which the endpoint's log counts", async () => {
    expect(await events(CLAUDE_HARNESS, async () => ({ stopReason: "end_turn", usage: REPORT }))).toEqual([
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("hands a failed prompt's error to the failure reader, which never changes the turn's end", async () => {
    const failure = Object.assign(new Error("quota"), { rpcCode: 429 });
    const onFailure = vi.fn(() => {
      throw new Error("reader broke");
    });
    const seen = await events(ANTIGRAVITY_HARNESS, async () => Promise.reject(failure), onFailure);
    expect(onFailure).toHaveBeenCalledWith(failure);
    expect(seen.at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
  });
});
