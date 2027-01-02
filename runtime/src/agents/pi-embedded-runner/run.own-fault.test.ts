/**
 * What the run makes of an error of Arc's own: a failure that rests no account and asks no other one, but only where a
 * provider's broken answer can't have caused it.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  loadRunOverflowCompactionHarness,
  mockedRunEmbeddedAttempt,
  overflowBaseRunParams as baseParams,
} from "./run.overflow-compaction.harness.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./run/types.js";

const reported = vi.hoisted(() => ({ errors: [] as unknown[] }));

vi.mock("../cooldown/provider-account-failure.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cooldown/provider-account-failure.js")>()),
  createProviderAccountFailureReporter: () => ({
    report: async (error: unknown) => {
      reported.errors.push(error);
      return { failoverReason: null, profileFailureReason: null, shouldRotate: false, genuineRateLimit: false };
    },
  }),
}));

const CALL_STACK = new RangeError("Maximum call stack size exceeded");
const BROKEN_READ = new TypeError("Cannot read properties of undefined (reading 'choices')");

let runEmbeddedPiAgent: typeof import("./run.js").runEmbeddedPiAgent;

async function reasonOf(attempt: (params: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>) {
  mockedRunEmbeddedAttempt.mockImplementation(attempt as never);
  const outcome: unknown = await runEmbeddedPiAgent(baseParams).then(
    (result) => result,
    (error: unknown) => error,
  );
  return (outcome as { reason?: unknown }).reason;
}

describe("an error of Arc's own in a run", () => {
  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadRunOverflowCompactionHarness());
  });

  beforeEach(() => {
    mockedRunEmbeddedAttempt.mockReset();
    reported.errors.length = 0;
  });

  it.each([
    [
      "thrown",
      async () => {
        throw CALL_STACK;
      },
    ],
    ["met while the prompt was built", async () => makeAttemptResult({ promptError: CALL_STACK })],
    [
      "passed on as text in a failed answer",
      async (params: EmbeddedRunAttemptParams) => {
        params.onProviderRequest?.();
        return makeAttemptResult({
          assistantTexts: [],
          lastAssistant: {
            role: "assistant",
            stopReason: "error",
            errorMessage: CALL_STACK.message,
            content: [],
          } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
        });
      },
    ],
  ])("a full call stack %s is Arc's own: one try, no account blamed", async (_name, attempt) => {
    expect(await reasonOf(attempt)).toBe("own_fault");
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(reported.errors).toEqual([]);
  });

  it("another mistake in code is Arc's own while no request went out", async () => {
    expect(
      await reasonOf(async () => {
        throw BROKEN_READ;
      }),
    ).toBe("own_fault");
  });

  it("the same mistake after a request stays as it was, for the next model to answer", async () => {
    expect(
      await reasonOf(async (params) => {
        params.onProviderRequest?.();
        throw BROKEN_READ;
      }),
    ).toBeUndefined();
  });

  it("a dropped connection is never Arc's own", async () => {
    expect(
      await reasonOf(async () => {
        throw new TypeError("fetch failed");
      }),
    ).toBeUndefined();
  });
});
