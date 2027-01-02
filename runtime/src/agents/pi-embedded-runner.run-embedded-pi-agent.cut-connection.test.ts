import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRunStarter } from "../gateway/session-lifecycle-state.js";
import {
  formatProviderFirstContentStallMessage,
  formatProviderStreamStallMessage,
  PROVIDER_STREAM_STALL_TIMEOUT_MS,
} from "./pi-embedded-runner/provider-first-content-timeout.js";
import { continueFailedTurn } from "./pi-embedded-runner/run/fallback-continuation.js";
import { decideSessionEndNotice } from "./session-end-notice.js";
import { dropFailedAssistantTurns } from "./session-transcript-repair.js";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  readUsageStats,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

const ACCOUNT = "openai:p1";
const CHAT = "agent:test:worker-chat";
const CUT_ERROR = "read tcp 10.0.0.1:443: read: connection reset by peer";

type Runner = typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
type RunParams = Parameters<Runner>[0];
type AttemptParams = { resumeFailedTurn?: boolean; onTurnPersisted?: () => void };

describe("same-account single-call retry when a model call is cut after thinking only", () => {
  let run: Runner;
  let queue: typeof import("../process/command-queue.js");
  let budget: typeof import("../process/turn-budget.js");
  let events: typeof import("../infra/agent-events.js");
  let runWork: typeof import("../infra/agent-run-work.js");
  let turnActed: typeof import("./no-answer/turn-acted.js");
  const previousAgentDir = process.env.PLAYER_ONE_AGENT_DIR;

  beforeAll(async () => {
    ({ runEmbeddedPiAgent: run } = await loadEmbeddedRunner());
    queue = await import("../process/command-queue.js");
    budget = await import("../process/turn-budget.js");
    events = await import("../infra/agent-events.js");
    runWork = await import("../infra/agent-run-work.js");
    turnActed = await import("./no-answer/turn-acted.js");
  });

  afterAll(() => {
    if (previousAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = previousAgentDir;
    }
  });

  beforeEach(() => {
    resetHarnessMocks();
    runWork.resetAgentRunWorkListenersForTest();
    turnActed.forgetTurnActed("run:1");
    queue.resetAllLanes();
    budget.resetTurnBudgetForTests();
  });

  async function inWorkspace(body: (turn: (overrides?: Partial<RunParams>) => ReturnType<Runner>) => Promise<void>) {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      process.env.PLAYER_ONE_AGENT_DIR = agentDir;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            [ACCOUNT]: { type: "api_key", provider: "openai", key: "test-key-value" }, // secret-scan-ok
          },
          arcUse: { [ACCOUNT]: { allowed: true, by: "operator", at: "2026-12-06T00:00:00Z" } },
          usageStats: { [ACCOUNT]: { lastUsed: 1 } },
        }),
      );
      const config = makeConfig();
      let runs = 0;
      await body((overrides) => {
        runs += 1;
        return run({
          sessionId: `session:${overrides?.sessionKey ?? CHAT}`,
          sessionKey: CHAT,
          sessionFile: path.join(workspaceDir, `${runs}.jsonl`),
          workspaceDir,
          agentDir,
          config,
          prompt: "continue work",
          provider: "openai",
          model: "mock-1",
          authProfileId: ACCOUNT,
          authProfileIdSource: "user",
          timeoutMs: 5_000,
          runId: `run:${runs}`,
          trigger: "user",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          ...overrides,
        });
      });
    });
  }

  function lifecycleOf(runId: string): Array<Record<string, unknown>> {
    const seen: Array<Record<string, unknown>> = [];
    events.onAgentEvent((event) => {
      if (event.runId === runId && event.stream === "lifecycle") {
        seen.push(event.data);
      }
    });
    return seen;
  }

  const thinkingOnlyCut =
    (errorMessage: string, extra?: { toolMetas?: Array<{ toolName: string }> }) => async (raw: unknown) => {
      (raw as AttemptParams).onTurnPersisted?.();
      return makeAttempt({
        ...(extra?.toolMetas ? { toolMetas: extra.toolMetas } : {}),
        lastAssistant: buildAssistant({
          stopReason: "error",
          errorMessage,
          content: [{ type: "thinking", thinking: "weighing options before answering" }],
        }),
      });
    };

  const answers = (text: string) => async (raw: unknown) => {
    (raw as AttemptParams).onTurnPersisted?.();
    return makeAttempt({
      assistantTexts: [text],
      lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text }] }),
    });
  };

  it("repeats a cut thinking-only call once on the same account and recovers", async () => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock
        .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR))
        .mockImplementationOnce(answers("Recovered."));

      const result = await turn();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect((runEmbeddedAttemptMock.mock.calls[1]?.[0] as AttemptParams | undefined)?.resumeFailedTurn).toBe(true);
      expect(result.payloads?.[0]?.text).toBe("Recovered.");
    });
  });

  it("repeats a cut thinking-only call only once, then follows the existing failure path", async () => {
    await inWorkspace(async (turn) => {
      const seen = lifecycleOf("run:1");
      runEmbeddedAttemptMock
        .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR))
        .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR));

      const result = await turn();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect(result.payloads?.some((payload) => payload.isError === true)).toBe(true);
      expect(seen.filter((data) => data.phase === "error")).toHaveLength(1);
    });
  });

  it("keeps a completed earlier tool call and retries only the cut thinking-only follow-up call", async () => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock
        .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR, { toolMetas: [{ toolName: "read" }] }))
        .mockImplementationOnce(answers("Done after tool."));

      const result = await turn();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect((runEmbeddedAttemptMock.mock.calls[1]?.[0] as AttemptParams | undefined)?.resumeFailedTurn).toBe(true);
      expect(result.payloads?.[0]?.text).toBe("Done after tool.");
    });
  });

  it.each([
    [
      "visible text",
      buildAssistant({
        stopReason: "error",
        errorMessage: CUT_ERROR,
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "text", text: "Halfway answer" },
        ],
      }),
    ],
    [
      "a tool call",
      buildAssistant({
        stopReason: "error",
        errorMessage: CUT_ERROR,
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
        ],
      }),
    ],
  ])("does not repeat on the same account when the cut call already emitted %s", async (_what, lastAssistant) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(async (raw) => {
        (raw as AttemptParams).onTurnPersisted?.();
        return makeAttempt({ lastAssistant });
      });

      await turn();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["first-content stall deadline", formatProviderFirstContentStallMessage(180_000)],
    ["mid-stream stall deadline", formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS)],
    ["rate limit", "429 Too Many Requests: rate limit exceeded"],
    ["overload", "529 overloaded_error: Our servers are currently overloaded."],
  ])("does not repeat a thinking-only call on %s", async (_why, errorMessage) => {
    await inWorkspace(async (turn) => {
      runEmbeddedAttemptMock.mockImplementationOnce(thinkingOnlyCut(errorMessage));

      await turn();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it("strips the cut thinking-only assistant row before repeating via continueFailedTurn", async () => {
    const userMessage = { role: "user", content: "continue work", timestamp: 1 } as AgentMessage;
    const cutThinkingRow = buildAssistant({
      stopReason: "error",
      errorMessage: CUT_ERROR,
      content: [{ type: "thinking", thinking: "unfinished without signature" }],
    }) as AgentMessage;
    let currentMessages: AgentMessage[] = [userMessage, cutThinkingRow];
    let seenAtContinue: AgentMessage[] = [];
    const continueRun = vi.fn(async () => {
      seenAtContinue = [...currentMessages];
    });
    const session = {
      agent: {
        get state() {
          return {
            get messages() {
              return currentMessages;
            },
            set messages(next: AgentMessage[]) {
              currentMessages = next;
            },
          };
        },
        continue: continueRun,
        hasQueuedMessages: () => false,
      },
      waitForRetry: vi.fn(async () => undefined),
    } as unknown as AgentSession;

    await continueFailedTurn(session, undefined, undefined, { messages: [userMessage, cutThinkingRow] });

    expect(continueRun).toHaveBeenCalledOnce();
    expect(seenAtContinue).toEqual([userMessage]);
    expect(dropFailedAssistantTurns([userMessage, cutThinkingRow])).toEqual([userMessage]);
  });

  describe.each(["Connection error.", "terminated"])("a call cut with the text %j", (errorMessage) => {
    const restedNothing = async () => {
      const stats = (await readUsageStats(process.env.PLAYER_ONE_AGENT_DIR as string))[ACCOUNT];
      expect(stats?.cooldownUntil).toBeUndefined();
      expect(stats?.disabledUntil).toBeUndefined();
      expect(stats?.failureCounts).toBeUndefined();
    };

    it("is repeated once on the same account after thinking only, and rests no account", async () => {
      await inWorkspace(async (turn) => {
        runEmbeddedAttemptMock
          .mockImplementationOnce(thinkingOnlyCut(errorMessage))
          .mockImplementationOnce(answers("Recovered."));

        const result = await turn();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        expect((runEmbeddedAttemptMock.mock.calls[1]?.[0] as AttemptParams | undefined)?.resumeFailedTurn).toBe(true);
        expect(result.payloads?.[0]?.text).toBe("Recovered.");
        await restedNothing();
      });
    });

    it("is repeated only once, then ends as one failure that does not show the bare text, resting no account", async () => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        runEmbeddedAttemptMock
          .mockImplementationOnce(thinkingOnlyCut(errorMessage))
          .mockImplementationOnce(thinkingOnlyCut(errorMessage));

        const result = await turn();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        expect(seen.filter((data) => data.phase === "error")).toHaveLength(1);
        const failure = result.payloads?.find((payload) => payload.isError === true);
        expect(failure).toBeDefined();
        expect(failure?.text?.trim().toLowerCase()).not.toBe("terminated");
        await restedNothing();
      });
    });

    it.each([
      ["visible text", { type: "text", text: "Halfway answer" }],
      ["a tool call", { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
    ] as const)("is not repeated on the same account once it emitted %s", async (_what, block) => {
      await inWorkspace(async (turn) => {
        runEmbeddedAttemptMock.mockImplementationOnce(async (raw) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage,
              content: [{ type: "thinking", thinking: "plan" }, block],
            }),
          });
        });

        await turn();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("manager wake when a cut connection leaves the manager's message unanswered", () => {
    const LEAD = "agent:test:lead";
    const fromManager = (origin: "operator" | "contact" = "operator"): Partial<RunParams> => ({
      senderIsOwner: false,
      ownerAuthoritySource: undefined,
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: LEAD,
        sourceTool: "teammate",
        origin,
      },
      teamChat: {
        record: {
          threadId: "thread-cut-1",
          fromAgentId: "lead",
          fromSessionKey: LEAD,
          toAgentId: "worker",
          toSessionKey: CHAT,
          deliveryMode: "wake",
          direction: "incoming",
        },
      },
    });

    it("marks connectionCutEnd and wakes the manager even after the worker already reported in that run", async () => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        runEmbeddedAttemptMock
          .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR))
          .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR));

        const params = fromManager();
        await turn(params);

        const errors = seen.filter((data) => data.phase === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.connectionCutEnd).toBe(true);
        expect(errors[0]?.overloadedEnd).toBeUndefined();

        const startedBy = resolveRunStarter(
          { inputProvenance: params.inputProvenance, teamChat: params.teamChat },
          { unanswered: errors[0]?.connectionCutEnd === true },
        );
        const decision = decideSessionEndNotice({
          facts: {
            sessionKey: CHAT,
            outcome: "died",
            died: "run-failed",
            at: 2_000,
            runId: "run:1",
            startedBy,
          },
          row: { parentSessionKey: LEAD, label: "w1", startedAt: 1_000, lastReportedAt: 1_500 },
          leadKey: LEAD,
          leadRow: {},
          pending: [],
        });
        expect(decision).toMatchObject({ tell: true, leadKey: LEAD, wake: true });
      });
    });

    it("does not mark connectionCutEnd or wake a manager who was already reported to when the retry answers", async () => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        runEmbeddedAttemptMock
          .mockImplementationOnce(thinkingOnlyCut(CUT_ERROR))
          .mockImplementationOnce(answers("Answered after retry."));

        const params = fromManager();
        await turn(params);

        expect(seen.filter((data) => data.phase === "error")).toEqual([]);
        const startedBy = resolveRunStarter(
          { inputProvenance: params.inputProvenance, teamChat: params.teamChat },
          { unanswered: false },
        );
        const decision = decideSessionEndNotice({
          facts: {
            sessionKey: CHAT,
            outcome: "ended",
            at: 2_000,
            runId: "run:1",
            startedBy,
          },
          row: { parentSessionKey: LEAD, label: "w1", startedAt: 1_000, lastReportedAt: 1_500 },
          leadKey: LEAD,
          leadRow: {},
          pending: [],
        });
        expect(decision).toMatchObject({ tell: true, leadKey: LEAD, wake: false });
      });
    });

    it.each([
      ["operator turn", {}, CUT_ERROR],
      ["outside-origin teammate turn", fromManager("contact"), CUT_ERROR],
      ["non-cut failure", fromManager(), "The request was refused by the content filter."],
      ["mid-stream stall deadline", fromManager(), formatProviderStreamStallMessage(PROVIDER_STREAM_STALL_TIMEOUT_MS)],
    ])("does not set connectionCutEnd for %s", async (_why, overrides, errorMessage) => {
      await inWorkspace(async (turn) => {
        const seen = lifecycleOf("run:1");
        runEmbeddedAttemptMock.mockImplementation(thinkingOnlyCut(errorMessage));

        await turn(overrides);

        const errors = seen.filter((data) => data.phase === "error");
        expect(errors).toHaveLength(1);
        expect(errors[0]?.connectionCutEnd).toBeUndefined();
      });
    });

    it("does not keep a watched teammate turn cut twice with nothing shown, and wakes the manager once", async () => {
      await inWorkspace(async (turn) => {
        const release = runWork.markAgentRunWorkWatched("run:1");
        try {
          const seen = lifecycleOf("run:1");
          const emptyCut = async (raw: unknown) => {
            (raw as AttemptParams).onTurnPersisted?.();
            return makeAttempt({
              lastAssistant: buildAssistant({ stopReason: "error", errorMessage: CUT_ERROR, content: [] }),
            });
          };
          runEmbeddedAttemptMock.mockImplementationOnce(emptyCut).mockImplementationOnce(emptyCut);

          const params = fromManager();
          await turn(params);

          expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
          expect(runWork.readAgentRunRefusedBeforeWork("run:1")).toBeUndefined();
          const errors = seen.filter((data) => data.phase === "error");
          expect(errors).toHaveLength(1);
          expect(errors[0]?.connectionCutEnd).toBe(true);
          expect(errors[0]?.overloadedEnd).toBeUndefined();

          const startedBy = resolveRunStarter(
            { inputProvenance: params.inputProvenance, teamChat: params.teamChat },
            { unanswered: errors[0]?.connectionCutEnd === true },
          );
          const decision = decideSessionEndNotice({
            facts: {
              sessionKey: CHAT,
              outcome: "died",
              died: "run-failed",
              at: 2_000,
              runId: "run:1",
              startedBy,
            },
            row: { parentSessionKey: LEAD, label: "w1", startedAt: 1_000, lastReportedAt: 1_500 },
            leadKey: LEAD,
            leadRow: {},
            pending: [],
          });
          expect(decision).toMatchObject({ tell: true, leadKey: LEAD, wake: true });
        } finally {
          release();
        }
      });
    });

    it.each([
      ["plain 503 refusal", "503 Service Unavailable: upstream overloaded", "timeout"],
      ["529 overload", "529 overloaded_error: Our servers are currently overloaded.", "overloaded"],
      ["503 cut-phrase refusal", "503 upstream connect error or disconnect/reset before headers", "timeout"],
      ["502 cut-phrase refusal", "502 connection reset by peer", "timeout"],
    ] as const)(
      "keeps a watched teammate turn refused with %s without telling the manager it ended",
      async (_label, errorMessage, expectedReason) => {
        await inWorkspace(async (turn) => {
          const release = runWork.markAgentRunWorkWatched("run:1");
          try {
            const seen = lifecycleOf("run:1");
            runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
              (raw as AttemptParams).onTurnPersisted?.();
              return makeAttempt({
                lastAssistant: buildAssistant({ stopReason: "error", errorMessage, content: [] }),
              });
            });

            await turn(fromManager());

            expect(runWork.readAgentRunRefusedBeforeWork("run:1")).toEqual({
              reason: expectedReason,
              held: false,
            });
            const errors = seen.filter((data) => data.phase === "error");
            expect(errors).toHaveLength(1);
            expect(errors[0]?.overloadedEnd).toBeUndefined();
            expect(errors[0]?.connectionCutEnd).toBeUndefined();
          } finally {
            release();
          }
        });
      },
    );

    it("does not keep a watched teammate turn cut with 503 after thinking only, and wakes the manager", async () => {
      await inWorkspace(async (turn) => {
        const release = runWork.markAgentRunWorkWatched("run:1");
        try {
          const seen = lifecycleOf("run:1");
          const errorMessage = "503 upstream connect error or disconnect/reset before headers";
          runEmbeddedAttemptMock
            .mockImplementationOnce(thinkingOnlyCut(errorMessage))
            .mockImplementationOnce(thinkingOnlyCut(errorMessage));

          await turn(fromManager());

          expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
          expect(runWork.readAgentRunRefusedBeforeWork("run:1")).toBeUndefined();
          const errors = seen.filter((data) => data.phase === "error");
          expect(errors).toHaveLength(1);
          expect(errors[0]?.connectionCutEnd).toBe(true);
          expect(errors[0]?.overloadedEnd).toBeUndefined();
        } finally {
          release();
        }
      });
    });
  });
});
