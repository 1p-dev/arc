import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { resolveRoute, ResolvedRoute } from "../../agents/routing/router.js";
import {
  clearFastTestEnv,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  makeCronSessionEntry,
  resolveCronSessionMock,
  resolveRouteMock,
  resetRunCronIsolatedAgentTurnHarness,
  restoreFastTestEnv,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

describe("runCronIsolatedAgentTurn — pool payer fence", () => {
  let previousFastTestEnv: string | undefined;

  beforeEach(() => {
    resetRunCronIsolatedAgentTurnHarness();
    previousFastTestEnv = clearFastTestEnv();
  });

  afterEach(() => {
    restoreFastTestEnv(previousFastTestEnv);
  });

  it("threads active session poolId into runWithModelFallback and runEmbeddedPiAgent", async () => {
    const entry = {
      ...makeCronSessionEntry(),
      poolId: "pool-2",
    };
    resolveCronSessionMock.mockReturnValue(makeCronSession({ sessionEntry: entry }));
    // The router settles the fire's pool from the context it is asked with (the session's pool, here in a session with
    // no project, so no project fence applies) and stamps it on the route, which is where the fire takes its payer
    // from. The harness's default route answers no pool, so this case answers the way the router does.
    resolveRouteMock.mockImplementation(
      (params: Parameters<typeof resolveRoute>[0]): ResolvedRoute => ({
        primary: { provider: "openai", model: "gpt-4" },
        fallbacks: [],
        source: "default",
        ...(params.context.poolId ? { poolId: params.context.poolId } : {}),
      }),
    );

    runWithModelFallbackMock.mockImplementation(async (params) => {
      const result = await params.run(params.provider, params.model, undefined);
      return {
        result,
        provider: params.provider,
        model: params.model,
        attempts: [],
      };
    });
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "cron pool-2 done" }],
      meta: {
        agentMeta: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          usage: { input: 10, output: 5 },
        },
      },
    });

    const outcome = await runCronIsolatedAgentTurn({
      cfg: {},
      deps: {} as never,
      job: {
        id: "pool-cron-job",
        name: "Pool 2 Cron",
        schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
        sessionTarget: "isolated",
        payload: {
          kind: "agentTurn",
          message: "check pool 2",
          model: "anthropic/claude-sonnet-4-6",
        },
      } as never,
      message: "check pool 2",
      sessionKey: "cron:pool-cron-job",
    });

    expect(outcome.status).toBe("ok");
    // The fire asked the router with its session's pool.
    expect(resolveRouteMock).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ poolId: "pool-2" }) }),
    );
    expect(runWithModelFallbackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-2",
      }),
    );
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        poolId: "pool-2",
      }),
    );
  });
});
