import { describe, expect, it } from "vitest";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import {
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  pickLastNonEmptyTextFromPayloadsMock,
  resolveCronSessionMock,
  resolveRouteMock,
  runEmbeddedPiAgentMock,
  runWithModelFallbackMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();

const OPENAI_GPT4_MODEL = "openai/gpt-4";

function mockSuccessfulModelFallback() {
  runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
    await run(provider, model);
    return {
      result: {
        payloads: [{ text: "ok" }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      },
      provider,
      model,
      attempts: [],
    };
  });
}

async function runFastModeCase(params: {
  configFastMode: boolean;
  /** What the runner is handed: the plain value, or the chat's own switch, which the run checks per account. */
  expectedFastMode: boolean | "chat";
  message: string;
  sessionFastMode?: boolean;
  costShown?: true;
}) {
  const baseSession = makeCronSession();
  resolveCronSessionMock.mockReturnValue(
    params.sessionFastMode === undefined
      ? baseSession
      : makeCronSession({
          sessionEntry: {
            ...baseSession.sessionEntry,
            fastMode: params.sessionFastMode,
            ...(params.costShown ? { fastModeCostShown: true } : {}),
          },
        }),
  );
  mockSuccessfulModelFallback();

  const result = await runCronIsolatedAgentTurn(
    makeIsolatedAgentTurnParams({
      cfg: {
        agents: {
          defaults: {
            models: {
              [OPENAI_GPT4_MODEL]: {
                params: {
                  fastMode: params.configFastMode,
                },
              },
            },
          },
        },
      },
      job: makeIsolatedAgentTurnJob({
        payload: {
          kind: "agentTurn",
          message: params.message,
          model: OPENAI_GPT4_MODEL,
        },
      }),
    }),
  );

  expect(result.status).toBe("ok");
  expect(runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
  expect(runEmbeddedPiAgentMock.mock.calls[0][0]).toMatchObject({
    provider: "openai",
    model: "gpt-4",
    ...(params.expectedFastMode === "chat" ? { chatFastMode: true } : { fastMode: params.expectedFastMode }),
    allowGatewaySubagentBinding: true,
  });
}

describe("runCronIsolatedAgentTurn — fast mode", () => {
  setupRunCronIsolatedAgentTurnSuite();

  it("passes config-driven fast mode into embedded cron runs", async () => {
    await runFastModeCase({
      configFastMode: true,
      expectedFastMode: true,
      message: "test fast mode",
    });
  });

  it("honors session fastMode=false over config fastMode=true", async () => {
    await runFastModeCase({
      configFastMode: true,
      expectedFastMode: false,
      message: "test fast mode override",
      sessionFastMode: false,
    });
  });

  it("honors session fastMode=true over config fastMode=false", async () => {
    await runFastModeCase({
      configFastMode: false,
      expectedFastMode: "chat",
      message: "test fast mode session override",
      sessionFastMode: true,
      costShown: true,
    });
  });

  it("passes over a switch turned on before its cost was shown", async () => {
    await runFastModeCase({
      configFastMode: false,
      expectedFastMode: false,
      message: "test an older fast mode switch",
      sessionFastMode: true,
    });
  });

  it("leaves the chat's switch behind when the job falls back to another model", async () => {
    const baseSession = makeCronSession();
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({ sessionEntry: { ...baseSession.sessionEntry, fastMode: true, fastModeCostShown: true } }),
    );
    runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }) => {
      await run(provider, model);
      await run("openai", "gpt-4o", { fallbackTransition: { toProvider: "openai", toModel: "gpt-4o" } });
      return {
        result: { payloads: [{ text: "ok" }], meta: { agentMeta: { usage: { input: 10, output: 20 } } } },
        provider: "openai",
        model: "gpt-4o",
        attempts: [],
      };
    });

    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({
          payload: { kind: "agentTurn", message: "test fast mode fallback", model: OPENAI_GPT4_MODEL },
        }),
      }),
    );

    const [own, fallback] = runEmbeddedPiAgentMock.mock.calls.map(([params]) => params);
    expect(own).toMatchObject({ model: "gpt-4", chatFastMode: true });
    expect(fallback.model).toBe("gpt-4o");
    expect(fallback.chatFastMode).toBeUndefined();
    expect(fallback.fastMode).toBeUndefined();
  });

  const switchedOn = () => {
    const baseSession = makeCronSession();
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({ sessionEntry: { ...baseSession.sessionEntry, fastMode: true, fastModeCostShown: true } }),
    );
  };
  const attempts = () =>
    runEmbeddedPiAgentMock.mock.calls.map(([params]) => ({
      model: params.model,
      fastMode: params.fastMode,
      chatFastMode: params.chatFastMode,
    }));

  it("gives a follow-up prompt that starts on a fallback model no fast mode", async () => {
    switchedOn();
    pickLastNonEmptyTextFromPayloadsMock.mockImplementation(
      (payloads?: Array<{ text?: string }>) => payloads?.at(-1)?.text ?? "",
    );
    runEmbeddedPiAgentMock
      .mockResolvedValueOnce({
        payloads: [{ text: "On it, I will return the final result shortly." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "The scheduled task is complete." }],
        meta: { agentMeta: { usage: { input: 10, output: 20 } } },
      });
    // The first prompt is answered by a fallback; the second starts on it, as its walk's first model.
    runWithModelFallbackMock.mockImplementation(async ({ run }) => ({
      result: await run(
        "openai",
        "gpt-4o",
        runEmbeddedPiAgentMock.mock.calls.length === 0
          ? { fallbackTransition: { toProvider: "openai", toModel: "gpt-4o" } }
          : undefined,
      ),
      provider: "openai",
      model: "gpt-4o",
      attempts: [],
    }));

    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());

    const none = { model: "gpt-4o", fastMode: undefined, chatFastMode: undefined };
    expect(attempts()).toEqual([none, none]);
  });

  it("leaves a chat's switch out when the job run in it names its own model", async () => {
    switchedOn();
    mockSuccessfulModelFallback();
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({
          sessionTarget: "session:agent:main:aa:chat",
          payload: { kind: "agentTurn", message: "test a named model", model: OPENAI_GPT4_MODEL },
        }),
      }),
    );
    expect(attempts()).toEqual([{ model: "gpt-4", fastMode: undefined, chatFastMode: undefined }]);
  });

  it("leaves out the switch of a chat a coding harness runs, and keeps it off where it was turned off", async () => {
    const params = makeIsolatedAgentTurnParams({
      job: makeIsolatedAgentTurnJob({
        payload: { kind: "agentTurn", message: "test a harness chat", model: OPENAI_GPT4_MODEL },
      }),
    });
    const { sessionEntry } = makeCronSession();
    for (const fast of [{ fastMode: true, fastModeCostShown: true }, { fastMode: false }]) {
      resolveCronSessionMock.mockReturnValue(makeCronSession({ sessionEntry: { ...sessionEntry, ...fast, acp: {} } }));
      mockSuccessfulModelFallback();
      await runCronIsolatedAgentTurn(params);
    }
    expect(attempts()).toEqual([
      { model: "gpt-4", fastMode: undefined, chatFastMode: undefined },
      { model: "gpt-4", fastMode: false, chatFastMode: undefined },
    ]);
  });

  it("leaves the switch out when the job starts on a model standing in for the route's first", async () => {
    switchedOn();
    mockSuccessfulModelFallback();
    resolveRouteMock.mockReturnValue({
      primary: { provider: "openai", model: "gpt-4" },
      primaryStandsInFor: { provider: "openai", model: "gpt-9" },
      fallbacks: [],
      source: "default",
    });
    await runCronIsolatedAgentTurn(makeIsolatedAgentTurnParams());
    expect(attempts()).toEqual([{ model: "gpt-4", fastMode: undefined, chatFastMode: undefined }]);
  });
});
