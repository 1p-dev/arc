/**
 * A run whose model call spends its whole output allowance on thinking (#87).
 *
 * A helper at effort max on Claude Opus 5.5 thought through all 128,000 output
 * tokens of one call: `stopReason: "length"`, thinking blocks only. The agent
 * loop had nothing to run and the run ended as a finish, so the helper stopped
 * for good and nobody heard. The run now continues such a call once at a lower
 * effort, and a second one fails the run with the cause named.
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OUTPUT_SPENT_ON_THINKING } from "../output-spent-on-thinking.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

function spentOnThinking(): EmbeddedRunAttemptResult {
  return makeAttemptResult({
    assistantTexts: [],
    lastAssistant: {
      role: "assistant",
      stopReason: "length",
      content: [{ type: "thinking", thinking: "still weighing the options" }],
      usage: { input: 1_000, output: 128_000, cacheRead: 0, cacheWrite: 0, totalTokens: 129_000 },
    } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
  });
}

type AttemptCallParams = { thinkLevel?: unknown; resumeFailedTurn?: unknown; onTurnPersisted?: () => void };

function attemptParams(call: number): AttemptCallParams | undefined {
  return mockedRunEmbeddedAttempt.mock.calls[call]?.[0] as AttemptCallParams | undefined;
}

/** As the real attempt does once its prompt is in the transcript, so the next one resumes the turn. */
async function persistedThen(result: EmbeddedRunAttemptResult, params: unknown) {
  (params as AttemptCallParams).onTurnPersisted?.();
  return result;
}

// A curated row with the levels Claude Opus 5.5 offers (low to max, and adaptive).
const opus = { ...baseParams, provider: "anthropic", model: "claude-opus-5-5" } as const;

describe("a model call that spent its whole output on thinking", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
  });

  it("is continued once at high when it ran at max, and the run ends normally", async () => {
    mockedRunEmbeddedAttempt
      .mockImplementationOnce(async (params) => persistedThen(spentOnThinking(), params))
      .mockResolvedValueOnce(makeAttemptResult({ assistantTexts: ["Done."] }));

    const result = await runEmbeddedPiAgent({ ...opus, thinkLevel: "max" });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(attemptParams(0)?.thinkLevel).toBe("max");
    // The same turn, resumed: no second copy of the prompt.
    expect(attemptParams(1)).toMatchObject({ thinkLevel: "high", resumeFailedTurn: true });
    expect(result.meta.error).toBeUndefined();
  });

  it("fails the run with the cause named when the continuation spends it too", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(spentOnThinking()).mockResolvedValueOnce(spentOnThinking());
    const lifecycle: Array<Record<string, unknown>> = [];

    const result = await runEmbeddedPiAgent({
      ...opus,
      thinkLevel: "max",
      onAgentEvent: (event) => {
        if (event.stream === "lifecycle") {
          lifecycle.push(event.data);
        }
      },
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    // The run's one terminal event names the cause, which the session-end
    // notice reads to wake a teammate's manager.
    expect(lifecycle.filter((data) => data.phase === "end" || data.phase === "error")).toEqual([
      expect.objectContaining({ phase: "error", errorKind: OUTPUT_SPENT_ON_THINKING }),
    ]);
    expect(result.meta.error?.kind).toBe(OUTPUT_SPENT_ON_THINKING);
    expect(result.meta.error?.message).toContain("max, then high");
    expect(result.payloads?.at(-1)).toMatchObject({ isError: true });
  });

  it("fails at once when there is no lower effort to continue at", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(spentOnThinking());

    const result = await runEmbeddedPiAgent({ ...opus, thinkLevel: "low" });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error?.kind).toBe(OUTPUT_SPENT_ON_THINKING);
  });

  it("leaves a call cut off with a reply in it alone", async () => {
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["A long answer that was cut"],
        lastAssistant: {
          role: "assistant",
          stopReason: "length",
          content: [
            { type: "thinking", thinking: "planning" },
            { type: "text", text: "A long answer that was cut" },
          ],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    const result = await runEmbeddedPiAgent({ ...opus, thinkLevel: "max" });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.meta.error).toBeUndefined();
  });
});
