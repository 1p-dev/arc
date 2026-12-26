/**
 * A queued messaging turn that falls back dispatches the SERVED model's
 * effort, not the requested model's.
 *
 * The live fault of 2026-09-15: the requested model was rate-limited every
 * turn, and this runner handed every candidate `queued.run.thinkLevel` -- the
 * one level resolved against the requested model -- so the model that answered
 * ran below the effort its own configuration names. The walk is mocked to
 * serve a second candidate; fake-provider ids throughout (router-testing:
 * never a curated id).
 */
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createMockFollowupRun, createMockTypingController } from "./test-helpers.js";

const PROVIDER = "player-one-dev-fake";
const REQUESTED_MODEL = "echo-32k";
const SERVED_MODEL = "echo-64k";

const runEmbeddedPiAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();
let servedModel = SERVED_MODEL;

vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  runEmbeddedPiAgent: (params: unknown) => runEmbeddedPiAgentMock(params),
}));

// The walk refuses the requested model and serves the next candidate, which is
// all this test needs from it.
vi.mock("../../agents/model-fallback.js", async () => {
  const shared = await import("../../test-utils/model-fallback.mock.js");
  return {
    ...shared,
    runWithModelFallback: async (params: {
      priorTrace?: unknown;
      run: (provider: string, model: string, options?: unknown) => Promise<unknown>;
    }) => {
      runWithModelFallbackMock(params);
      return {
        result: await params.run(PROVIDER, servedModel, undefined),
        provider: PROVIDER,
        model: servedModel,
        attempts: [],
      };
    },
  };
});

const { createFollowupRunner } = await import("./followup-runner.js");

describe("createFollowupRunner thinking level across a fallback", () => {
  it("dispatches the served model's own effort, not the requested model's", async () => {
    runEmbeddedPiAgentMock.mockReset();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });

    const config = {
      agents: { defaults: { models: { [`${PROVIDER}/${SERVED_MODEL}`]: { params: { thinking: "high" } } } } },
    } as unknown as PlayerOneConfig;

    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: `${PROVIDER}/${REQUESTED_MODEL}`,
    });

    await runner(
      createMockFollowupRun({
        run: {
          config,
          provider: PROVIDER,
          model: REQUESTED_MODEL,
          // What the requested model resolved to, and what every candidate
          // used to be given.
          thinkLevel: "medium",
          attemptThinking: {
            route: { source: "rule", thinking: { [`${PROVIDER}/${REQUESTED_MODEL}`]: "medium" } },
            session: "medium",
            requestedModel: { provider: PROVIDER, model: REQUESTED_MODEL },
          },
        },
      }),
    );

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ provider: PROVIDER, model: SERVED_MODEL, thinkLevel: "high" }),
    );
  });

  it("hands a queued message's run the chat's fast mode switch on the chat's own model alone", async () => {
    const send = async (served: string) => {
      servedModel = served;
      runEmbeddedPiAgentMock.mockReset();
      runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });
      const runner = createFollowupRunner({
        opts: { onBlockReply: vi.fn(async () => {}) },
        typing: createMockTypingController(),
        typingMode: "instant",
        defaultModel: `${PROVIDER}/${REQUESTED_MODEL}`,
      });
      await runner(
        createMockFollowupRun({
          run: { config: {} as PlayerOneConfig, provider: PROVIDER, model: REQUESTED_MODEL, fastMode: true },
        }),
      );
      return runEmbeddedPiAgentMock.mock.calls[0]?.[0] as { model: string; chatFastMode?: true };
    };
    try {
      expect(await send(REQUESTED_MODEL)).toMatchObject({ model: REQUESTED_MODEL, chatFastMode: true });
      expect((await send(SERVED_MODEL)).chatFastMode).toBeUndefined();
    } finally {
      servedModel = SERVED_MODEL;
    }
  });

  it("leaves a run that carries no attempt inputs on its single level", async () => {
    runEmbeddedPiAgentMock.mockReset();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });

    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: `${PROVIDER}/${REQUESTED_MODEL}`,
    });

    await runner(
      createMockFollowupRun({
        run: { config: {} as PlayerOneConfig, provider: PROVIDER, model: REQUESTED_MODEL, thinkLevel: "medium" },
      }),
    );

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(expect.objectContaining({ thinkLevel: "medium" }));
  });

  it("passes route-compile priorTrace into runWithModelFallback on queued channel turns", async () => {
    runEmbeddedPiAgentMock.mockReset();
    runWithModelFallbackMock.mockReset();
    runEmbeddedPiAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: { agentMeta: {} } });

    const priorTrace = [{ ref: "xai/grok-4.6", outcome: "skipped" as const, reason: "operator_ignored" as const }];
    const runner = createFollowupRunner({
      opts: { onBlockReply: vi.fn(async () => {}) },
      typing: createMockTypingController(),
      typingMode: "instant",
      defaultModel: `${PROVIDER}/${REQUESTED_MODEL}`,
    });

    await runner(
      createMockFollowupRun({
        run: {
          config: {} as PlayerOneConfig,
          provider: PROVIDER,
          model: REQUESTED_MODEL,
          thinkLevel: "medium",
          priorTrace,
        },
      }),
    );

    expect(runWithModelFallbackMock).toHaveBeenCalledWith(expect.objectContaining({ priorTrace }));
  });
});
