import { describe, expect, it } from "vitest";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import { loadRunCronIsolatedAgentTurn, resolveRouteMock, runWithModelFallbackMock } from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

// ---------- tests ----------

describe("runCronIsolatedAgentTurn — payload.fallbacks", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it.each([
    {
      name: "passes payload.fallbacks as fallbacksOverride when defined",
      payload: {
        kind: "agentTurn",
        message: "test",
        fallbacks: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"],
      },
      expectedFallbacks: ["anthropic/claude-sonnet-4-6", "openai/gpt-5"],
    },
    {
      // Frank, 2026-11-16: with nothing named on the job, the route asked as the job (its agent's own models, or a
      // rule for scheduled jobs) gives the first model and the fallbacks alike.
      name: "takes the fallbacks of the route asked as the job when payload.fallbacks is undefined",
      payload: { kind: "agentTurn", message: "test" },
      routeFallbacks: ["openai/gpt-4o"],
      expectedFallbacks: ["openai/gpt-4o"],
    },
    {
      name: "payload.fallbacks=[] disables fallbacks even when the route has them",
      payload: { kind: "agentTurn", message: "test", fallbacks: [] },
      routeFallbacks: ["openai/gpt-4o"],
      expectedFallbacks: [],
    },
  ])("$name", async ({ payload, routeFallbacks, expectedFallbacks }) => {
    if (routeFallbacks) {
      resolveRouteMock.mockReturnValue({
        primary: { provider: "openai", model: "gpt-4" },
        fallbacks: routeFallbacks,
        source: "rule",
      });
    }

    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({ payload }),
      }),
    );

    expect(result.status).toBe("ok");
    expect(runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(runWithModelFallbackMock.mock.calls[0][0].fallbacksOverride).toEqual(expectedFallbacks);
  });

  // The walk names resting accounts by their stand-ins for a sandboxed session.
  it.each([
    ["sandboxed", "all" as const, true],
    ["not sandboxed", "off" as const, false],
  ])("tells the model walk whether the job's session is sandboxed (%s)", async (_, mode, expected) => {
    const result = await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({ cfg: { agents: { defaults: { sandbox: { mode } } } } }),
    );
    expect(result.status).toBe("ok");
    expect(runWithModelFallbackMock).toHaveBeenCalledOnce();
    expect(runWithModelFallbackMock.mock.calls[0][0].sandboxed === true).toBe(expected);
  });

  it("records that a command-line fallback was refused, though a later model answered", async () => {
    runWithModelFallbackMock.mockResolvedValueOnce({
      result: { payloads: [{ text: "report" }], meta: { agentMeta: { usage: { input: 10, output: 20 } } } },
      provider: "openai",
      model: "gpt-4",
      attempts: [
        { provider: "anthropic", model: "claude-sonnet-4-6", error: "limit reached", reason: "rate_limit" },
        {
          provider: "claude-cli",
          model: "opus",
          error: "refused",
          reason: "no_usable_account",
          code: "cli_backend_with_pools",
        },
      ],
    });
    const result = await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());
    expect(result.status).toBe("ok");
    expect(result.modelNotice).toContain("Arc didn't run claude-cli/opus: Claude Code's own sign-in would have paid");
  });
});
